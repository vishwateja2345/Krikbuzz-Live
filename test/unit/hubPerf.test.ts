import { EventEmitter } from 'node:events';
import { performance } from 'node:perf_hooks';
import type { WebSocket } from 'ws';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { Ball, ServerEvent } from '../../src/shared/types';
import type { Config } from '../../src/server/config';
import type { Db } from '../../src/server/db';
import { Hub } from '../../src/server/realtime/hub';
import type { BusEnvelope } from '../../src/server/realtime/bus';
import { ballsSince } from '../../src/server/services/balls';
import { createTestDb, seedMatch, silentLog, sleep, testConfig, uniqueMatchId, type SeededMatch } from '../helpers/db';

/** A socket double with a TCP-like `_socket` that records cork/uncork, as the real ws connection has. */
class FakeWs extends EventEmitter {
  readyState = 1;
  bufferedAmount = 0;
  sent: string[] = [];
  pings = 0;
  corked = 0;
  corks = 0;
  uncorks = 0;
  sentWhileCorked = 0;
  sendCostMs = 0;
  readonly _socket = {
    cork: () => {
      this.corked++;
      this.corks++;
    },
    uncork: () => {
      this.corked--;
      this.uncorks++;
    },
  };

  send(data: string): void {
    const end = performance.now() + this.sendCostMs;
    while (performance.now() < end) {
      // simulates the cost of a real socket write
    }
    if (this.corked > 0) this.sentWhileCorked++;
    this.sent.push(data);
  }
  ping(): void {
    this.pings++;
    queueMicrotask(() => this.emit('pong'));
  }
  close(): void {
    this.readyState = 3;
    queueMicrotask(() => this.emit('close'));
  }
  terminate(): void {
    this.readyState = 3;
    this.emit('close');
  }
  seqs(): number[] {
    return this.sent.map((s) => JSON.parse(s) as { type: string; seq: number }).filter((f) => f.type === 'ball').map((f) => f.seq);
  }
}

const asWs = (w: FakeWs) => w as unknown as WebSocket;
const env = (f: ServerEvent): BusEnvelope => ({ k: f.type, f });
const range = (a: number, b: number) => Array.from({ length: b - a + 1 }, (_, i) => a + i);

async function waitFor(cond: () => boolean, ms = 3000, label = 'condition'): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${label}`);
    await sleep(5);
  }
}

/** Counts (and optionally delays) the replay reads that hit the balls table. */
function countingDb(inner: Db, delayMs = 0): Db & { reads: number } {
  const wrapped = {
    kind: inner.kind,
    reads: 0,
    async query(text: string, params?: unknown[]) {
      if (/from balls where match_id/.test(text) && /seq >/.test(text)) wrapped.reads++;
      const r = await inner.query(text, params);
      if (delayMs > 0) await sleep(delayMs);
      return r as never;
    },
    exec: inner.exec.bind(inner),
    tx: inner.tx.bind(inner),
    close: inner.close.bind(inner),
  };
  return wrapped as Db & { reads: number };
}

let db: Db;
const hubs: Hub[] = [];
beforeAll(async () => {
  db = await createTestDb();
});
afterAll(async () => {
  await db.close();
});
afterEach(async () => {
  for (const h of hubs.splice(0)) await h.stop();
});

const newHub = (ws: Partial<Config['ws']> = {}, dbOverride?: Db) => {
  const hub = new Hub(testConfig({ ws }), dbOverride ?? db, silentLog);
  hubs.push(hub);
  return hub;
};

async function seed(n: number): Promise<{ s: SeededMatch; id: string }> {
  const s = await seedMatch(db, uniqueMatchId('p'));
  for (let i = 0; i < n; i++) await s.matches.deliver(s.matchId);
  return { s, id: s.matchId };
}

async function more(s: SeededMatch): Promise<Ball> {
  return (await s.matches.deliver(s.matchId))!.ball;
}

describe('Hub performance paths: replay bursts, shared reads, spread pings, replay turns', () => {
  it('replays a burst in order inside one cork window, and sends a live ball uncorked', async () => {
    const { s, id } = await seed(30);
    const hub = newHub();
    await hub.warm(id);
    const ws = new FakeWs();
    await hub.attach(asWs(ws), { matchId: id, since: 0, userId: null, ip: '10.0.0.1' });
    await waitFor(() => ws.seqs().length === 30);
    expect(ws.seqs()).toEqual(range(1, 30));
    expect(ws.sentWhileCorked).toBe(30);
    expect(ws.corks).toBeGreaterThanOrEqual(1);
    expect(ws.corked).toBe(0);
    expect(ws.corks).toBe(ws.uncorks);
    await waitFor(() => (hub.runtime(id).clients.values().next().value as { mode: string }).mode === 'live');
    hub.ingest(id, env(await more(s)));
    expect(ws.seqs().at(-1)).toBe(31);
    expect(ws.sentWhileCorked).toBe(30);
  });

  it('serves clients replaying from the same point with one database read, also when they arrive one after the other', async () => {
    const { id } = await seed(30);
    const counting = countingDb(db, 30);
    const hub = newHub({ ringSize: 4 }, counting);
    await hub.warm(id);
    const sockets = Array.from({ length: 5 }, () => new FakeWs());
    await Promise.all(sockets.map((w, i) => hub.attach(asWs(w), { matchId: id, since: 2, userId: null, ip: `10.0.0.${i + 1}` })));
    await waitFor(() => sockets.every((w) => w.seqs().length === 28));
    for (const w of sockets) expect(w.seqs()).toEqual(range(3, 30));
    expect(counting.reads).toBe(1);
    const late = new FakeWs(); // arrives after the read finished: a mass replay is a stream of arrivals, not one instant
    await hub.attach(asWs(late), { matchId: id, since: 2, userId: null, ip: '10.0.0.9' });
    await waitFor(() => late.seqs().length === 28);
    expect(late.seqs()).toEqual(range(3, 30));
    expect(counting.reads).toBe(1);
  });

  it('does not strand a client behind a shared read that predates its attach', async () => {
    const { s, id } = await seed(30);
    const counting = countingDb(db, 80);
    const hub = newHub({ ringSize: 6 }, counting);
    await hub.warm(id);
    const a = new FakeWs();
    const b = new FakeWs();
    await hub.attach(asWs(a), { matchId: id, since: 2, userId: null, ip: '10.0.0.1' }); // starts the read (sees balls up to 30)
    hub.ingest(id, env(await more(s))); // ball 31 is committed and heard of while that read is in flight
    await hub.attach(asWs(b), { matchId: id, since: 2, userId: null, ip: '10.0.0.2' }); // joins the same read, which does not contain 31
    await waitFor(() => a.seqs().length === 29 && b.seqs().length === 29, 3000, 'both clients to catch up');
    expect(a.seqs()).toEqual(range(3, 31));
    expect(b.seqs()).toEqual(range(3, 31));
    expect(counting.reads).toBe(1);
    expect((await ballsSince(db, id, 30, 10)).map((x) => x.seq)).toEqual([31]);
  });

  it('only a replay shares a read: a direct ballsSince() call (the GET /balls route) always reads fresh data', async () => {
    const { s, id } = await seed(30);
    const counting = countingDb(db);
    const hub = newHub({ ringSize: 4 }, counting);
    await hub.warm(id);
    const rt = hub.runtime(id);
    expect((await hub.ballsSince(rt, 2, 100)).map((x) => x.seq)).toEqual(range(3, 30));
    await more(s); // ball 31 is committed but this hub has not heard of it yet
    expect((await hub.ballsSince(rt, 2, 100)).map((x) => x.seq)).toEqual(range(3, 31));
    expect(counting.reads).toBe(2);
  });

  it('spreads pings over the interval: every client still gets one per interval, and dead ones are reaped', async () => {
    const { id } = await seed(3);
    const hub = newHub({ pingIntervalMs: 400 });
    const sockets = Array.from({ length: 40 }, () => new FakeWs());
    for (const [i, w] of sockets.entries()) await hub.attach(asWs(w), { matchId: id, since: undefined, userId: null, ip: `10.0.1.${i + 1}` });
    const dead = sockets[39]!;
    dead.removeAllListeners('pong');
    dead.ping = () => {
      dead.pings++;
    };
    hub.start();
    await waitFor(() => sockets.some((w) => w.pings > 0), 2000, 'the first ping');
    expect(sockets.filter((w) => w.pings > 0).length).toBeLessThan(40);
    await waitFor(() => sockets.every((w) => w.pings >= 1), 2000, 'every client to be pinged once');
    expect(sockets.every((w) => w.pings <= 2)).toBe(true);
    await waitFor(() => dead.readyState === 3, 3000, 'the silent client to be dropped');
    expect(sockets[0]!.readyState).toBe(1);
    expect(hub.viewers(id)).toBe(39);
  });

  it('spreads a mass replay over many event-loop turns so accepts, timers and live balls are not starved', async () => {
    const { id } = await seed(30);
    const hub = newHub();
    await hub.warm(id);
    let turns = 0;
    const ticker = setInterval(() => turns++, 0);
    const sockets = Array.from({ length: 100 }, () => {
      const w = new FakeWs();
      w.sendCostMs = 0.15; // 100 clients x 30 balls x 0.15 ms = about 450 ms of replay work
      return w;
    });
    await Promise.all(sockets.map((w, i) => hub.attach(asWs(w), { matchId: id, since: 0, userId: null, ip: `10.0.2.${i + 1}` })));
    await waitFor(() => sockets.every((w) => w.seqs().length === 30), 10_000, 'every client to be replayed');
    clearInterval(ticker);
    expect(turns).toBeGreaterThanOrEqual(10);
    for (const w of sockets) expect(w.seqs()).toEqual(range(1, 30));
  });
});
