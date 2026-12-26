import { WebSocket } from 'ws';
import type { Ball, ServerEvent } from '../../shared/types';
import type { Config } from '../config';
import type { Db } from '../db';
import type { Logger } from '../logger';
import { ballsSince, latestBalls } from '../services/balls';
import type { BusEnvelope } from './bus';

export interface Client {
  id: number;
  ws: WebSocket;
  matchId: string;
  userId: string | null;
  ip: string;
  /** Highest ball sequence number already sent to this client. */
  lastSeq: number;
  /** 'replay' while missed balls are being sent: live balls wait in `queue` so order is never broken. */
  mode: 'replay' | 'live';
  queue: Ball[];
  alive: boolean;
  closed: boolean;
  /** Inbound message rate guard (the protocol is server -> client, only "ping" is expected). */
  msgWindowAt?: number;
  msgCount?: number;
}

/** A client sending more than this many messages per second is abusing the socket and is closed. */
const MAX_MESSAGES_PER_SECOND = 50;

class MatchRuntime {
  /** Most recent balls, ascending by seq, used for instant replay and snapshots without touching the DB. */
  ring: Ball[] = [];
  lastSeq = 0;
  /** When the last BALL event arrived (chat and other events must not hide a silent publisher from the watchdog). */
  lastBallAt = Date.now();
  clients = new Set<Client>();
  byUser = new Map<string, Set<Client>>();
  snapshot: { seq: number; version: number; json: string } | undefined;
  version = 0;
  warmed = false;
  warming: Promise<void> | undefined;

  constructor(readonly id: string) {}
}

export interface HubStats {
  connections: number;
  matches: Record<string, { clients: number; lastSeq: number; ring: number }>;
}

/**
 * Per-instance WebSocket hub. Guarantees, for every client, that ball frames arrive strictly in seq order
 * without gaps or duplicates: a reconnecting client sends its last seq and gets the missed balls first, then live ones.
 */
export class Hub {
  private readonly runtimes = new Map<string, MatchRuntime>();
  private nextClientId = 1;
  private readonly perIp = new Map<string, number>();
  private pingTimer: NodeJS.Timeout | undefined;
  private pollTimer: NodeJS.Timeout | undefined;
  private closing = false;

  constructor(
    private readonly cfg: Config,
    private readonly db: Db,
    private readonly log: Logger,
  ) {}

  start(): void {
    this.pingTimer = setInterval(() => this.heartbeat(), this.cfg.ws.pingIntervalMs);
    this.pingTimer.unref();
    // Safety net for a lost bus message or a crashed publisher: poll the DB when a match has been silent.
    this.pollTimer = setInterval(() => void this.watchdog(), 3000);
    this.pollTimer.unref();
  }

  async stop(): Promise<void> {
    this.closing = true;
    if (this.pingTimer) clearInterval(this.pingTimer);
    if (this.pollTimer) clearInterval(this.pollTimer);
    for (const rt of this.runtimes.values()) for (const c of rt.clients) c.ws.close(1001, 'server shutting down');
  }

  runtime(matchId: string): MatchRuntime {
    let rt = this.runtimes.get(matchId);
    if (!rt) {
      rt = new MatchRuntime(matchId);
      this.runtimes.set(matchId, rt);
    }
    return rt;
  }

  /** Loads the most recent balls so replay and snapshots are served from memory. */
  async warm(matchId: string): Promise<MatchRuntime> {
    const rt = this.runtime(matchId);
    if (rt.warmed) return rt;
    rt.warming ??= (async () => {
      const balls = await latestBalls(this.db, matchId, this.cfg.ws.ringSize);
      for (const b of balls) this.ringInsert(rt, b);
      rt.warmed = true;
    })().finally(() => {
      rt.warming = undefined;
    });
    await rt.warming;
    return rt;
  }

  viewers(matchId: string): number {
    return this.runtimes.get(matchId)?.clients.size ?? 0;
  }

  lastSeq(matchId: string): number {
    return this.runtimes.get(matchId)?.lastSeq ?? 0;
  }

  stats(): HubStats {
    const matches: HubStats['matches'] = {};
    let connections = 0;
    for (const [id, rt] of this.runtimes) {
      connections += rt.clients.size;
      matches[id] = { clients: rt.clients.size, lastSeq: rt.lastSeq, ring: rt.ring.length };
    }
    return { connections, matches };
  }

  connectionsFrom(ip: string): number {
    return this.perIp.get(ip) ?? 0;
  }

  // ---- ring buffer -------------------------------------------------------------------------------------------

  private ringInsert(rt: MatchRuntime, b: Ball): void {
    const ring = rt.ring;
    const last = ring[ring.length - 1];
    if (!last || b.seq > last.seq) {
      ring.push(b);
    } else {
      let i = ring.length - 1;
      while (i >= 0 && ring[i]!.seq > b.seq) i--;
      if (i >= 0 && ring[i]!.seq === b.seq) ring[i] = b;
      else ring.splice(i + 1, 0, b);
    }
    if (ring.length > this.cfg.ws.ringSize) ring.splice(0, ring.length - this.cfg.ws.ringSize);
    if (b.seq > rt.lastSeq) rt.lastSeq = b.seq;
    rt.version++;
  }

  private ringCovers(rt: MatchRuntime, since: number): boolean {
    const ring = rt.ring;
    if (since >= rt.lastSeq) return true;
    if (ring.length === 0) return false;
    const first = ring[0]!;
    const last = ring[ring.length - 1]!;
    return first.seq <= since + 1 && ring.length === last.seq - first.seq + 1;
  }

  /** Balls with seq > since, from memory when it provably covers the range, otherwise from the database. */
  async ballsSince(rt: MatchRuntime, since: number, limit: number): Promise<Ball[]> {
    if (this.ringCovers(rt, since)) {
      const ring = rt.ring;
      let lo = 0;
      let hi = ring.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (ring[mid]!.seq > since) hi = mid;
        else lo = mid + 1;
      }
      return ring.slice(lo, lo + limit);
    }
    return ballsSince(this.db, rt.id, since, limit);
  }

  /** The most recent game's balls plus a cache key, for GET /snapshot. */
  async currentGameBalls(matchId: string): Promise<{ balls: Ball[]; lastSeq: number; version: number }> {
    const rt = await this.warm(matchId);
    let game = 0;
    for (const b of rt.ring) if (b.game > game) game = b.game;
    return { balls: rt.ring.filter((b) => b.game === game), lastSeq: rt.lastSeq, version: rt.version };
  }

  cachedSnapshot(matchId: string, version: number): string | undefined {
    const s = this.runtimes.get(matchId)?.snapshot;
    return s && s.version === version ? s.json : undefined;
  }

  storeSnapshot(matchId: string, seq: number, version: number, json: string): void {
    const rt = this.runtime(matchId);
    rt.snapshot = { seq, version, json };
  }

  // ---- inbound events ----------------------------------------------------------------------------------------

  /** Called for every event from the bus (including this instance's own). Never throws: it runs inside bus callbacks. */
  ingest(matchId: string, env: BusEnvelope): void {
    try {
      this.dispatch(matchId, env);
    } catch (err) {
      this.log.error({ err: (err as Error).message, matchId }, 'hub could not process an event');
    }
  }

  private dispatch(matchId: string, env: BusEnvelope): void {
    const rt = this.runtime(matchId);
    const f: ServerEvent = env.f;
    if (f.type === 'ball') {
      rt.lastBallAt = Date.now();
      this.ingestBall(rt, f);
      return;
    }
    if (f.type === 'commentary') {
      const b = rt.ring.find((x) => x.seq === f.seq);
      if (b) {
        b.commentary = f.text;
        b.commentarySource = f.source;
        rt.version++;
      }
    }
    const frame = JSON.stringify(f);
    if (env.u) {
      const set = rt.byUser.get(env.u);
      if (set) for (const c of set) this.send(c, frame);
      return;
    }
    for (const c of rt.clients) this.send(c, frame);
  }

  private ingestBall(rt: MatchRuntime, ball: Ball): void {
    const known = rt.ring.length > 0 && rt.ring[rt.ring.length - 1]!.seq >= ball.seq && rt.ring.some((x) => x.seq === ball.seq);
    this.ringInsert(rt, ball);
    if (known) return; // duplicate delivery (publish + watchdog), clients already have it
    const frame = JSON.stringify(ball);
    for (const c of rt.clients) {
      if (c.mode !== 'live') {
        c.queue.push(ball);
      } else if (ball.seq === c.lastSeq + 1) {
        this.send(c, frame);
        c.lastSeq = ball.seq;
      } else if (ball.seq > c.lastSeq + 1) {
        c.mode = 'replay';
        c.queue.push(ball);
        void this.catchUp(rt, c);
      }
    }
  }

  // ---- clients -----------------------------------------------------------------------------------------------

  async attach(ws: WebSocket, p: { matchId: string; since: number | undefined; userId: string | null; ip: string }): Promise<void> {
    let rt: MatchRuntime;
    try {
      rt = await this.warm(p.matchId);
    } catch (err) {
      this.log.error({ err: (err as Error).message, matchId: p.matchId }, 'could not load the match for a websocket client');
      ws.close(1011, 'try again later');
      return;
    }
    // The socket may have closed while the match was loading: its 'close' event is already gone, so never register it.
    if (ws.readyState !== WebSocket.OPEN) return;
    const since = p.since !== undefined && Number.isFinite(p.since) ? Math.max(0, Math.floor(p.since)) : undefined;
    const c: Client = {
      id: this.nextClientId++,
      ws,
      matchId: p.matchId,
      userId: p.userId,
      ip: p.ip,
      lastSeq: since ?? rt.lastSeq,
      mode: since === undefined ? 'live' : 'replay',
      queue: [],
      alive: true,
      closed: false,
    };
    this.perIp.set(p.ip, (this.perIp.get(p.ip) ?? 0) + 1);
    rt.clients.add(c);
    if (c.userId) {
      let set = rt.byUser.get(c.userId);
      if (!set) rt.byUser.set(c.userId, (set = new Set()));
      set.add(c);
    }
    ws.on('pong', () => {
      c.alive = true;
    });
    ws.on('message', (data) => {
      c.alive = true;
      const now = Date.now();
      if (c.msgWindowAt === undefined || now - c.msgWindowAt >= 1000) {
        c.msgWindowAt = now;
        c.msgCount = 0;
      }
      c.msgCount = (c.msgCount ?? 0) + 1;
      if (c.msgCount > MAX_MESSAGES_PER_SECOND) {
        if (c.msgCount === MAX_MESSAGES_PER_SECOND + 1) {
          this.log.warn({ clientId: c.id, ip: c.ip }, 'websocket client flooding the server, closing it');
          c.closed = true;
          ws.close(1008, 'too many messages');
        }
        return;
      }
      // Only a literal 4-byte "ping" gets a "pong" (latency probe); anything else is ignored without decoding.
      const size = Array.isArray(data) ? data.reduce((n, b) => n + b.length, 0) : data.byteLength;
      if (size === 4 && data.toString() === 'ping') this.send(c, JSON.stringify({ type: 'pong', t: Date.now() }));
    });
    ws.on('error', () => undefined);
    ws.on('close', () => this.detach(rt, c));
    if (since !== undefined) void this.catchUp(rt, c);
  }

  private detach(rt: MatchRuntime, c: Client): void {
    if (c.closed && !rt.clients.has(c)) return;
    c.closed = true;
    rt.clients.delete(c);
    if (c.userId) {
      const set = rt.byUser.get(c.userId);
      set?.delete(c);
      if (set && set.size === 0) rt.byUser.delete(c.userId);
    }
    const n = (this.perIp.get(c.ip) ?? 1) - 1;
    if (n <= 0) this.perIp.delete(c.ip);
    else this.perIp.set(c.ip, n);
    // Matches that do not exist (or have no balls) must not pile up as runtimes just because someone asked for them.
    if (rt.clients.size === 0 && rt.ring.length === 0 && !rt.warming) this.runtimes.delete(rt.id);
  }

  private send(c: Client, data: string): void {
    if (c.closed || c.ws.readyState !== WebSocket.OPEN) return;
    if (c.ws.bufferedAmount > this.cfg.ws.maxBufferedBytes) {
      this.dropSlow(c);
      return;
    }
    try {
      c.ws.send(data);
    } catch (err) {
      // One broken socket must not stop the ball from reaching everybody else.
      this.log.warn({ err: (err as Error).message, clientId: c.id }, 'websocket send failed, dropping the client');
      this.kill(c);
    }
  }

  /** A slow consumer must not hold memory for everyone else: drop it, it will reconnect and replay by seq. */
  private dropSlow(c: Client): void {
    c.closed = true;
    c.ws.close(1013, 'slow consumer');
    // The close frame queues behind the full buffer: make sure the socket (and its memory) really goes away.
    setTimeout(() => c.ws.terminate(), 3000).unref();
  }

  private kill(c: Client): void {
    c.closed = true;
    try {
      c.ws.terminate();
    } catch {
      // already gone
    }
  }

  /** Waits (bounded by one heartbeat interval) until the socket has flushed enough to take more replay frames. */
  private async waitDrained(c: Client): Promise<boolean> {
    const high = this.cfg.ws.maxBufferedBytes / 2;
    if (c.ws.bufferedAmount <= high) return !c.closed;
    const deadline = Date.now() + this.cfg.ws.pingIntervalMs;
    while (c.ws.bufferedAmount > high) {
      if (c.closed || c.ws.readyState !== WebSocket.OPEN) return false;
      if (Date.now() >= deadline) {
        this.dropSlow(c);
        return false;
      }
      await new Promise((r) => setTimeout(r, 20));
    }
    return !c.closed;
  }

  /**
   * Brings a client up to date: sends every ball after c.lastSeq in order, then drains the balls that arrived
   * meanwhile, then flips to live. No await sits between the last queue check and the flip, so nothing is lost.
   */
  private async catchUp(rt: MatchRuntime, c: Client): Promise<void> {
    try {
      for (let round = 0; round < 50; round++) {
        if (c.closed) return;
        if (round === 0 && c.queue.length === 0 && c.lastSeq > rt.lastSeq && (await this.isAhead(rt, c.lastSeq))) {
          // The client is ahead of the server (e.g. the database was reset): tell it to start over.
          this.resync(rt, c, 'since_ahead_of_server');
        }
        const missed = await this.ballsSince(rt, c.lastSeq, this.cfg.ws.maxReplay + 1);
        if (missed.length > this.cfg.ws.maxReplay) {
          this.resync(rt, c, 'too_far_behind');
        } else if (c.lastSeq > 0 && missed.length > 0 && missed[0]!.seq > c.lastSeq + 1) {
          // Retention pruned the balls between the client and the oldest one we still have: replaying would leave a hole.
          this.resync(rt, c, 'history_pruned');
        } else {
          for (const b of missed) {
            if (b.seq <= c.lastSeq) continue;
            if (!(await this.waitDrained(c))) return;
            this.send(c, JSON.stringify(b));
            c.lastSeq = b.seq;
          }
        }
        // Flush what arrived meanwhile, paced to the reader; the empty check and the flip to live have no await between them.
        for (;;) {
          c.queue.sort((a, b) => a.seq - b.seq);
          const head = c.queue[0];
          if (!head) {
            c.mode = 'live';
            return;
          }
          if (head.seq <= c.lastSeq) {
            c.queue.shift();
            continue;
          }
          if (head.seq !== c.lastSeq + 1) break; // a hole: read again
          if (c.ws.bufferedAmount > this.cfg.ws.maxBufferedBytes / 2) {
            if (!(await this.waitDrained(c))) return;
            continue; // the queue may have changed while we waited
          }
          this.send(c, JSON.stringify(head));
          c.lastSeq = head.seq;
          c.queue.shift();
        }
        await new Promise((r) => setTimeout(r, 25));
      }
      this.log.warn({ matchId: rt.id, clientId: c.id }, 'catch-up did not converge, closing client');
      c.ws.close(1011, 'resync required');
    } catch (err) {
      this.log.error({ err: (err as Error).message, matchId: rt.id }, 'catch-up failed');
      if (!c.closed) c.ws.close(1011, 'replay failed');
    }
  }

  /** The client skips straight to what is live now; it is expected to reload the snapshot and reconnect. */
  private resync(rt: MatchRuntime, c: Client, reason: 'since_ahead_of_server' | 'too_far_behind' | 'history_pruned'): void {
    this.send(c, JSON.stringify({ type: 'resync', matchId: rt.id, reason, lastSeq: rt.lastSeq }));
    c.lastSeq = rt.lastSeq;
    c.queue = [];
  }

  /** A client is ahead only if the database agrees: this instance may simply not have heard of the latest balls yet. */
  private async isAhead(rt: MatchRuntime, seq: number): Promise<boolean> {
    const { rows } = await this.db.query<{ last_seq: number }>('select last_seq from matches where id = $1', [rt.id]);
    return seq > Math.max(rt.lastSeq, rows[0]?.last_seq ?? 0);
  }

  private heartbeat(): void {
    for (const rt of this.runtimes.values()) {
      for (const c of rt.clients) {
        if (!c.alive) {
          this.kill(c);
          continue;
        }
        c.alive = false;
        try {
          c.ws.ping();
        } catch {
          this.kill(c);
        }
      }
    }
  }

  private async watchdog(): Promise<void> {
    if (this.closing) return;
    for (const rt of this.runtimes.values()) {
      if (rt.clients.size === 0 || !rt.warmed || Date.now() - rt.lastBallAt < 3000) continue;
      try {
        const missed = await ballsSince(this.db, rt.id, rt.lastSeq, 200);
        for (const b of missed) this.ingest(rt.id, { k: 'ball', f: b });
      } catch (err) {
        this.log.warn({ err: (err as Error).message }, 'hub watchdog failed');
      }
    }
  }
}
