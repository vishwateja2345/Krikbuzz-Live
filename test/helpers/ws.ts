// A collecting WebSocket client for the tests: records every frame with its arrival time and lets a test wait for what it expects.
import { performance } from 'node:perf_hooks';
import WebSocket from 'ws';
import type { Ball, ServerEvent } from '../../src/shared/types';

export interface Frame<T = any> {
  /** performance.now() when the frame arrived (one clock for every client in the process). */
  t: number;
  /** Date.now() when the frame arrived, comparable with the server's `ts` when both run on one machine. */
  wall: number;
  raw: string;
  data: T;
}

export interface ConnectOptions {
  matchId?: string;
  since?: number | string;
  token?: string;
  /** Full path and query, replacing the one built from the options above. */
  pathAndQuery?: string;
  headers?: Record<string, string>;
  maxPayload?: number;
  /** false: never answer the server's protocol pings (a dead peer). */
  autoPong?: boolean;
}

/** The upgrade was answered with a plain HTTP error. */
export class UpgradeRejected extends Error {
  constructor(
    readonly status: number,
    readonly body: string,
  ) {
    super(`WebSocket upgrade rejected with HTTP ${status}: ${body.slice(0, 160)}`);
  }
}

export function wsUrl(wsBase: string, o: ConnectOptions = {}): string {
  if (o.pathAndQuery) return wsBase + o.pathAndQuery;
  const q = new URLSearchParams();
  q.set('matchId', o.matchId ?? 'demo');
  if (o.since !== undefined) q.set('since', String(o.since));
  return `${wsBase}/ws?${q.toString()}`;
}

export class WsClient {
  readonly frames: Frame[] = [];
  closed: { code: number; reason: string } | null = null;
  openedAt = 0;
  private readonly waiters = new Set<() => void>();

  private constructor(readonly ws: WebSocket) {
    ws.on('message', (data) => {
      const raw = data.toString();
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        parsed = undefined;
      }
      this.frames.push({ t: performance.now(), wall: Date.now(), raw, data: parsed });
      this.poke();
    });
    ws.on('close', (code, reason) => {
      this.closed = { code, reason: reason.toString() };
      this.poke();
    });
    ws.on('error', () => undefined);
  }

  /** Resolves once the socket is open; rejects with UpgradeRejected when the server answers the upgrade with an HTTP error. */
  static connect(wsBase: string, o: ConnectOptions = {}): Promise<WsClient> {
    return new Promise((resolve, reject) => {
      // ws spreads these over its defaults, so an undefined entry would switch the default (autoPong: true) off.
      const options: WebSocket.ClientOptions = { handshakeTimeout: 10_000 };
      if (o.headers) options.headers = o.headers;
      if (o.maxPayload !== undefined) options.maxPayload = o.maxPayload;
      if (o.autoPong !== undefined) options.autoPong = o.autoPong;
      const ws = new WebSocket(wsUrl(wsBase, o), o.token ? ['krikbuzz.v1', `bearer.${o.token}`] : [], options);
      const client = new WsClient(ws);
      ws.once('open', () => {
        client.openedAt = performance.now();
        resolve(client);
      });
      ws.once('unexpected-response', (req, res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          req.destroy();
          reject(new UpgradeRejected(res.statusCode ?? 0, Buffer.concat(chunks).toString('utf8')));
        });
      });
      ws.once('error', (err) => {
        if (!client.openedAt) reject(err);
      });
    });
  }

  /** Opens `count` sockets in parallel. */
  static connectMany(wsBase: string, count: number, o: ConnectOptions | ((i: number) => ConnectOptions) = {}): Promise<WsClient[]> {
    return Promise.all(Array.from({ length: count }, (_, i) => WsClient.connect(wsBase, typeof o === 'function' ? o(i) : o)));
  }

  private poke(): void {
    for (const w of [...this.waiters]) w();
  }

  /** Resolves when `predicate` holds; rejects on timeout or when the socket closes first. */
  waitFor(predicate: () => boolean, timeoutMs: number, what: string): Promise<void> {
    return new Promise((resolve, reject) => {
      const finish = (fn: () => void): void => {
        clearTimeout(timer);
        this.waiters.delete(check);
        fn();
      };
      const check = (): void => {
        if (predicate()) finish(resolve);
        else if (this.closed) finish(() => reject(new Error(`socket closed (code ${this.closed!.code} ${this.closed!.reason}) while waiting for ${what}`)));
      };
      const timer = setTimeout(() => finish(() => reject(new Error(`timed out after ${timeoutMs} ms waiting for ${what} (${this.balls.length} balls, ${this.frames.length} frames so far)`))), timeoutMs);
      this.waiters.add(check);
      check();
    });
  }

  /** Every frame with the given type. */
  ofType<T = any>(type: string): Array<Frame<T>> {
    return this.frames.filter((f) => f.data?.type === type);
  }

  get ballFrames(): Array<Frame<Ball>> {
    return this.ofType<Ball>('ball');
  }

  get balls(): Ball[] {
    return this.ballFrames.map((f) => f.data);
  }

  get seqs(): number[] {
    return this.balls.map((b) => b.seq);
  }

  waitForBalls(count: number, timeoutMs = 10_000): Promise<void> {
    return this.waitFor(() => this.ballFrames.length >= count, timeoutMs, `${count} ball frames`);
  }

  waitForSeq(seq: number, timeoutMs = 10_000): Promise<void> {
    return this.waitFor(() => this.balls.some((b) => b.seq >= seq), timeoutMs, `ball seq ${seq}`);
  }

  /** Resolves with the first frame (from `from` on) that is of `type` and satisfies `where`. */
  async waitForFrame<T = any>(type: string, where: (data: T) => boolean = () => true, timeoutMs = 10_000, from = 0): Promise<Frame<T>> {
    let found: Frame<T> | undefined;
    await this.waitFor(
      () => {
        found = this.frames.slice(from).find((f) => f.data?.type === type && where(f.data));
        return found !== undefined;
      },
      timeoutMs,
      `a "${type}" frame`,
    );
    return found!;
  }

  /** Any server event, typed. */
  get events(): ServerEvent[] {
    return this.frames.map((f) => f.data).filter(Boolean) as ServerEvent[];
  }

  send(text: string | Buffer): void {
    this.ws.send(text);
  }

  /** Closes politely and waits for the close handshake. */
  async close(code = 1000): Promise<void> {
    if (this.closed) return;
    this.ws.close(code);
    await this.waitFor(() => this.closed !== null, 5000, 'the close handshake').catch(() => undefined);
    if (!this.closed) this.ws.terminate();
  }

  /** Drops the connection without a close handshake, like a phone losing signal. */
  terminate(): void {
    this.ws.terminate();
  }

  waitClosed(timeoutMs = 5000): Promise<{ code: number; reason: string }> {
    return this.waitFor(() => this.closed !== null, timeoutMs, 'the socket to close').then(() => this.closed!);
  }
}

/** Sequence numbers must run strictly +1 with no gap, duplicate or reordering. Returns a description of the first fault, or null. */
export function seqFault(seqs: number[]): string | null {
  for (let i = 1; i < seqs.length; i++) {
    if (seqs[i] !== seqs[i - 1]! + 1) return `seq ${seqs[i - 1]} was followed by ${seqs[i]} (position ${i})`;
  }
  return null;
}

/** For each ball seq, how long (ms) the slowest client was behind the fastest one. */
export function arrivalSpreads(clients: WsClient[], seqs: number[]): Map<number, number> {
  const out = new Map<number, number>();
  for (const seq of seqs) {
    const times: number[] = [];
    for (const c of clients) {
      const f = c.ballFrames.find((x) => x.data.seq === seq);
      if (f) times.push(f.t);
    }
    if (times.length > 0) out.set(seq, Math.max(...times) - Math.min(...times));
  }
  return out;
}
