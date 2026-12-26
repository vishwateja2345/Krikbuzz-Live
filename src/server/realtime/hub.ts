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
}

class MatchRuntime {
  /** Most recent balls, ascending by seq, used for instant replay and snapshots without touching the DB. */
  ring: Ball[] = [];
  lastSeq = 0;
  lastEventAt = Date.now();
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

  /** Called for every event from the bus (including this instance's own). */
  ingest(matchId: string, env: BusEnvelope): void {
    const rt = this.runtime(matchId);
    rt.lastEventAt = Date.now();
    const f: ServerEvent = env.f;
    if (f.type === 'ball') {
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
    const rt = await this.warm(p.matchId);
    const c: Client = {
      id: this.nextClientId++,
      ws,
      matchId: p.matchId,
      userId: p.userId,
      ip: p.ip,
      lastSeq: p.since ?? rt.lastSeq,
      mode: p.since === undefined ? 'live' : 'replay',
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
      // The protocol is server -> client only. A literal "ping" gets a "pong" so apps can measure latency.
      if (data.toString() === 'ping') this.send(c, JSON.stringify({ type: 'pong', t: Date.now() }));
    });
    ws.on('error', () => undefined);
    ws.on('close', () => this.detach(rt, c));
    if (p.since !== undefined) void this.catchUp(rt, c);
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
  }

  private send(c: Client, data: string): void {
    if (c.closed || c.ws.readyState !== WebSocket.OPEN) return;
    if (c.ws.bufferedAmount > this.cfg.ws.maxBufferedBytes) {
      // A slow consumer must not hold memory for everyone else: drop it, it will reconnect and replay by seq.
      c.closed = true;
      c.ws.close(1013, 'slow consumer');
      return;
    }
    c.ws.send(data);
  }

  /**
   * Brings a client up to date: sends every ball after c.lastSeq in order, then drains the balls that arrived
   * meanwhile, then flips to live. No await sits between the last queue check and the flip, so nothing is lost.
   */
  private async catchUp(rt: MatchRuntime, c: Client): Promise<void> {
    try {
      for (let round = 0; round < 50; round++) {
        if (c.closed) return;
        if (c.lastSeq > rt.lastSeq && rt.lastSeq > 0 && round === 0 && c.queue.length === 0) {
          // The client is ahead of the server (e.g. the database was reset): tell it to start over.
          this.send(c, JSON.stringify({ type: 'resync', matchId: rt.id, reason: 'since_ahead_of_server', lastSeq: rt.lastSeq }));
          c.lastSeq = rt.lastSeq;
        }
        const missed = await this.ballsSince(rt, c.lastSeq, this.cfg.ws.maxReplay + 1);
        if (missed.length > this.cfg.ws.maxReplay) {
          this.send(c, JSON.stringify({ type: 'resync', matchId: rt.id, reason: 'too_far_behind', lastSeq: rt.lastSeq }));
          c.lastSeq = rt.lastSeq;
          c.queue = [];
        } else {
          for (const b of missed) {
            if (b.seq > c.lastSeq) {
              this.send(c, JSON.stringify(b));
              c.lastSeq = b.seq;
            }
          }
        }
        c.queue.sort((a, b) => a.seq - b.seq);
        while (c.queue.length > 0) {
          const head = c.queue[0]!;
          if (head.seq <= c.lastSeq) c.queue.shift();
          else if (head.seq === c.lastSeq + 1) {
            this.send(c, JSON.stringify(head));
            c.lastSeq = head.seq;
            c.queue.shift();
          } else break;
        }
        if (c.queue.length === 0) {
          c.mode = 'live';
          return;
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

  private heartbeat(): void {
    for (const rt of this.runtimes.values()) {
      for (const c of rt.clients) {
        if (!c.alive) {
          c.ws.terminate();
          continue;
        }
        c.alive = false;
        try {
          c.ws.ping();
        } catch {
          c.ws.terminate();
        }
      }
    }
  }

  private async watchdog(): Promise<void> {
    if (this.closing) return;
    for (const rt of this.runtimes.values()) {
      if (rt.clients.size === 0 || !rt.warmed || Date.now() - rt.lastEventAt < 3000) continue;
      try {
        const missed = await ballsSince(this.db, rt.id, rt.lastSeq, 200);
        for (const b of missed) this.ingest(rt.id, { k: 'ball', f: b });
      } catch (err) {
        this.log.warn({ err: (err as Error).message }, 'hub watchdog failed');
      }
    }
  }
}
