import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Ball } from '../../src/shared/types';
import type { Db } from '../../src/server/db';
import { MIGRATIONS, migrate } from '../../src/server/db/migrations';
import { LocalBus, type Bus, type BusEnvelope } from '../../src/server/realtime/bus';
import { ballsOfGame, ballsSince, updateCommentary } from '../../src/server/services/balls';
import { MatchService, NotFoundError, fixtureTitle, type DeliveredBall } from '../../src/server/services/matches';
import { newGame, nextDelivery, type SimState } from '../../src/server/sim/engine';
import { playGame } from '../../src/server/sim/simulate';
import { fixtureFor } from '../../src/shared/teams';
import { createTestDb, seedMatch, silentLog, testConfig, uniqueMatchId } from '../helpers/db';

let db: Db;
beforeAll(async () => {
  db = await createTestDb();
});
afterAll(async () => {
  await db.close();
});

/** The delivery as the engine produces it, without the fields the service adds. */
const core = (b: Ball) => {
  const { seq: _seq, ts: _ts, commentary: _c, commentarySource: _cs, ...rest } = b;
  return rest;
};

describe('MatchService.ensureMatch', () => {
  it('creates the match and its first game exactly once, also when called concurrently', async () => {
    const id = uniqueMatchId();
    const svc = new MatchService(testConfig(), db, new LocalBus(), silentLog);
    await Promise.all(Array.from({ length: 6 }, () => svc.ensureMatch(id, { mode: 'manual' })));
    const m = await db.query<{ sim_state: SimState; game_no: number; last_seq: number; status: string }>('select * from matches where id = $1', [id]);
    expect(m.rows).toHaveLength(1);
    expect(m.rows[0]).toMatchObject({ game_no: 0, last_seq: 0, status: 'live' });
    expect(m.rows[0]!.sim_state.game).toBe(1);
    const g = await db.query('select game_no, first_seq, status from games where match_id = $1', [id]);
    expect(g.rows).toEqual([{ game_no: 1, first_seq: 1, status: 'live' }]);
    expect(await svc.exists(id)).toBe(true);
    expect(await svc.exists('nope-nope')).toBe(false);
  });

  it('titles the match after its fixture and honours overs and a custom title', async () => {
    const a = await seedMatch(db, uniqueMatchId());
    const f = fixtureFor(1);
    expect((await a.matches.getRow(a.matchId))!.title).toBe(fixtureTitle(f.home, f.away));
    const b = await seedMatch(db, uniqueMatchId(), { overs: 5 });
    const row = (await b.matches.getRow(b.matchId))!;
    expect(row).toMatchObject({ overs_per_innings: 5, format: '5-over' });
    expect(row.sim_state!.oversPerInnings).toBe(5);
    const svc = new MatchService(testConfig(), db, a.bus, silentLog);
    const id = uniqueMatchId();
    await svc.ensureMatch(id, { mode: 'manual', title: 'Friendly' });
    expect((await svc.getRow(id))!.title).toBe('Friendly');
  });
});

describe('MatchService.deliver', () => {
  it('persists the ball and the simulator state, and reports it', async () => {
    const s = await seedMatch(db, uniqueMatchId());
    const d = (await s.matches.deliver(s.matchId))!;
    expect(d).not.toBeNull();
    expect(d.ball).toMatchObject({ type: 'ball', matchId: s.matchId, seq: 1, game: 1, innings: 1, over: 0, ball: 1, commentarySource: 'template' });
    expect(d.ball.commentary).toBeTruthy();
    expect(d.newGame).toBe(true);
    expect(d.gameEnded).toBe(false);
    expect(d.before).toMatchObject({ game: 1, innings: 0, legalBalls: 0, bowlerLocked: false });
    expect(d.after).toMatchObject({ game: 1, innings: 1, bowlerLocked: true });
    expect(d.meta.batterBalls).toBe(d.ball.extraType === 'wide' ? 0 : 1);

    const stored = await ballsSince(db, s.matchId, 0, 10);
    expect(stored).toEqual([d.ball]);
    const row = (await s.matches.getRow(s.matchId))!;
    expect(row.last_seq).toBe(1);
    expect(row.game_no).toBe(1);
    expect(row.sim_state).toEqual(JSON.parse(JSON.stringify(d.after)));
    expect(row.summary).toMatchObject({ game: 1, innings: 1, battingTeam: d.ball.battingTeam, score: d.ball.score, result: null });
    expect(Math.abs(d.ball.ts - Date.now())).toBeLessThan(5000);

    const second = (await s.matches.deliver(s.matchId))!;
    expect(second.ball.seq).toBe(2);
    expect(second.newGame).toBe(false);
    expect(second.before).toEqual(JSON.parse(JSON.stringify(d.after)));
  });

  it('applies forced events (admin simulate)', async () => {
    const s = await seedMatch(db, uniqueMatchId());
    const six = (await s.matches.deliver(s.matchId, { force: 'six' }))!;
    expect(six.ball).toMatchObject({ runs: 6, isSix: true, legal: true });
    const wide = (await s.matches.deliver(s.matchId, { force: 'wide' }))!;
    expect(wide.ball).toMatchObject({ extraType: 'wide', legal: false });
  });

  it('keeps an admin-chosen title across games while the generated title follows the fixture', async () => {
    const id = uniqueMatchId();
    const svc = new MatchService(testConfig(), db, new LocalBus(), silentLog);
    await svc.ensureMatch(id, { mode: 'manual', title: 'Friendly', overs: 1 });
    for (let i = 0; i < 100; i++) if ((await svc.deliver(id))!.gameEnded) break;
    expect((await svc.deliver(id))!.ball.game).toBe(2);
    expect((await svc.getRow(id))!.title).toBe('Friendly');
  });

  it('throws NotFoundError for an unknown match', async () => {
    const s = await seedMatch(db, uniqueMatchId());
    await expect(s.matches.deliver('does-not-exist')).rejects.toBeInstanceOf(NotFoundError);
    await expect(s.matches.restartGame('does-not-exist')).rejects.toBeInstanceOf(NotFoundError);
  });

  it('keeps seq contiguous and the simulation exact under concurrent writers', async () => {
    const s = await seedMatch(db, uniqueMatchId());
    const N = 40;
    const results = await Promise.all(Array.from({ length: N }, () => s.matches.deliver(s.matchId)));
    const seqs = results.map((r) => r!.ball.seq).sort((a, b) => a - b);
    expect(seqs).toEqual(Array.from({ length: N }, (_, i) => i + 1));

    const stored = await ballsSince(db, s.matchId, 0, 100);
    const expected = playGame(s.matchId, 1).balls.slice(0, N);
    expect(stored.map(core)).toEqual(expected.map(core));

    let st = newGame(s.matchId, 1, 20);
    for (let i = 0; i < N; i++) st = nextDelivery(st).state;
    const row = (await s.matches.getRow(s.matchId))!;
    expect(row.last_seq).toBe(N);
    expect(row.sim_state).toEqual(JSON.parse(JSON.stringify(st)));
  });

  it('lets exactly one of several racing callers claim a time slot', async () => {
    const s = await seedMatch(db, uniqueMatchId(), { cfg: { sim: { intervalMs: 3_600_000 } } });
    const race = () => Promise.all(Array.from({ length: 8 }, () => s.matches.deliver(s.matchId, { claimSlot: true })));
    const first = await race();
    expect(first.filter(Boolean)).toHaveLength(1);
    expect(first.find(Boolean)!.ball.seq).toBe(1);
    expect((await race()).filter(Boolean)).toHaveLength(0);
    expect((await s.matches.getRow(s.matchId))!.last_seq).toBe(1);

    // a later slot opens the gate again, again for exactly one caller
    await db.query('update matches set last_tick_slot = 0 where id = $1', [s.matchId]);
    const next = await race();
    expect(next.filter(Boolean)).toHaveLength(1);
    expect(next.find(Boolean)!.ball.seq).toBe(2);
    // forced deliveries (admin) are not subject to the slot and do not consume it
    const admin = await s.matches.deliver(s.matchId, { force: 'dot' });
    expect(admin!.ball.seq).toBe(3);
    expect((await race()).filter(Boolean)).toHaveLength(0);
  });

  it('keeps ticking after SIM_INTERVAL_MS changed (slot bookkeeping must not depend on the interval)', async () => {
    const s = await seedMatch(db, uniqueMatchId(), { cfg: { sim: { intervalMs: 2500 } } });
    // what an earlier run with a 500 ms interval left behind: a slot index larger than any slot of the 2500 ms clock
    await db.query('update matches set last_tick_slot = $2 where id = $1', [s.matchId, Math.floor(Date.now() / 500)]);
    expect(await s.matches.deliver(s.matchId, { claimSlot: true })).not.toBeNull();

    // and the other way round: the interval grows, the next slot of the new clock must still be reachable
    const slow = new MatchService(testConfig({ sim: { intervalMs: 60_000 } }), db, s.bus, silentLog);
    await slow.deliver(s.matchId, { claimSlot: true });
    const fast = new MatchService(testConfig({ sim: { intervalMs: 50 } }), db, s.bus, silentLog);
    await new Promise((r) => setTimeout(r, 120));
    expect(await fast.deliver(s.matchId, { claimSlot: true })).not.toBeNull();
  });

  it('rolls over to the next game at match end and prunes balls according to retainGames', async () => {
    const s = await seedMatch(db, uniqueMatchId(), { overs: 1, cfg: { retainGames: 2 } });
    const id = s.matchId;
    const seqs: number[] = [];
    const finished: DeliveredBall[] = [];
    let gameBallsBefore = 0;

    for (let game = 1; game <= 3; game++) {
      let end: DeliveredBall | undefined;
      let first: DeliveredBall | undefined;
      for (let i = 0; i < 100 && !end; i++) {
        const d = (await s.matches.deliver(id))!;
        seqs.push(d.ball.seq);
        first ??= d;
        if (d.gameEnded) end = d;
      }
      expect(end, `game ${game} must end`).toBeDefined();
      finished.push(end!);
      expect(first!.newGame).toBe(true);
      expect(first!.ball.game).toBe(game);
      expect(first!.before.game).toBe(game);

      const e = end!;
      expect(e.ball).toMatchObject({ matchEnd: true, inningsEnd: true, game });
      expect(e.ball.result).toBeTruthy();
      expect(e.after).toMatchObject({ game: game + 1, innings: 0, status: 'in_progress', runs: 0 });
      expect(e.newGame).toBe(false);

      const row = (await s.matches.getRow(id))!;
      expect(row.last_seq).toBe(e.ball.seq);
      expect(row.game_no).toBe(game);
      expect(row.sim_state!.game).toBe(game + 1);
      expect(row.status).toBe('live');
      expect(row.summary).toEqual({
        game,
        home: e.before.home,
        away: e.before.away,
        battingTeam: e.ball.battingTeam,
        innings: 2,
        score: e.ball.score,
        target: e.ball.target,
        result: e.ball.result,
      });
      const fx = fixtureFor(game);
      expect(row.title).toBe(fixtureTitle(fx.home, fx.away));

      const games = await db.query<{ game_no: number; status: string; result: string | null; first_seq: number; last_seq: number | null }>(
        'select game_no, status, result, first_seq, last_seq from games where match_id = $1 order by game_no',
        [id],
      );
      expect(games.rows).toHaveLength(game + 1);
      expect(games.rows[game - 1]).toMatchObject({ game_no: game, status: 'completed', result: e.ball.result, last_seq: e.ball.seq });
      expect(games.rows[game]).toMatchObject({ game_no: game + 1, status: 'live', first_seq: e.ball.seq + 1, last_seq: null });

      // retention: the finished game plus (until it is pruned) nothing older than retainGames - 1 games before the new one
      const kept = await db.query<{ game_no: number }>('select distinct game_no from balls where match_id = $1 order by game_no', [id]);
      const expectKept = game === 1 ? [1] : [game];
      expect(kept.rows.map((r) => r.game_no)).toEqual(expectKept);
      if (game >= 2) expect((await ballsOfGame(db, id, game - 1)).length).toBe(0);
      gameBallsBefore = e.ball.seq;
    }
    expect(seqs).toEqual(Array.from({ length: seqs.length }, (_, i) => i + 1));
    expect(gameBallsBefore).toBe(seqs.length);

    // the first ball of the next game keeps counting seq and swaps the fixture title
    const next = (await s.matches.deliver(id))!;
    expect(next.newGame).toBe(true);
    expect(next.ball).toMatchObject({ game: 4, seq: seqs.length + 1 });
    const f4 = fixtureFor(4);
    expect((await s.matches.getRow(id))!.title).toBe(fixtureTitle(f4.home, f4.away));
    // while game 4 is live, games 3 and 4 are both retained
    const kept = await db.query<{ game_no: number }>('select distinct game_no from balls where match_id = $1 order by game_no', [id]);
    expect(kept.rows.map((r) => r.game_no)).toEqual([3, 4]);
    expect(finished).toHaveLength(3);

    const events = s.events.filter((e) => e.env.f.type === 'status');
    expect(events).toHaveLength(3);
    expect(events[0]!.env.f).toMatchObject({ type: 'status', matchId: id, game: 1, status: 'live', result: finished[0]!.ball.result });
  });

  it('retains more games when configured to', async () => {
    const s = await seedMatch(db, uniqueMatchId(), { overs: 1, cfg: { retainGames: 3 } });
    let ended = 0;
    for (let i = 0; i < 400 && ended < 4; i++) if ((await s.matches.deliver(s.matchId))!.gameEnded) ended++;
    const kept = await db.query<{ game_no: number }>('select distinct game_no from balls where match_id = $1 order by game_no', [s.matchId]);
    expect(kept.rows.map((r) => r.game_no)).toEqual([3, 4]);
    const { rows } = await db.query<{ n: number }>('select count(*)::int as n from games where match_id = $1', [s.matchId]);
    expect(rows[0]!.n).toBe(5);
  });

  it('publishes the ball only after it is committed, then a status event at game end', async () => {
    const id = uniqueMatchId();
    const seen: Array<{ type: string; durable: boolean }> = [];
    const bus: Bus = {
      kind: 'local',
      async publish(matchId: string, env: BusEnvelope) {
        const f = env.f;
        const durable = f.type === 'ball' ? (await db.query('select 1 from balls where match_id = $1 and seq = $2', [matchId, f.seq])).rows.length === 1 : true;
        seen.push({ type: f.type, durable });
      },
      onMessage() {},
      async start() {},
      healthy: () => true,
      async close() {},
    };
    const svc = new MatchService(testConfig(), db, bus, silentLog);
    await svc.ensureMatch(id, { mode: 'manual', overs: 1 });
    for (let i = 0; i < 100; i++) if ((await svc.deliver(id))!.gameEnded) break;
    expect(seen.filter((e) => e.type === 'ball').every((e) => e.durable)).toBe(true);
    expect(seen.at(-1)).toEqual({ type: 'status', durable: true });
  });

  it('never lets a failing listener or a failing bus break delivery', async () => {
    const id = uniqueMatchId();
    let failPublish = false;
    const bus: Bus = {
      kind: 'local',
      async publish() {
        if (failPublish) throw new Error('bus down');
      },
      onMessage() {},
      async start() {},
      healthy: () => true,
      async close() {},
    };
    const svc = new MatchService(testConfig(), db, bus, silentLog);
    await svc.ensureMatch(id, { mode: 'manual' });
    const seen: number[] = [];
    svc.onBall(() => {
      throw new Error('sync boom');
    });
    svc.onBall(async () => {
      throw new Error('async boom');
    });
    svc.onBall(() => new Promise<void>(() => undefined)); // never settles
    svc.onBall((d) => {
      seen.push(d.ball.seq);
    });
    const d = await svc.deliver(id);
    expect(d!.ball.seq).toBe(1);
    expect(seen).toEqual([1]);

    // the ball is already committed when the bus fails: the caller still gets it and the listeners still run
    failPublish = true;
    const d2 = await svc.deliver(id);
    expect(d2!.ball.seq).toBe(2);
    expect(seen).toEqual([1, 2]);
    expect((await svc.getRow(id))!.last_seq).toBe(2);
  });
});

describe('MatchService.restartGame', () => {
  it('abandons the current game and starts the next fixture straight away', async () => {
    const s = await seedMatch(db, uniqueMatchId(), { cfg: { retainGames: 2 } });
    for (let i = 0; i < 8; i++) await s.matches.deliver(s.matchId);
    await s.matches.restartGame(s.matchId);

    const row = (await s.matches.getRow(s.matchId))!;
    expect(row.sim_state).toMatchObject({ game: 2, innings: 0, legalBalls: 0 });
    expect(row.last_seq).toBe(8);
    const games = await db.query<{ game_no: number; status: string; first_seq: number }>('select game_no, status, first_seq from games where match_id = $1 order by game_no', [s.matchId]);
    expect(games.rows).toEqual([
      { game_no: 1, status: 'abandoned', first_seq: 1 },
      { game_no: 2, status: 'live', first_seq: 9 },
    ]);
    expect(await s.matches.predictionWindow(s.matchId)).toEqual({ innings: 1, over: 0 });

    const d = (await s.matches.deliver(s.matchId))!;
    expect(d.newGame).toBe(true);
    expect(d.ball).toMatchObject({ game: 2, seq: 9, innings: 1, over: 0, ball: expect.any(Number) });
    const f2 = fixtureFor(2);
    expect((await s.matches.getRow(s.matchId))!.title).toBe(fixtureTitle(f2.home, f2.away));

    // restarting again prunes games older than retainGames - 1 before the new one
    await s.matches.restartGame(s.matchId);
    await s.matches.restartGame(s.matchId);
    const kept = await db.query<{ game_no: number }>('select distinct game_no from balls where match_id = $1', [s.matchId]);
    expect(kept.rows.length).toBeLessThanOrEqual(1);
  });
});

describe('listing and balls helpers', () => {
  it('lists the always-live demo match first and summarises it', async () => {
    const own = await createTestDb();
    try {
      const a = await seedMatch(own, 'zzz-first-created');
      const demo = await seedMatch(own, 'demo', { viewersOf: (id) => (id === 'demo' ? 42 : 0) });
      await demo.matches.deliver('demo');
      const list = await a.matches.list();
      expect(list.map((m) => m.id)).toEqual(['demo', 'zzz-first-created']);
      const [d, z] = list;
      expect(d).toMatchObject({ id: 'demo', mode: 'auto', status: 'live', game: 1, innings: 1, lastSeq: 1, viewers: 0 });
      expect((await demo.matches.list())[0]!.viewers).toBe(42);
      expect(d!.score).not.toBeNull();
      expect(z).toMatchObject({ mode: 'manual', game: 0, score: null, lastSeq: 0 });
      expect(d!.teams.home.code).toBeTruthy();
    } finally {
      await own.close();
    }
  });

  it('updates commentary in bulk and reads balls back in order', async () => {
    const s = await seedMatch(db, uniqueMatchId());
    for (let i = 0; i < 5; i++) await s.matches.deliver(s.matchId);
    await updateCommentary(db, s.matchId, [
      { seq: 2, text: 'Second, upgraded' },
      { seq: 4, text: 'Fourth, "quoted" {braces} and ünïcode' },
      { seq: 99, text: 'no such ball' },
    ]);
    await updateCommentary(db, s.matchId, []);
    const balls = await ballsSince(db, s.matchId, 1, 10);
    expect(balls.map((b) => b.seq)).toEqual([2, 3, 4, 5]);
    expect(balls.map((b) => b.commentarySource)).toEqual(['llm', 'template', 'llm', 'template']);
    expect(balls[2]!.commentary).toBe('Fourth, "quoted" {braces} and ünïcode');
    expect((await ballsSince(db, s.matchId, 0, 2)).map((b) => b.seq)).toEqual([1, 2]);
  });
});

describe('migrate()', () => {
  it('applies every migration exactly once, also when several instances start at the same moment', async () => {
    const fresh = await createTestDb({ migrate: false });
    try {
      const applied = await Promise.all([migrate(fresh), migrate(fresh), migrate(fresh), migrate(fresh)]);
      expect(applied.reduce((a, b) => a + b, 0)).toBe(MIGRATIONS.length);
      expect(await migrate(fresh)).toBe(0);
      const { rows } = await fresh.query<{ version: number }>('select version from schema_migrations order by version');
      expect(rows.map((r) => r.version)).toEqual(MIGRATIONS.map((m) => m.version));
      const tables = await fresh.query<{ n: number }>("select count(*)::int as n from information_schema.tables where table_schema = current_schema() and table_name in ('matches','balls','games','predictions','leaderboard','users','chat_messages')");
      expect(tables.rows[0]!.n).toBe(7);
    } finally {
      await fresh.close();
    }
  });
});
