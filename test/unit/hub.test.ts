import { EventEmitter } from 'node:events';
import type { WebSocket } from 'ws';
import { afterEach, beforeAll, afterAll, describe, expect, it, vi } from 'vitest';
import type { Ball, ServerEvent } from '../../src/shared/types';
import type { Config } from '../../src/server/config';
import type { Db } from '../../src/server/db';
import { Hub } from '../../src/server/realtime/hub';
import { LocalBus, RedisBus, type BusEnvelope } from '../../src/server/realtime/bus';
import { ballsSince } from '../../src/server/services/balls';
import { Rng } from '../../src/server/sim/rng';
import { createTestDb, seedMatch, silentLog, sleep, testConfig, uniqueMatchId, type SeededMatch } from '../helpers/db';

class FakeWs extends EventEmitter {
  readyState = 1;
  bufferedAmount = 0;
  sent: string[] = [];
  closes: Array<{ code?: number; reason?: string }> = [];
  pings = 0;
  terminated = false;
  sendThrows = false;
  autoPong = true;
  trackBuffer = false;
  private timer: NodeJS.Timeout | undefined;

  send(data: string): void {
    if (this.sendThrows) throw new Error('socket exploded');
    this.sent.push(data);
    if (this.trackBuffer) this.bufferedAmount += data.length;
  }
  ping(): void {
    this.pings++;
    if (this.autoPong) queueMicrotask(() => this.emit('pong'));
  }
  close(code?: number, reason?: string): void {
    this.closes.push({ code, reason });
    if (this.readyState === 1) {
      this.readyState = 2;
      queueMicrotask(() => {
        this.readyState = 3;
        this.emit('close', code, reason);
      });
    }
  }
  terminate(): void {
    this.terminated = true;
    if (this.readyState !== 3) {
      this.readyState = 3;
      this.emit('close', 1006, '');
    }
  }
  /** A reader that consumes `bytes` of the buffer every `ms`. */
  drain(ms: number, bytes: number): this {
    this.timer = setInterval(() => {
      this.bufferedAmount = Math.max(0, this.bufferedAmount - bytes);
    }, ms);
    return this;
  }
  stop(): void {
    if (this.timer) clearInterval(this.timer);
  }
  frames(): Array<Record<string, any>> {
    return this.sent.map((s) => JSON.parse(s));
  }
  seqs(): number[] {
    return this.frames().filter((f) => f.type === 'ball').map((f) => f.seq as number);
  }
  ofType(type: string): Array<Record<string, any>> {
    return this.frames().filter((f) => f.type === type);
  }
}

const asWs = (w: FakeWs) => w as unknown as WebSocket;
const env = (f: ServerEvent, u?: string): BusEnvelope => ({ k: f.type, f, u });
const range = (a: number, b: number) => Array.from({ length: b - a + 1 }, (_, i) => a + i);

async function waitFor(cond: () => boolean, ms = 3000, label = 'condition'): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${label}`);
    await sleep(5);
  }
}

/** A Db whose reads see the state at call time but are answered `delay` ms later (a slow replica). */
function slowDb(inner: Db): Db & { delay: number } {
  return {
    kind: inner.kind,
    delay: 0,
    async query(text: string, params?: unknown[]) {
      const r = await inner.query(text, params);
      if (this.delay > 0) await sleep(this.delay);
      return r as any;
    },
    exec: inner.exec.bind(inner),
    tx: inner.tx.bind(inner),
    close: inner.close.bind(inner),
  };
}

let db: Db;
const hubs: Hub[] = [];
const sockets: FakeWs[] = [];
beforeAll(async () => {
  db = await createTestDb();
});
afterAll(async () => {
  await db.close();
});
afterEach(async () => {
  for (const w of sockets.splice(0)) w.stop();
  for (const h of hubs.splice(0)) await h.stop();
});

const newHub = (ws: Partial<Config['ws']> = {}, dbOverride?: Db) => {
  const hub = new Hub(testConfig({ ws }), dbOverride ?? db, silentLog);
  hubs.push(hub);
  return hub;
};
const socket = () => {
  const w = new FakeWs();
  sockets.push(w);
  return w;
};

async function seed(n: number): Promise<{ s: SeededMatch; id: string; balls: Ball[] }> {
  const s = await seedMatch(db, uniqueMatchId('h'));
  for (let i = 0; i < n; i++) await s.matches.deliver(s.matchId);
  return { s, id: s.matchId, balls: await ballsSince(db, s.matchId, 0, 10_000) };
}

/** Delivers one more ball to the DB only (the hub has not heard about it). */
async function more(s: SeededMatch, n = 1): Promise<Ball[]> {
  const out: Ball[] = [];
  for (let i = 0; i < n; i++) out.push((await s.matches.deliver(s.matchId))!.ball);
  return out;
}

const ip = (n = 1) => `10.0.0.${n}`;

describe('Hub: live delivery and replay', () => {
  it('sends only live balls to a client without `since`, in order, and ignores duplicates', async () => {
    const { s, id } = await seed(10);
    const hub = newHub();
    await hub.warm(id);
    const ws = socket();
    await hub.attach(asWs(ws), { matchId: id, since: undefined, userId: null, ip: ip() });
    expect(ws.sent).toEqual([]);
    const [b11, b12] = await more(s, 2);
    hub.ingest(id, env(b11!));
    hub.ingest(id, env(b11!)); // duplicate (publish + watchdog)
    hub.ingest(id, env(b12!));
    hub.ingest(id, env((await ballsSince(db, id, 2, 1))[0]!)); // an old ball
    expect(ws.seqs()).toEqual([11, 12]);
    // the frame is exactly the REST representation of the ball
    expect(ws.frames()[0]).toEqual(JSON.parse(JSON.stringify(b11)));
    expect(hub.viewers(id)).toBe(1);
    expect(hub.lastSeq(id)).toBe(12);
    const rt = hub.runtime(id);
    expect(rt.ring.map((b) => b.seq)).toEqual(range(1, 12));
  });

  it('replays every ball after `since` from memory, then goes live', async () => {
    const { s, id, balls } = await seed(10);
    const hub = newHub();
    await hub.warm(id);
    const ws = socket();
    await hub.attach(asWs(ws), { matchId: id, since: 5, userId: null, ip: ip() });
    await waitFor(() => ws.seqs().length === 5);
    expect(ws.seqs()).toEqual([6, 7, 8, 9, 10]);
    expect(ws.frames().map((f) => f.commentary)).toEqual(balls.slice(5).map((b) => b.commentary));
    const [b11] = await more(s);
    hub.ingest(id, env(b11!));
    expect(ws.seqs()).toEqual([6, 7, 8, 9, 10, 11]);
  });

  it('replays from the database when the ring does not reach back far enough', async () => {
    const { id } = await seed(30);
    const hub = newHub({ ringSize: 4 });
    await hub.warm(id);
    expect(hub.runtime(id).ring.map((b) => b.seq)).toEqual([27, 28, 29, 30]);
    const ws = socket();
    await hub.attach(asWs(ws), { matchId: id, since: 2, userId: null, ip: ip() });
    await waitFor(() => ws.seqs().length === 28);
    expect(ws.seqs()).toEqual(range(3, 30));
  });

  it('a client that is exactly up to date gets nothing until the next ball', async () => {
    const { s, id } = await seed(10);
    const hub = newHub();
    const ws = socket();
    await hub.attach(asWs(ws), { matchId: id, since: 10, userId: null, ip: ip() });
    await sleep(40);
    expect(ws.sent).toEqual([]);
    hub.ingest(id, env((await more(s))[0]!));
    expect(ws.seqs()).toEqual([11]);
  });

  it('keeps replay-before-live ordering when balls arrive DURING the replay read (some in the read, some not)', async () => {
    const { s, id } = await seed(10);
    const sdb = slowDb(db);
    const hub = newHub({ ringSize: 4 }, sdb);
    await hub.warm(id); // ring: 7..10, the replay for since=2 must go to the database
    const [b11, b12] = await more(s, 2); // in the DB before the read starts, not yet known to the hub
    sdb.delay = 80;
    const ws = socket();
    await hub.attach(asWs(ws), { matchId: id, since: 2, userId: null, ip: ip() });
    const [b13] = await more(s); // committed after the read snapshot: only the live path can deliver it
    hub.ingest(id, env(b13!));
    hub.ingest(id, env(b11!));
    hub.ingest(id, env(b12!));
    await waitFor(() => ws.seqs().length >= 11, 3000, 'replay to finish');
    await sleep(60);
    expect(ws.seqs()).toEqual(range(3, 13));
    sdb.delay = 0;
    const [b14] = await more(s);
    hub.ingest(id, env(b14!));
    expect(ws.seqs()).toEqual(range(3, 14));
  });
});

describe('Hub: gaps, resync and pruned history', () => {
  it('repairs a gap from the database and keeps delivering in order', async () => {
    const { s, id } = await seed(10);
    const hub = newHub();
    await hub.warm(id);
    const ws = socket();
    await hub.attach(asWs(ws), { matchId: id, since: undefined, userId: null, ip: ip() });
    const [, b12] = await more(s, 2);
    hub.ingest(id, env(b12!)); // 11 was lost on the bus
    await waitFor(() => ws.seqs().length === 2);
    expect(ws.seqs()).toEqual([11, 12]);
    const [, b14] = await more(s, 2);
    hub.ingest(id, env(b14!)); // 13 lost
    await waitFor(() => ws.seqs().length === 4);
    expect(ws.seqs()).toEqual([11, 12, 13, 14]);
    const [b15] = await more(s);
    hub.ingest(id, env(b15!)); // back to normal: delivered directly
    expect(ws.seqs()).toEqual([11, 12, 13, 14, 15]);
  });

  it('never trusts a ring with a hole: coverage requires contiguity and a start at or before since + 1', async () => {
    const { s, id } = await seed(20);
    const hub = newHub({ ringSize: 5 });
    const rt = await hub.warm(id);
    expect(rt.ring.map((b) => b.seq)).toEqual(range(16, 20));
    const seqs = async (since: number, limit = 100) => (await hub.ballsSince(rt, since, limit)).map((b) => b.seq);
    expect(await seqs(19)).toEqual([20]);
    expect(await seqs(20)).toEqual([]);
    expect(await seqs(99)).toEqual([]);
    expect(await seqs(15)).toEqual(range(16, 20));
    expect(await seqs(15, 2)).toEqual([16, 17]);
    expect(await seqs(14)).toEqual(range(15, 20)); // starts before the ring: served by the DB
    expect(await seqs(0, 3)).toEqual([1, 2, 3]);
    const [, , b23] = await more(s, 3);
    hub.ingest(id, env(b23!)); // 21 and 22 never reached the hub
    expect(rt.ring.map((b) => b.seq)).toEqual([17, 18, 19, 20, 23]);
    expect(await seqs(19)).toEqual([20, 21, 22, 23]); // the hole is filled from the database
    expect(await seqs(20)).toEqual([21, 22, 23]);
    expect(await seqs(23)).toEqual([]);
  });

  it('inserts late balls into the ring in order and replaces duplicates', async () => {
    const { s, id, balls } = await seed(6);
    const hub = newHub();
    const rt = await hub.warm(id);
    const [b7, b8, b9] = await more(s, 3);
    hub.ingest(id, env(b9!));
    hub.ingest(id, env(b7!));
    hub.ingest(id, env(b8!));
    hub.ingest(id, env({ ...b8!, commentary: 'edited' }));
    expect(rt.ring.map((b) => b.seq)).toEqual(range(1, 9));
    expect(rt.ring[7]!.commentary).toBe('edited');
    expect(rt.lastSeq).toBe(9);
    expect(balls).toHaveLength(6);
  });

  it('tells a client whose `since` is ahead of the server to resync, then continues live', async () => {
    const { s, id } = await seed(10);
    const hub = newHub();
    const ws = socket();
    await hub.attach(asWs(ws), { matchId: id, since: 50, userId: null, ip: ip() });
    await waitFor(() => ws.ofType('resync').length === 1);
    expect(ws.frames()).toEqual([{ type: 'resync', matchId: id, reason: 'since_ahead_of_server', lastSeq: 10 }]);
    hub.ingest(id, env((await more(s))[0]!));
    expect(ws.seqs()).toEqual([11]);

    // an empty match counts too (a reset database)
    const empty = await seedMatch(db, uniqueMatchId('h'));
    const ws2 = socket();
    await hub.attach(asWs(ws2), { matchId: empty.matchId, since: 5, userId: null, ip: ip(2) });
    await waitFor(() => ws2.ofType('resync').length === 1);
    expect(ws2.frames()[0]).toMatchObject({ reason: 'since_ahead_of_server', lastSeq: 0 });
  });

  it('does not call a client "ahead" just because this instance has not heard of the latest balls yet', async () => {
    const { s, id } = await seed(10);
    const hub = newHub();
    await hub.warm(id);
    const [, b12] = await more(s, 2); // committed, but the bus message to this instance is late
    const ws = socket();
    await hub.attach(asWs(ws), { matchId: id, since: 12, userId: null, ip: ip() });
    await sleep(50);
    expect(ws.sent).toEqual([]);
    const [b13] = await more(s);
    hub.ingest(id, env(b13!));
    hub.ingest(id, env(b12!));
    expect(ws.seqs()).toEqual([13]);
  });

  it('answers "too far behind" with a resync instead of replaying thousands of balls', async () => {
    const { s, id } = await seed(30);
    const hub = newHub({ maxReplay: 5 });
    const ws = socket();
    await hub.attach(asWs(ws), { matchId: id, since: 0, userId: null, ip: ip() });
    await waitFor(() => ws.ofType('resync').length === 1);
    expect(ws.frames()).toEqual([{ type: 'resync', matchId: id, reason: 'too_far_behind', lastSeq: 30 }]);
    hub.ingest(id, env((await more(s))[0]!));
    expect(ws.seqs()).toEqual([31]);
    // exactly maxReplay balls behind is still replayed
    const ws2 = socket();
    await hub.attach(asWs(ws2), { matchId: id, since: 26, userId: null, ip: ip(2) });
    await waitFor(() => ws2.seqs().length === 5);
    expect(ws2.seqs()).toEqual(range(27, 31));
    expect(ws2.ofType('resync')).toEqual([]);
  });

  it('does not silently skip balls that retention already pruned: the client must resync', async () => {
    const { id } = await seed(30);
    await db.query('delete from balls where match_id = $1 and seq <= 19', [id]);
    const hub = newHub();
    const behind = socket();
    await hub.attach(asWs(behind), { matchId: id, since: 5, userId: null, ip: ip() });
    await waitFor(() => behind.ofType('resync').length === 1);
    expect(behind.frames()).toEqual([{ type: 'resync', matchId: id, reason: 'history_pruned', lastSeq: 30 }]);
    // since=19 is exactly the pruned boundary and loses nothing; since=0 means "everything you still have"
    const edge = socket();
    await hub.attach(asWs(edge), { matchId: id, since: 19, userId: null, ip: ip(2) });
    const fresh = socket();
    await hub.attach(asWs(fresh), { matchId: id, since: 0, userId: null, ip: ip(3) });
    await waitFor(() => edge.seqs().length === 11 && fresh.seqs().length === 11);
    expect(edge.seqs()).toEqual(range(20, 30));
    expect(fresh.seqs()).toEqual(range(20, 30));
    expect(edge.ofType('resync')).toEqual([]);
    expect(fresh.ofType('resync')).toEqual([]);
  });

  it('closes a client when the gap cannot be repaired (a ball the database never had)', async () => {
    const { id, balls } = await seed(10);
    const hub = newHub();
    await hub.warm(id);
    const ws = socket();
    await hub.attach(asWs(ws), { matchId: id, since: undefined, userId: null, ip: ip() });
    hub.ingest(id, env({ ...balls[9]!, seq: 40 })); // a bogus future ball: 11..39 do not exist
    await waitFor(() => ws.closes.length > 0, 6000, 'close after failed repair');
    expect(ws.closes[0]).toEqual({ code: 1011, reason: 'resync required' });
    expect(ws.seqs()).toEqual([]);
  });
});

describe('Hub: backpressure and slow consumers', () => {
  it('closes a live client whose buffer is over the limit, without sending it anything more', async () => {
    const { s, id } = await seed(5);
    const hub = newHub({ maxBufferedBytes: 1000 });
    await hub.warm(id);
    const slow = socket();
    const fine = socket();
    await hub.attach(asWs(slow), { matchId: id, since: undefined, userId: null, ip: ip(1) });
    await hub.attach(asWs(fine), { matchId: id, since: undefined, userId: null, ip: ip(2) });
    slow.bufferedAmount = 5000;
    const [b6, b7] = await more(s, 2);
    hub.ingest(id, env(b6!));
    expect(slow.closes).toEqual([{ code: 1013, reason: 'slow consumer' }]);
    expect(slow.sent).toEqual([]);
    hub.ingest(id, env(b7!));
    expect(slow.closes).toHaveLength(1);
    expect(fine.seqs()).toEqual([6, 7]);
    await sleep(5); // the close event fires
    expect(hub.viewers(id)).toBe(1);
    expect(hub.connectionsFrom(ip(1))).toBe(0);
    expect(hub.connectionsFrom(ip(2))).toBe(1);
  });

  it('paces a long replay to the reader instead of killing a client that is merely busy', async () => {
    const { id } = await seed(60);
    const hub = newHub({ maxBufferedBytes: 6000, pingIntervalMs: 5000 });
    const ws = socket();
    ws.trackBuffer = true;
    ws.drain(5, 2500);
    await hub.attach(asWs(ws), { matchId: id, since: 0, userId: null, ip: ip() });
    await waitFor(() => ws.seqs().length === 60, 8000, 'the whole replay');
    expect(ws.seqs()).toEqual(range(1, 60));
    expect(ws.closes).toEqual([]);
  });

  it('gives up on a reader that never drains: closed with 1013 once the replay budget is spent', async () => {
    const { id } = await seed(60);
    const hub = newHub({ maxBufferedBytes: 6000, pingIntervalMs: 300 });
    const ws = socket();
    ws.trackBuffer = true; // never drains
    await hub.attach(asWs(ws), { matchId: id, since: 0, userId: null, ip: ip() });
    await waitFor(() => ws.closes.length > 0, 3000, 'slow consumer close');
    expect(ws.closes[0]!.code).toBe(1013);
    expect(ws.seqs().length).toBeLessThan(60);
    const sent = ws.sent.length;
    await sleep(100);
    expect(ws.sent.length).toBe(sent);
  });

  it('a socket that throws on send does not stop the ball from reaching everyone else', async () => {
    const { s, id } = await seed(5);
    const hub = newHub();
    await hub.warm(id);
    const bad = socket();
    bad.sendThrows = true;
    const good = socket();
    await hub.attach(asWs(bad), { matchId: id, since: undefined, userId: null, ip: ip(1) });
    await hub.attach(asWs(good), { matchId: id, since: undefined, userId: null, ip: ip(2) });
    const [b6, b7] = await more(s, 2);
    expect(() => hub.ingest(id, env(b6!))).not.toThrow();
    expect(good.seqs()).toEqual([6]);
    expect(bad.terminated).toBe(true);
    hub.ingest(id, env(b7!));
    expect(good.seqs()).toEqual([6, 7]);
    expect(hub.viewers(id)).toBe(1);
  });
});

describe('Hub: other events, users and bookkeeping', () => {
  const chat = (matchId: string, text: string): ServerEvent => ({ type: 'chat', matchId, message: { id: 1, matchId, userId: 'u', name: 'n', text, ts: 1 } });
  const result = (matchId: string): ServerEvent => ({
    type: 'prediction_result',
    matchId,
    rank: 1,
    prediction: { id: 1, matchId, game: 1, innings: 1, over: 0, bucket: '0-5', status: 'scored', points: 10, actualRuns: 3, actualBucket: '0-5', createdAt: new Date(0).toISOString() },
  });

  it('delivers per-user events only to that user, broadcasts the rest, and keeps matches apart', async () => {
    const a = await seed(3);
    const b = await seed(3);
    const hub = newHub();
    const u1a = socket();
    const u1b = socket();
    const u2 = socket();
    const anon = socket();
    const other = socket();
    await hub.attach(asWs(u1a), { matchId: a.id, since: undefined, userId: 'u1', ip: ip(1) });
    await hub.attach(asWs(u1b), { matchId: a.id, since: undefined, userId: 'u1', ip: ip(2) });
    await hub.attach(asWs(u2), { matchId: a.id, since: undefined, userId: 'u2', ip: ip(3) });
    await hub.attach(asWs(anon), { matchId: a.id, since: undefined, userId: null, ip: ip(4) });
    await hub.attach(asWs(other), { matchId: b.id, since: undefined, userId: 'u1', ip: ip(5) });
    hub.ingest(a.id, env(result(a.id), 'u1'));
    expect(u1a.ofType('prediction_result')).toHaveLength(1);
    expect(u1b.ofType('prediction_result')).toHaveLength(1);
    for (const w of [u2, anon, other]) expect(w.sent).toEqual([]);
    hub.ingest(a.id, env(chat(a.id, 'hello')));
    for (const w of [u1a, u1b, u2, anon]) expect(w.ofType('chat')).toHaveLength(1);
    expect(other.sent).toEqual([]);
    expect(() => hub.ingest(a.id, env(result(a.id), 'nobody-online'))).not.toThrow();
    // the per-user index is cleaned up
    u1a.terminate();
    u1b.terminate();
    expect(hub.runtime(a.id).byUser.has('u1')).toBe(false);
    expect(hub.runtime(a.id).byUser.has('u2')).toBe(true);
  });

  it('applies commentary upgrades to the ring so later replays carry them, and broadcasts the frame', async () => {
    const { id } = await seed(8);
    const hub = newHub();
    const live = socket();
    await hub.attach(asWs(live), { matchId: id, since: undefined, userId: null, ip: ip(1) });
    const before = hub.runtime(id).version;
    hub.ingest(id, env({ type: 'commentary', matchId: id, seq: 5, text: 'Upgraded line', source: 'llm' }));
    expect(live.ofType('commentary')).toEqual([{ type: 'commentary', matchId: id, seq: 5, text: 'Upgraded line', source: 'llm' }]);
    expect(hub.runtime(id).version).toBeGreaterThan(before);
    const late = socket();
    await hub.attach(asWs(late), { matchId: id, since: 4, userId: null, ip: ip(2) });
    await waitFor(() => late.seqs().length === 4);
    expect(late.frames()[0]).toMatchObject({ seq: 5, commentary: 'Upgraded line', commentarySource: 'llm' });
  });

  it('counts connections per IP and match, and detaches exactly once however often close fires', async () => {
    const { id } = await seed(3);
    const hub = newHub();
    const [a, b, c, d] = [socket(), socket(), socket(), socket()];
    await hub.attach(asWs(a), { matchId: id, since: undefined, userId: 'u', ip: '1.1.1.1' });
    await hub.attach(asWs(b), { matchId: id, since: undefined, userId: 'u', ip: '1.1.1.1' });
    await hub.attach(asWs(c), { matchId: id, since: undefined, userId: null, ip: '1.1.1.1' });
    await hub.attach(asWs(d), { matchId: id, since: undefined, userId: null, ip: '2.2.2.2' });
    expect(hub.connectionsFrom('1.1.1.1')).toBe(3);
    expect(hub.connectionsFrom('2.2.2.2')).toBe(1);
    expect(hub.connectionsFrom('3.3.3.3')).toBe(0);
    expect(hub.stats()).toEqual({ connections: 4, matches: { [id]: { clients: 4, lastSeq: 3, ring: 3 } } });
    a.emit('close');
    a.emit('close');
    a.emit('error', new Error('late socket error'));
    expect(hub.connectionsFrom('1.1.1.1')).toBe(2);
    expect(hub.viewers(id)).toBe(3);
    b.terminate();
    c.terminate();
    expect(hub.connectionsFrom('1.1.1.1')).toBe(0);
    expect(hub.stats().connections).toBe(1);
    expect(hub.viewers('unknown-match')).toBe(0);
    expect(hub.lastSeq('unknown-match')).toBe(0);
  });

  it('does not leak a connection whose socket closed while the match was still warming up', async () => {
    const { id } = await seed(5);
    const sdb = slowDb(db);
    sdb.delay = 60;
    const hub = newHub({}, sdb);
    const ws = socket();
    const pending = hub.attach(asWs(ws), { matchId: id, since: undefined, userId: 'u', ip: '9.9.9.9' });
    ws.readyState = 3;
    ws.emit('close'); // nobody is listening yet: the event is gone
    await pending;
    expect(hub.viewers(id)).toBe(0);
    expect(hub.connectionsFrom('9.9.9.9')).toBe(0);
    expect(hub.runtime(id).byUser.size).toBe(0);
  });

  it('survives a database failure while warming: the client is closed, nothing throws', async () => {
    const { id } = await seed(2);
    const sdb = slowDb(db);
    sdb.query = async () => {
      throw new Error('db down');
    };
    const hub = newHub({}, sdb);
    const ws = socket();
    await expect(hub.attach(asWs(ws), { matchId: id, since: undefined, userId: null, ip: ip() })).resolves.toBeUndefined();
    expect(ws.closes[0]?.code).toBe(1011);
    expect(hub.viewers(id)).toBe(0);
  });

  it('closes a client that floods the server with messages, but tolerates normal pinging over time', async () => {
    const { id } = await seed(2);
    const hub = newHub();
    const flooder = socket();
    const polite = socket();
    await hub.attach(asWs(flooder), { matchId: id, since: undefined, userId: null, ip: ip(1) });
    await hub.attach(asWs(polite), { matchId: id, since: undefined, userId: null, ip: ip(2) });
    const now = vi.spyOn(Date, 'now');
    try {
      now.mockReturnValue(5_000_000);
      for (let i = 0; i < 50; i++) flooder.emit('message', Buffer.from('ping'));
      expect(flooder.closes).toEqual([]);
      flooder.emit('message', Buffer.from('ping'));
      flooder.emit('message', Buffer.from('ping'));
      expect(flooder.closes).toEqual([{ code: 1008, reason: 'too many messages' }]);
      expect(flooder.ofType('pong')).toHaveLength(50);
      for (let i = 0; i < 50; i++) polite.emit('message', Buffer.from('ping'));
      now.mockReturnValue(5_001_001); // the next second: the budget is fresh
      for (let i = 0; i < 50; i++) polite.emit('message', Buffer.from('ping'));
      expect(polite.closes).toEqual([]);
      expect(polite.ofType('pong')).toHaveLength(100);
    } finally {
      now.mockRestore();
    }
  });

  it('forgets the runtime of a match nobody watches and that has no balls, but keeps one with history', async () => {
    const empty = await seedMatch(db, uniqueMatchId('h'));
    const { id } = await seed(3);
    const hub = newHub();
    const [a, b, c] = [socket(), socket(), socket()];
    await hub.attach(asWs(a), { matchId: empty.matchId, since: undefined, userId: null, ip: ip(1) });
    await hub.attach(asWs(b), { matchId: 'no-such-match', since: undefined, userId: null, ip: ip(2) });
    await hub.attach(asWs(c), { matchId: id, since: undefined, userId: null, ip: ip(3) });
    expect(Object.keys(hub.stats().matches).sort()).toEqual([empty.matchId, id, 'no-such-match'].sort());
    a.terminate();
    b.terminate();
    c.terminate();
    expect(Object.keys(hub.stats().matches)).toEqual([id]);
    expect(hub.stats().matches[id]).toEqual({ clients: 0, lastSeq: 3, ring: 3 });
  });

  it('answers the text "ping" with a pong frame and ignores other messages', async () => {
    const { id } = await seed(2);
    const hub = newHub();
    const ws = socket();
    await hub.attach(asWs(ws), { matchId: id, since: undefined, userId: null, ip: ip() });
    ws.emit('message', Buffer.from('ping'));
    ws.emit('message', Buffer.from('hello'));
    ws.emit('message', Buffer.from('x'.repeat(100_000)));
    expect(ws.frames()).toHaveLength(1);
    expect(ws.frames()[0]).toMatchObject({ type: 'pong', t: expect.any(Number) });
  });
});

describe('Hub: heartbeat, watchdog and shutdown', () => {
  it('terminates clients that stop answering pings and keeps the ones that answer', async () => {
    const { id } = await seed(3);
    const hub = newHub({ pingIntervalMs: 40 });
    const alive = socket();
    const dead = socket();
    dead.autoPong = false;
    const broken = socket();
    broken.ping = () => {
      throw new Error('not open');
    };
    for (const [i, w] of [alive, dead, broken].entries()) await hub.attach(asWs(w), { matchId: id, since: undefined, userId: null, ip: ip(i + 1) });
    hub.start();
    await waitFor(() => dead.terminated && broken.terminated, 2000, 'heartbeat to reap');
    expect(alive.terminated).toBe(false);
    expect(alive.pings).toBeGreaterThanOrEqual(2);
    expect(hub.viewers(id)).toBe(1);
    expect(hub.connectionsFrom(ip(2))).toBe(0);
    await hub.stop();
    expect(alive.closes[0]).toEqual({ code: 1001, reason: 'server shutting down' });
  });

  it('forgives one late pong', async () => {
    const { id } = await seed(1);
    const hub = newHub();
    const slow = socket();
    slow.autoPong = false;
    await hub.attach(asWs(slow), { matchId: id, since: undefined, userId: null, ip: ip() });
    const beat = () => {
      for (let i = 0; i < 20; i++) (hub as unknown as { heartbeat(): void }).heartbeat();
    };
    beat(); // pinged, no answer yet
    beat(); // still late: pinged again
    expect(slow.terminated).toBe(false);
    slow.emit('pong');
    beat();
    beat();
    expect(slow.terminated).toBe(false);
    beat();
    expect(slow.terminated).toBe(true);
  });

  it('polls the database when a match went silent, so a lost last ball still reaches the fans', async () => {
    const { s, id } = await seed(10);
    const hub = newHub();
    const rt = await hub.warm(id);
    const ws = socket();
    await hub.attach(asWs(ws), { matchId: id, since: undefined, userId: null, ip: ip() });
    await more(s, 2); // published, but the bus lost it
    const watchdog = () => (hub as unknown as { watchdog(): Promise<void> }).watchdog();
    await watchdog(); // the match was not silent yet
    expect(ws.seqs()).toEqual([]);
    rt.lastBallAt = Date.now() - 5000;
    await watchdog();
    expect(ws.seqs()).toEqual([11, 12]);
    expect(hub.lastSeq(id)).toBe(12);
  });

  it('chat traffic does not hide a silent publisher from the watchdog', async () => {
    const { s, id } = await seed(10);
    const hub = newHub();
    const rt = await hub.warm(id);
    const ws = socket();
    await hub.attach(asWs(ws), { matchId: id, since: undefined, userId: null, ip: ip() });
    await more(s);
    rt.lastBallAt = Date.now() - 5000;
    hub.ingest(id, env({ type: 'chat', matchId: id, message: { id: 1, matchId: id, userId: 'u', name: 'n', text: 'hi', ts: 1 } }));
    await (hub as unknown as { watchdog(): Promise<void> }).watchdog();
    expect(ws.seqs()).toEqual([11]);
  });

  it('does not poll matches nobody watches', async () => {
    const { s, id } = await seed(10);
    const hub = newHub();
    const rt = await hub.warm(id);
    await more(s);
    rt.lastBallAt = Date.now() - 5000;
    await (hub as unknown as { watchdog(): Promise<void> }).watchdog();
    expect(hub.lastSeq(id)).toBe(10);
  });
});

describe('LocalBus', () => {
  it('delivers on a microtask to every handler in order, and one failing handler harms nobody', async () => {
    const errors: unknown[] = [];
    const bus = new LocalBus({ error: (...a: unknown[]) => errors.push(a) } as never);
    const seen: string[] = [];
    bus.onMessage(() => {
      throw new Error('handler exploded');
    });
    bus.onMessage((id, env) => seen.push(`${id}:${env.f.type}`));
    const ev = env({ type: 'status', matchId: 'm', status: 'live', game: 1, result: null, ts: 1 });
    const pending = bus.publish('m', ev);
    expect(seen).toEqual([]); // not synchronous: the publisher is never re-entered by a handler
    await pending;
    await sleep(0);
    await bus.publish('m', ev);
    await sleep(0);
    expect(seen).toEqual(['m:status', 'm:status']);
    expect(errors).toHaveLength(2);
    expect(bus.healthy()).toBe(true);
  });
});

// Opt-in: TEST_REDIS_URL=redis://127.0.0.1:6392 npx vitest run test/unit/hub.test.ts
describe.skipIf(!process.env.TEST_REDIS_URL)('RedisBus with two instances (live Redis)', () => {
  it('fans balls and per-user events out to every instance, in order', async () => {
    const url = process.env.TEST_REDIS_URL!;
    const [a, b] = [new RedisBus(url, silentLog), new RedisBus(url, silentLog)];
    await a.start();
    await b.start();
    try {
      expect([a.healthy(), b.healthy()]).toEqual([true, true]);
      const { s, id } = await seed(5);
      const hubA = newHub();
      const hubB = newHub();
      a.onMessage((m, e) => hubA.ingest(m, e));
      b.onMessage((m, e) => hubB.ingest(m, e));
      const onA = socket();
      const onB = socket();
      const forUser = socket();
      await hubA.attach(asWs(onA), { matchId: id, since: undefined, userId: null, ip: ip(1) });
      await hubB.attach(asWs(onB), { matchId: id, since: undefined, userId: null, ip: ip(2) });
      await hubB.attach(asWs(forUser), { matchId: id, since: undefined, userId: 'u1', ip: ip(3) });
      for (const ball of await more(s, 3)) await a.publish(id, env(ball)); // published by instance A only
      await waitFor(() => onA.seqs().length === 3 && onB.seqs().length === 3 && forUser.seqs().length === 3, 3000, 'balls on both instances');
      expect(onA.seqs()).toEqual([6, 7, 8]);
      expect(onB.seqs()).toEqual([6, 7, 8]);
      const pr: ServerEvent = {
        type: 'prediction_result',
        matchId: id,
        rank: 2,
        prediction: { id: 1, matchId: id, game: 1, innings: 1, over: 0, bucket: '0-5', status: 'scored', points: 3, actualRuns: 8, actualBucket: '6-10', createdAt: new Date(0).toISOString() },
      };
      await b.publish(id, env(pr, 'u1'));
      await waitFor(() => forUser.ofType('prediction_result').length === 1, 3000, 'the targeted event');
      await sleep(50);
      expect(onA.ofType('prediction_result')).toEqual([]);
      expect(onB.ofType('prediction_result')).toEqual([]);
    } finally {
      await Promise.all([a.close(), b.close()]);
    }
  });
});

describe('Hub: randomised delivery (drops, reordering, reconnects, slow reads)', () => {
  const SEEDS = [20261226, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11];
  it.each(SEEDS)('every client sees one strictly ordered, gap-free, duplicate-free stream (seed %i)', async (seed0) => {
    const rng = new Rng(seed0);
    const total = 70;
    const { s, id } = await seed(5);
    const sdb = slowDb(db);
    const hub = newHub({ ringSize: 6, maxReplay: 500, maxBufferedBytes: 12_000, pingIntervalMs: 4000 }, sdb);
    await hub.warm(id);

    type Probe = { ws: FakeWs; since: number };
    const probes: Probe[] = [];
    const attach = async (since: number | undefined) => {
      const ws = socket();
      if (rng.chance(0.3)) {
        // a reader that is slower than the replay: the hub has to pace it
        ws.trackBuffer = true;
        ws.drain(4, 3000);
      }
      sdb.delay = rng.int(25);
      await hub.attach(asWs(ws), { matchId: id, since, userId: null, ip: ip(1 + (probes.length % 200)) });
      probes.push({ ws, since: since ?? hub.lastSeq(id) });
    };
    await attach(undefined);
    await attach(0);
    await attach(3);

    let held: Ball | undefined;
    for (let seq = 6; seq <= total; seq++) {
      const ball = (await s.matches.deliver(id))!.ball;
      const roll = rng.next();
      if (roll < 0.1) {
        // lost on the bus
      } else if (roll < 0.25) {
        held = ball; // delivered late, after the next one
      } else {
        sdb.delay = rng.int(20);
        hub.ingest(id, env(ball));
        if (held) {
          hub.ingest(id, env(held));
          held = undefined;
        }
      }
      if (rng.chance(0.3)) await attach(rng.chance(0.2) ? undefined : Math.max(0, seq - rng.int(40)));
      if (rng.chance(0.5)) await sleep(rng.int(8));
    }
    if (held) hub.ingest(id, env(held));
    sdb.delay = 0;

    // whatever the bus lost at the very end is found by the watchdog
    const rt = hub.runtime(id);
    rt.lastBallAt = Date.now() - 5000;
    await (hub as unknown as { watchdog(): Promise<void> }).watchdog();
    const describeProbes = () =>
      probes
        .filter((p) => !(p.ws.seqs().at(-1) === total || p.since >= total))
        .map((p) => ({ since: p.since, got: p.ws.seqs().length, last: p.ws.seqs().at(-1), closes: p.ws.closes, resync: p.ws.ofType('resync').length, buffered: p.ws.bufferedAmount }));
    try {
      await waitFor(() => probes.every((p) => p.ws.seqs().at(-1) === total || p.since >= total), 10_000, 'all clients to converge');
    } catch (err) {
      throw new Error(`${(err as Error).message}: ${JSON.stringify(describeProbes())}`);
    }
    await sleep(100);
    for (const { ws, since } of probes) {
      const seqs = ws.seqs();
      expect(ws.ofType('resync')).toEqual([]);
      expect(ws.closes).toEqual([]);
      if (since < total) expect(seqs).toEqual(range(since + 1, total));
      else expect(seqs).toEqual([]);
    }
    expect(probes.length).toBeGreaterThan(10);
  });
});

describe('Hub: viewer count frames', () => {
  const viewersOf = (w: FakeWs) => w.ofType('viewers').map((f) => f.viewers as number);

  async function live(hub: Hub, id: string, n: number, since?: number): Promise<FakeWs[]> {
    const out: FakeWs[] = [];
    for (let i = 0; i < n; i++) {
      const w = socket();
      await hub.attach(asWs(w), { matchId: id, since, userId: null, ip: ip(i + 1) });
      out.push(w);
    }
    return out;
  }

  it('pushes the count to every live client, only when it changed and at most once per gap', async () => {
    const { id } = await seed(3);
    const hub = newHub();
    await hub.warm(id);
    const [a, b] = await live(hub, id, 2);
    hub.pushViewers(10_000);
    expect(a!.ofType('viewers')).toEqual([{ type: 'viewers', matchId: id, viewers: 2 }]);
    expect(viewersOf(b!)).toEqual([2]);
    hub.pushViewers(11_000); // unchanged
    expect(viewersOf(a!)).toEqual([2]);
    const [c] = await live(hub, id, 1);
    hub.pushViewers(11_001); // changed, but too soon after the last one
    expect(viewersOf(a!)).toEqual([2]);
    hub.pushViewers(15_000);
    expect(viewersOf(a!)).toEqual([2, 3]);
    expect(viewersOf(c!)).toEqual([3]);
    expect(hub.viewers(id)).toBe(3);
  });

  it('is sent by the timer without anyone calling it', async () => {
    const { id } = await seed(1);
    const hub = newHub();
    hub.start();
    await hub.warm(id);
    const [a] = await live(hub, id, 1);
    await waitFor(() => viewersOf(a!).length === 1, 3000, 'a viewers frame');
    expect(viewersOf(a!)).toEqual([1]);
  });

  it('never sits in front of balls: not to slow sockets, not to replaying clients, and the ball order is untouched', async () => {
    const { s, id } = await seed(5);
    const hub = newHub({ maxBufferedBytes: 4000 });
    await hub.warm(id);
    const [fast, slow] = await live(hub, id, 2);
    const [replaying] = await live(hub, id, 1, 0);
    replaying!.bufferedAmount = 0;
    slow!.bufferedAmount = 2500; // over a quarter of the limit, still under the limit that drops a client
    const [b6, b7, b8] = await more(s, 3);
    hub.ingest(id, env(b6!));
    hub.pushViewers(10_000);
    hub.ingest(id, env(b7!));
    hub.pushViewers(20_000);
    hub.ingest(id, env(b8!));
    expect(viewersOf(slow!)).toEqual([]);
    expect(slow!.closes).toEqual([]);
    expect(slow!.seqs()).toEqual([6, 7, 8]);
    expect(fast!.seqs()).toEqual([6, 7, 8]);
    expect(viewersOf(fast!)).toEqual([3]);
    // a viewers frame is not a ball: it did not move the sequence and is not queued for later
    expect(hub.lastSeq(id)).toBe(8);
    slow!.bufferedAmount = 0;
    hub.pushViewers(40_000);
    expect(viewersOf(slow!)).toEqual([]);
  });

  it('does not push to a client that is still replaying, and its balls stay in order', async () => {
    const { s, id } = await seed(40);
    const hub = newHub({ maxBufferedBytes: 4000 });
    await hub.warm(id);
    const w = socket();
    w.trackBuffer = true;
    w.drain(5, 900);
    await hub.attach(asWs(w), { matchId: id, since: 0, userId: null, ip: ip() });
    hub.pushViewers(10_000); // the client is replaying: it is skipped
    expect(viewersOf(w)).toEqual([]);
    await waitFor(() => w.seqs().length === 40, 8000, 'the replay');
    const [b41] = await more(s);
    hub.ingest(id, env(b41!));
    expect(w.seqs()).toEqual(range(1, 41));
  });
});
