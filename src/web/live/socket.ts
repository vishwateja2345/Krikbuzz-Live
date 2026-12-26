import type { ServerEvent } from '../../shared/types';
import type { ConnectionState } from './context';

/** The slice of the browser WebSocket the client uses, so tests can inject a fake. */
export interface WebSocketLike {
  readonly readyState: number;
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: ((event: { code: number; reason?: string }) => void) | null;
  onerror: ((event: unknown) => void) | null;
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

export interface Timers {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export const BACKOFF_BASE_MS = 500;
export const BACKOFF_MAX_MS = 15_000;
export const WATCHDOG_MS = 15_000;
export const PING_MS = 10_000;
/** After this much silence a tab that becomes visible again reconnects instead of trusting the socket. */
export const RESUME_STALE_MS = 5_000;
/** A connection that drops sooner than this after opening does not reset the backoff. */
export const MIN_STABLE_MS = 1_000;

const WS_OPEN = 1;

/** 500 ms doubling up to 15 s; the upper half of each delay is randomised so a restarted server is not stampeded. */
export function backoffDelay(attempt: number, random: () => number = Math.random): number {
  const ceiling = Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** attempt);
  return Math.round(ceiling / 2 + (ceiling / 2) * random());
}

/** Path + query for the live socket. `since` is always sent so the server replays whatever we missed. */
export function livePath(args: { matchId: string; since: number }): string {
  const q = [`matchId=${encodeURIComponent(args.matchId)}`, `since=${Math.max(0, Math.trunc(args.since))}`];
  return `/ws?${q.join('&')}`;
}

type Frame = ServerEvent | { type: 'pong'; t?: number };

export interface LiveSocketOptions {
  /** Called for every connection attempt so the URL carries the freshest `since` value. */
  buildUrl(): string;
  getToken?(): string | null;
  onFrame(frame: ServerEvent): void;
  onState(state: ConnectionState): void;
  /** The watchdog only applies while this returns true (the match is ticking on its own). */
  isTicking?(): boolean;
  isOnline?(): boolean;
  createSocket?(url: string): WebSocketLike;
  timers?: Timers;
  now?(): number;
  random?(): number;
  watchdogMs?: number;
  pingMs?: number;
}

function isFrame(value: unknown): value is Frame {
  return typeof value === 'object' && value !== null && typeof (value as { type?: unknown }).type === 'string';
}

/**
 * One match connection that heals itself: exponential backoff with jitter, `since=lastSeq` on every attempt, a
 * watchdog for connections that die silently, and immediate retries when the network or the tab comes back.
 */
export class LiveSocket {
  private ws: WebSocketLike | null = null;
  private state: ConnectionState = 'connecting';
  private attempt = 0;
  private attemptBeforeOpen = 0;
  private retryTimer: unknown = null;
  private watchdogTimer: unknown = null;
  private pingTimer: unknown = null;
  private lastFrameAt = 0;
  private openedAt: number | null = null;
  private everOpened = false;
  private stopped = true;

  private readonly timers: Timers;
  private readonly now: () => number;
  private readonly random: () => number;
  private readonly watchdogMs: number;
  private readonly pingMs: number;

  constructor(private readonly opts: LiveSocketOptions) {
    this.timers = opts.timers ?? {
      setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
      clearTimeout: (handle) => globalThis.clearTimeout(handle as number),
    };
    this.now = opts.now ?? Date.now;
    this.random = opts.random ?? Math.random;
    this.watchdogMs = opts.watchdogMs ?? WATCHDOG_MS;
    this.pingMs = opts.pingMs ?? PING_MS;
  }

  get connection(): ConnectionState {
    return this.state;
  }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.attempt = 0;
    if (!this.online()) {
      this.setState('offline');
      return;
    }
    this.setState(this.everOpened ? 'reconnecting' : 'connecting');
    this.connect();
  }

  stop(): void {
    this.stopped = true;
    this.clearAllTimers();
    this.dropSocket();
  }

  /** Tear down the current socket (if any) and connect again right now, skipping any backoff wait. */
  reconnectNow(): void {
    if (this.stopped) return;
    this.clearAllTimers();
    this.dropSocket();
    this.attempt = 0;
    if (!this.online()) {
      this.setState('offline');
      return;
    }
    this.setState(this.everOpened ? 'reconnecting' : 'connecting');
    this.connect();
  }

  notifyOnline(): void {
    this.reconnectNow();
  }

  notifyOffline(): void {
    if (this.stopped) return;
    this.clearAllTimers();
    this.dropSocket();
    this.setState('offline');
  }

  /** The tab became visible: trust a socket that spoke recently, otherwise reconnect. */
  notifyVisible(): void {
    if (this.stopped) return;
    if (this.state === 'live' && this.now() - this.lastFrameAt < RESUME_STALE_MS) return;
    this.reconnectNow();
  }

  private online(): boolean {
    return this.opts.isOnline ? this.opts.isOnline() : typeof navigator === 'undefined' || navigator.onLine !== false;
  }

  private setState(next: ConnectionState): void {
    if (this.state === next) return;
    this.state = next;
    this.opts.onState(next);
  }

  private connect(): void {
    if (this.stopped) return;
    let ws: WebSocketLike;
    try {
      const url = this.opts.buildUrl();
      const token = this.opts.getToken?.();
      const protocols = token ? ['krikbuzz.v1', `bearer.${token}`] : [];
      ws = this.opts.createSocket ? this.opts.createSocket(url) : (new WebSocket(url, protocols) as unknown as WebSocketLike);
    } catch {
      this.scheduleRetry();
      return;
    }
    this.ws = ws;
    ws.onopen = () => {
      if (this.ws !== ws) return;
      this.everOpened = true;
      this.openedAt = this.now();
      this.lastFrameAt = this.openedAt;
      this.attemptBeforeOpen = this.attempt;
      this.attempt = 0;
      this.setState('live');
      this.armTimers();
    };
    ws.onmessage = (event) => {
      if (this.ws === ws) this.handleMessage(event.data);
    };
    ws.onclose = () => this.handleDown(ws);
    ws.onerror = () => this.handleDown(ws);
  }

  private handleMessage(data: unknown): void {
    this.lastFrameAt = this.now();
    this.armTimers();
    if (typeof data !== 'string') return;
    let frame: unknown;
    try {
      frame = JSON.parse(data);
    } catch {
      return;
    }
    if (!isFrame(frame) || frame.type === 'pong') return;
    try {
      this.opts.onFrame(frame);
    } catch (err) {
      console.error('[live] frame handler failed', err);
    }
  }

  private handleDown(ws: WebSocketLike): void {
    if (this.ws !== ws || this.stopped) return;
    if (this.openedAt !== null && this.now() - this.openedAt < MIN_STABLE_MS) this.attempt = this.attemptBeforeOpen;
    this.openedAt = null;
    this.clearAllTimers();
    this.dropSocket();
    if (!this.online()) {
      this.setState('offline');
      return;
    }
    this.setState('reconnecting');
    this.scheduleRetry();
  }

  private scheduleRetry(): void {
    if (this.stopped) return;
    const delay = backoffDelay(this.attempt, this.random);
    this.attempt += 1;
    if (this.state !== 'offline') this.setState('reconnecting');
    this.clearTimer('retryTimer');
    this.retryTimer = this.timers.setTimeout(() => {
      this.retryTimer = null;
      this.connect();
    }, delay);
  }

  /** Both timers measure silence, so every frame (a pong included) restarts them. */
  private armTimers(): void {
    this.clearTimer('watchdogTimer');
    this.clearTimer('pingTimer');
    this.watchdogTimer = this.timers.setTimeout(() => {
      this.watchdogTimer = null;
      if (this.state === 'live' && (this.opts.isTicking?.() ?? true)) this.reconnectNow();
      else this.armTimers();
    }, this.watchdogMs);
    this.armPing();
  }

  /** Quiet matches still get a pong now and then, so silence always means a dead connection. */
  private armPing(): void {
    this.clearTimer('pingTimer');
    this.pingTimer = this.timers.setTimeout(() => {
      this.pingTimer = null;
      const ws = this.ws;
      if (!ws) return;
      if (ws.readyState === WS_OPEN) {
        try {
          ws.send('ping');
        } catch {
          /* the close handler takes over */
        }
      }
      this.armPing();
    }, this.pingMs);
  }

  private clearTimer(key: 'retryTimer' | 'watchdogTimer' | 'pingTimer'): void {
    if (this[key] !== null) this.timers.clearTimeout(this[key]);
    this[key] = null;
  }

  private clearAllTimers(): void {
    this.clearTimer('retryTimer');
    this.clearTimer('watchdogTimer');
    this.clearTimer('pingTimer');
  }

  /** Detach the handlers first so the close we trigger ourselves does not schedule another retry. */
  private dropSocket(): void {
    const ws = this.ws;
    this.ws = null;
    if (!ws) return;
    ws.onopen = null;
    ws.onmessage = null;
    ws.onclose = null;
    ws.onerror = null;
    try {
      ws.close(1000);
    } catch {
      /* already closed */
    }
  }
}

/** Wires the browser signals that should trigger an immediate reconnect; returns the cleanup. */
export function attachBrowserSignals(sock: LiveSocket, win: Window = window, doc: Document = document): () => void {
  const online = () => sock.notifyOnline();
  const offline = () => sock.notifyOffline();
  const visibility = () => {
    if (doc.visibilityState === 'visible') sock.notifyVisible();
  };
  win.addEventListener('online', online);
  win.addEventListener('offline', offline);
  doc.addEventListener('visibilitychange', visibility);
  return () => {
    win.removeEventListener('online', online);
    win.removeEventListener('offline', offline);
    doc.removeEventListener('visibilitychange', visibility);
  };
}
