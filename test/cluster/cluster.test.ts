// Two instances behind one PostgreSQL and one Redis, both ticking the demo match (leaderless slot claims).
// Runs only when TEST_DATABASE_URL and TEST_REDIS_URL are set (the CI "integration" job sets both).
// Redis is reached through a TCP relay owned by the test, so "Redis goes away" needs no control over the Redis process.
import net from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { fetchBalls, pollUntil, scoreboardViolations, sleep, stripCommentary as strip, type Fan } from '../helpers/contract';
import { createIsolatedDatabase, startTestServer, type IsolatedDatabase, type TestServer } from '../helpers/server';
import { WsClient, seqFault } from '../helpers/ws';
import type { Ball } from '../../src/shared/types';

const DATABASE_URL = process.env.TEST_DATABASE_URL;
const REDIS_URL = process.env.TEST_REDIS_URL;
const enabled = Boolean(DATABASE_URL && REDIS_URL);

const INTERVAL_MS = 200;

/** A TCP relay in front of Redis, so a test can make Redis unreachable (and bring it back) without owning the Redis process. */
class RedisRelay {
  private server: net.Server | undefined;
  private readonly sockets = new Set<net.Socket>();
  port = 0;

  constructor(private readonly target: { host: string; port: number }) {}

  async start(): Promise<void> {
    const server = net.createServer((client) => {
      const upstream = net.connect(this.target.port, this.target.host);
      for (const s of [client, upstream]) {
        this.sockets.add(s);
        s.on('error', () => undefined);
        s.on('close', () => {
          this.sockets.delete(s);
          client.destroy();
          upstream.destroy();
        });
      }
      client.pipe(upstream);
      upstream.pipe(client);
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(this.port, '127.0.0.1', resolve);
    });
    this.port = (server.address() as net.AddressInfo).port;
    this.server = server;
  }

  /** Redis becomes unreachable: every connection is cut and new ones are refused. */
  async sever(): Promise<void> {
    const server = this.server;
    this.server = undefined;
    for (const s of this.sockets) s.destroy();
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  stop(): Promise<void> {
    return this.sever();
  }

  urlFor(base: string): string {
    const u = new URL(base);
    u.hostname = '127.0.0.1';
    u.port = String(this.port);
    return u.toString();
  }
}

describe.skipIf(!enabled)('two instances sharing PostgreSQL and Redis', () => {
  let db: IsolatedDatabase;
  let relay: RedisRelay;
  let a: TestServer;
  let b: TestServer;
  let aStopped = false;

  beforeAll(async () => {
    db = await createIsolatedDatabase(DATABASE_URL!);
    const redis = new URL(REDIS_URL!);
    relay = new RedisRelay({ host: redis.hostname, port: Number(redis.port || 6379) });
    await relay.start();
    // Started together on purpose: migrations, the demo match and the admin account are created by whoever gets there first.
    // No JWT_SECRET: both instances must converge on the one secret stored in the database.
    [a, b] = await Promise.all(
      (['A', 'B'] as const).map((instanceId) =>
        startTestServer({ instanceId, databaseUrl: db.url, redisUrl: relay.urlFor(REDIS_URL!), simIntervalMs: INTERVAL_MS, env: { JWT_SECRET: undefined, DB_POOL_MAX: '6' } }),
      ),
    );
  }, 60_000);

  afterAll(async () => {
    if (!aStopped) await a?.stop();
    await b?.stop();
    await relay?.stop();
    await db?.drop();
  }, 60_000);

  const lastSeq = async (srv: TestServer) => (await fetchBalls(srv, 0, 'demo', 1)).lastSeq;
  const stopA = async () => {
    aStopped = true;
    await a.stop();
  };

  it('run as one cluster: Redis bus, Redis limiter, a real PostgreSQL, one shared token secret', async () => {
    for (const srv of [a, b]) {
      const ready = (await srv.getJson('/api/ready')).json;
      expect(ready).toMatchObject({ status: 'ok', bus: { kind: 'redis', healthy: true }, limiter: 'redis', db: { kind: 'pg', ok: true }, sim: { enabled: true, intervalMs: INTERVAL_MS } });
    }
    expect((await a.getJson('/api/ready')).json.instance).toBe('A');
    expect((await b.getJson('/api/ready')).json.instance).toBe('B');
    // A token made by one instance is good on the other, and so is the admin account both tried to create.
    const fan = await a.signup();
    expect((await b.getJson('/api/auth/me', fan.token)).json.user.id).toBe(fan.user.id);
    expect((await a.login(a.adminEmail, a.adminPassword)).json.user.role).toBe('admin');
    expect((await b.login(a.adminEmail, a.adminPassword)).json.user.role).toBe('admin');
    const { rows } = await a.ctx.db.query<{ n: number }>("select count(*)::int as n from users where lower(email) = lower($1)", [a.adminEmail]);
    expect(rows[0]!.n).toBe(1);
  });

  it('delivers exactly one ball per slot: contiguous seq, no duplicates, no double ticks, a cadence near the interval', async () => {
    const start = await lastSeq(a);
    await pollUntil(async () => (await lastSeq(a)) >= start + 40, { timeoutMs: 30_000, intervalMs: 100, what: '40 more balls' });
    const balls = (await fetchBalls(b, start - 1)).balls.slice(0, 41);
    expect(seqFault(balls.map((x) => x.seq))).toBeNull();
    const gaps = balls.slice(1).map((x, i) => x.ts - balls[i]!.ts);
    expect(Math.min(...gaps), 'two balls in one slot would show as a gap far below the interval').toBeGreaterThan(INTERVAL_MS / 4);
    const sorted = [...gaps].sort((p, q) => p - q);
    expect(sorted[Math.floor(sorted.length / 2)]).toBeGreaterThan(INTERVAL_MS * 0.8);
    expect(sorted[Math.floor(sorted.length / 2)]).toBeLessThan(INTERVAL_MS * 1.25);
    // Both instances report the same history.
    const fromA = (await fetchBalls(a, start - 1)).balls.slice(0, 41);
    expect(fromA.map(strip)).toEqual(balls.map(strip));
    // The game state travels through the database, so a hand-over between instances cannot corrupt the scoreboard.
    expect(scoreboardViolations((await fetchBalls(b, 0)).balls, { oversPerInnings: 20 })).toEqual([]);
  }, 40_000);

  it('gives clients of both instances every ball in order, including balls the other instance wrote', async () => {
    const onA = await WsClient.connectMany(a.wsBase, 10);
    const onB = await WsClient.connectMany(b.wsBase, 10);
    const all = [...onA, ...onB];
    try {
      await Promise.all(all.map((c) => c.waitForBalls(40, 30_000)));
      for (const c of all) expect(seqFault(c.seqs)).toBeNull();
      const start = Math.max(...all.map((c) => c.seqs[0]!));
      const wanted = Array.from({ length: 35 }, (_, i) => start + i);
      for (const c of all) expect(wanted.filter((s) => !c.seqs.includes(s))).toEqual([]);
      const delays = all.flatMap((c) => c.ballFrames.filter((f) => f.data.seq >= start).map((f) => f.wall - f.data.ts));
      expect(Math.max(...delays), 'ball to client, either instance (ms)').toBeLessThan(1000);
      const reference = new Map(onA[0]!.balls.map((x) => [x.seq, strip(x)]));
      for (const c of onB) for (const x of c.balls) if (reference.has(x.seq)) expect(strip(x)).toEqual(reference.get(x.seq));
    } finally {
      all.forEach((c) => c.terminate());
    }
  }, 60_000);

  it('shows a ball an admin delivers through one instance to clients of the other at once', async () => {
    const watcher = await WsClient.connect(b.wsBase);
    try {
      await watcher.waitForBalls(1, 5000);
      const sent = Date.now();
      const res = await a.postJson('/api/matches/demo/simulate', { balls: 1, event: 'dot' }, await a.adminToken());
      expect(res.status).toBe(200);
      const ball: Ball = res.json.balls[0];
      const frame = await watcher.waitForFrame<Ball>('ball', (d) => d.seq === ball.seq, 2000);
      expect(frame.wall - sent).toBeLessThan(1000);
      expect(strip(frame.data)).toEqual(strip(ball));
    } finally {
      watcher.terminate();
    }
  });

  it('never repeats a seq when both instances write one match at the same time', async () => {
    const id = `cluster-${Date.now().toString(36)}`;
    const [tokenA, tokenB] = await Promise.all([a.adminToken(), b.adminToken()]);
    const calls = Array.from({ length: 12 }, (_, i) => (i % 2 === 0 ? a : b).postJson(`/api/matches/${id}/simulate`, { event: 'single' }, i % 2 === 0 ? tokenA : tokenB));
    const results = await Promise.all(calls);
    expect(results.map((r) => r.status)).toEqual(Array(12).fill(200));
    const seqs = results.map((r) => (r.json.balls[0] as Ball).seq).sort((x, y) => x - y);
    expect(seqs).toEqual(Array.from({ length: 12 }, (_, i) => i + 1));
    const page = (await fetchBalls(b, 0, id)).balls;
    expect(page.map((x) => x.score.runs)).toEqual(Array.from({ length: 12 }, (_, i) => i + 1));
  });

  it('broadcasts a chat message posted through one instance to a client of the other', async () => {
    const [alice, bob] = await Promise.all([a.signup(), b.signup()]);
    const onB = await WsClient.connect(b.wsBase, { token: bob.token });
    const onA = await WsClient.connect(a.wsBase);
    try {
      const sent = Date.now();
      const viaA = await a.postJson('/api/matches/demo/chat', { text: 'Hello from instance A, what a game' }, alice.token);
      expect(viaA.status).toBe(201);
      const seenOnB = await onB.waitForFrame('chat', (d) => d.message.id === viaA.json.message.id, 2000);
      expect(seenOnB.wall - sent).toBeLessThan(1000);
      expect(seenOnB.data.message).toMatchObject({ text: 'Hello from instance A, what a game', name: alice.name, userId: alice.user.id });
      const viaB = await b.postJson('/api/matches/demo/chat', { text: 'And a reply from instance B' }, bob.token);
      expect(viaB.status).toBe(201);
      await onA.waitForFrame('chat', (d) => d.message.id === viaB.json.message.id, 2000);
      // One history for both.
      const history = (await b.getJson('/api/matches/demo/chat?limit=50')).json.messages.map((m: { id: number }) => m.id);
      expect(history).toContain(viaA.json.message.id);
    } finally {
      onA.terminate();
      onB.terminate();
    }
  });

  it('shares the chat limit: 4 messages through A plus 4 through B make 5 accepted, not 8', async () => {
    const who = await a.signup();
    const statuses: number[] = [];
    for (let i = 0; i < 4; i++) statuses.push((await a.postJson('/api/matches/demo/chat', { text: `Via A ${i}` }, who.token)).status);
    for (let i = 0; i < 4; i++) statuses.push((await b.postJson('/api/matches/demo/chat', { text: `Via B ${i}` }, who.token)).status);
    expect(statuses).toEqual([201, 201, 201, 201, 201, 429, 429, 429]);
  });

  it('scores a prediction once: one result per socket on each instance, points added a single time, even after the sweeps ran', async () => {
    const fan: Fan = await a.signup();
    const onA = await WsClient.connect(a.wsBase, { token: fan.token });
    const onB = await WsClient.connect(b.wsBase, { token: fan.token });
    try {
      // The over after the next one cannot start before the next over is done, so the request is in time.
      let slot: { game: number; innings: number; over: number } | undefined;
      let placed;
      for (let attempt = 0; attempt < 10 && !slot; attempt++) {
        const open = (await a.getJson('/api/matches/demo/predictions/open', fan.token)).json;
        const pick = open.upcoming[1];
        if (!pick) {
          await sleep(300);
          continue;
        }
        placed = await b.postJson('/api/matches/demo/predictions', { innings: pick.innings, over: pick.over, bucket: '6-10' }, fan.token);
        if (placed.status === 201) slot = { game: open.game, ...pick };
      }
      expect(slot, 'a window to predict in').toBeTruthy();
      const result = await onA.waitForFrame('prediction_result', () => true, 30_000);
      const sameOnB = await onB.waitForFrame('prediction_result', () => true, 5000);
      expect(result.data.prediction).toMatchObject({ id: placed!.json.prediction.id, status: 'scored' });
      expect(sameOnB.data.prediction.id).toBe(result.data.prediction.id);
      const points = result.data.prediction.points;
      expect([0, 3, 10]).toContain(points);
      // Two sweeps (every five seconds, on both instances) later nothing has been scored twice.
      await sleep(11_000);
      expect(onA.ofType('prediction_result')).toHaveLength(1);
      expect(onB.ofType('prediction_result')).toHaveLength(1);
      const row = (await a.getJson('/api/matches/demo/leaderboard', fan.token)).json.me;
      expect(row).toMatchObject({ userId: fan.user.id, points, scored: 1 });
      const { rows } = await a.ctx.db.query<{ n: number }>("select count(*)::int as n from predictions where user_id = $1 and status = 'scored'", [fan.user.id]);
      expect(rows[0]!.n).toBe(1);
    } finally {
      onA.terminate();
      onB.terminate();
    }
  }, 90_000);

  it('survives Redis going away: balls keep reaching each instance\'s own clients within seconds, nothing is lost or repeated, and the bus heals', async () => {
    const onA = await WsClient.connect(a.wsBase);
    const onB = await WsClient.connect(b.wsBase);
    try {
      await Promise.all([onA.waitForBalls(5, 10_000), onB.waitForBalls(5, 10_000)]);
      await relay.sever();
      const cutAt = onA.seqs.at(-1)!;
      // The instance that has been writing keeps its own clients live; the other repairs from the database (about 3 s of silence, then a poll).
      await Promise.all([onA.waitForSeq(cutAt + 12, 15_000), onB.waitForSeq(cutAt + 12, 15_000)]);
      for (const srv of [a, b]) {
        const ready = (await srv.getJson('/api/ready')).json;
        expect(ready.bus.healthy, `instance ${ready.instance}`).toBe(false);
        expect(ready.status).toBe('degraded');
      }
      // Chat still works on each instance while Redis is down (the limiter falls back to its own memory).
      const fan = await a.signup();
      const during = await a.postJson('/api/matches/demo/chat', { text: 'Chat keeps working without Redis' }, fan.token);
      expect(during.status).toBe(201);
      await onA.waitForFrame('chat', (d) => d.message.id === during.json.message.id, 2000);

      await relay.start();
      await pollUntil(
        async () => {
          const [ra, rb] = await Promise.all([a.getJson('/api/ready'), b.getJson('/api/ready')]);
          return ra.json.bus.healthy && rb.json.bus.healthy;
        },
        { timeoutMs: 15_000, intervalMs: 200, what: 'both instances to reconnect to Redis' },
      );
      const healedAt = Math.max(onA.seqs.at(-1)!, onB.seqs.at(-1)!);
      await Promise.all([onA.waitForSeq(healedAt + 15, 15_000), onB.waitForSeq(healedAt + 15, 15_000)]);
      for (const c of [onA, onB]) expect(seqFault(c.seqs), 'a gap, repeat or reordering across the outage').toBeNull();
      // Back to real time: the last ten balls reach both instances' clients within a second of being written.
      for (const c of [onA, onB]) {
        const tail = c.ballFrames.slice(-10);
        expect(Math.max(...tail.map((f) => f.wall - f.data.ts)), 'delay after recovery (ms)').toBeLessThan(1000);
      }
    } finally {
      onA.terminate();
      onB.terminate();
    }
  }, 90_000);

  it('keeps ticking when the instance that was writing is stopped mid-stream: no gap larger than two slots, clients of the survivor never notice', async () => {
    const survivor = await WsClient.connect(b.wsBase);
    const doomed = await WsClient.connect(a.wsBase);
    try {
      await survivor.waitForBalls(10, 15_000);
      const stoppedAt = Date.now();
      await stopA();
      const before = survivor.seqs.at(-1)!;
      await survivor.waitForSeq(before + 25, 20_000);
      expect(seqFault(survivor.seqs)).toBeNull();
      // Server-side: the balls around the stop are one interval apart, give or take a slot.
      const balls = (await fetchBalls(b, before - 5)).balls.slice(0, 30);
      const gaps = balls.slice(1).map((x, i) => x.ts - balls[i]!.ts);
      expect(Math.max(...gaps), 'longest pause between balls around the stop (ms)').toBeLessThanOrEqual(INTERVAL_MS * 2 + 250);
      // The survivor's clients saw the same: no arrival gap beyond two slots.
      const arrivals = survivor.ballFrames.filter((f) => f.wall > stoppedAt - 400).map((f) => f.wall);
      const pauses = arrivals.slice(1).map((t, i) => t - arrivals[i]!);
      expect(Math.max(...pauses), 'longest silence on the survivor (ms)').toBeLessThan(INTERVAL_MS * 2 + 400);
      // The stopped instance told its own client to go away.
      expect((await doomed.waitClosed(3000)).code).toBe(1001);
      expect((await b.getJson('/api/ready')).json.sim.running).toContain('demo');
    } finally {
      survivor.terminate();
      doomed.terminate();
    }
  }, 60_000);
});
