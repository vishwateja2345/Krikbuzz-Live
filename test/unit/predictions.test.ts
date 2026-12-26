import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AppError } from '../../src/server/errors';
import type { Db } from '../../src/server/db';
import { PredictionService } from '../../src/server/services/predictions';
import type { DeliveredBall } from '../../src/server/services/matches';
import { nextDelivery, type ForcedEvent, type SimState } from '../../src/server/sim/engine';
import { bucketOf, scorePrediction } from '../../src/shared/cricket';
import type { Bucket } from '../../src/shared/types';
import { createTestDb, makeUser, seedMatch, silentLog, sleep, uniqueMatchId, type SeededMatch } from '../helpers/db';

let db: Db;
beforeAll(async () => {
  db = await createTestDb();
});
afterAll(async () => {
  await db.close();
});

async function appError(p: Promise<unknown>): Promise<AppError> {
  const err = await p.then(
    () => null,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(AppError);
  return err as AppError;
}

async function setup(opts: { overs?: number } = {}) {
  const s = await seedMatch(db, uniqueMatchId('p'), { overs: opts.overs });
  const preds = new PredictionService(db, s.matches, silentLog);
  return { s, preds, id: s.matchId };
}

const play = async (s: SeededMatch, events: ForcedEvent[]): Promise<DeliveredBall[]> => {
  const out: DeliveredBall[] = [];
  for (const e of events) out.push((await s.matches.deliver(s.matchId, { force: e }))!);
  return out;
};
const dots = (n: number): ForcedEvent[] => Array.from({ length: n }, () => 'dot');
const BUCKETS: Bucket[] = ['0-5', '6-10', '11+'];

describe('create(): validation and lock semantics', () => {
  it('stores a pending prediction and returns its DTO', async () => {
    const { preds, id } = await setup();
    const u = await makeUser(db);
    const p = await preds.create(u.id, id, { innings: 1, over: 0, bucket: '6-10' });
    expect(p).toMatchObject({ matchId: id, game: 1, innings: 1, over: 0, bucket: '6-10', status: 'pending', points: 0, actualRuns: null, actualBucket: null });
    expect(new Date(p.createdAt).toString()).not.toBe('Invalid Date');
    expect(await preds.forOver(u.id, id, 1, 1, 0)).toEqual(p);
    expect(await preds.forOver(u.id, id, 1, 1, 1)).toBeNull();
    expect(await preds.mine(u.id, id)).toEqual([p]);
  });

  it('rejects bad input with the documented codes', async () => {
    const { preds, id } = await setup();
    const u = await makeUser(db);
    const ok = { innings: 1, over: 0, bucket: '0-5' };
    expect(await appError(preds.create(u.id, id, { ...ok, bucket: '5-10' }))).toMatchObject({ status: 422, code: 'invalid_bucket' });
    expect(await appError(preds.create(u.id, id, { ...ok, bucket: '' }))).toMatchObject({ status: 422, code: 'invalid_bucket' });
    for (const innings of [0, 3, -1, 1.5, Number.NaN]) {
      expect(await appError(preds.create(u.id, id, { ...ok, innings })), `innings ${innings}`).toMatchObject({ status: 422, code: 'invalid_innings' });
    }
    for (const over of [-1, 20, 99, 0.5, Number.NaN]) {
      expect(await appError(preds.create(u.id, id, { ...ok, over })), `over ${over}`).toMatchObject({ status: 422, code: 'invalid_over' });
    }
    expect(await appError(preds.create(u.id, 'no-such-match', ok))).toMatchObject({ status: 404, code: 'match_not_found' });
    // the bucket is validated before anything touches the database
    expect(await appError(preds.create(u.id, 'no-such-match', { ...ok, bucket: 'x' }))).toMatchObject({ status: 422, code: 'invalid_bucket' });
    const { rows } = await db.query('select count(*)::int as n from predictions where match_id = $1', [id]);
    expect(rows[0]).toEqual({ n: 0 });
  });

  it('uses the overs of the match as the upper bound', async () => {
    const { preds, id } = await setup({ overs: 5 });
    const u = await makeUser(db);
    expect(await appError(preds.create(u.id, id, { innings: 1, over: 5, bucket: '0-5' }))).toMatchObject({ code: 'invalid_over' });
    await expect(preds.create(u.id, id, { innings: 1, over: 4, bucket: '0-5' })).resolves.toMatchObject({ over: 4 });
  });

  it('answers 409 no_active_game for a match without simulator state', async () => {
    const u = await makeUser(db);
    const id = uniqueMatchId('empty');
    await db.query("insert into matches (id, title) values ($1, 'No game')", [id]);
    const preds = new PredictionService(db, (await seedMatch(db, uniqueMatchId())).matches, silentLog);
    expect(await appError(preds.create(u.id, id, { innings: 1, over: 0, bucket: '0-5' }))).toMatchObject({ status: 409, code: 'no_active_game' });
  });

  it('locks an over with its very first delivery, a wide included, and reports the next open over', async () => {
    const { s, preds, id } = await setup();
    const [a, b, c] = [await makeUser(db), await makeUser(db), await makeUser(db)];
    await preds.create(a.id, id, { innings: 1, over: 0, bucket: '6-10' });
    expect(await s.matches.predictionWindow(id)).toEqual({ innings: 1, over: 0 });

    const [wide] = await play(s, ['wide']);
    expect(wide!.ball).toMatchObject({ extraType: 'wide', over: 0, ball: 1 });
    const err = await appError(preds.create(b.id, id, { innings: 1, over: 0, bucket: '0-5' }));
    expect(err).toMatchObject({ status: 409, code: 'over_locked', extra: { nextOpen: { innings: 1, over: 1 } } });
    // the next over, and the whole second innings, are still open
    await expect(preds.create(b.id, id, { innings: 1, over: 1, bucket: '0-5' })).resolves.toBeTruthy();
    await expect(preds.create(b.id, id, { innings: 2, over: 0, bucket: '0-5' })).resolves.toBeTruthy();

    // finishing over 0 (6 legal balls) opens nothing new: over 1 stays open until its own first ball
    await play(s, dots(6));
    expect(await s.matches.predictionWindow(id)).toEqual({ innings: 1, over: 1 });
    await expect(preds.create(c.id, id, { innings: 1, over: 1, bucket: '11+' })).resolves.toBeTruthy();
    await play(s, ['noball']); // a no-ball is the first delivery of over 1
    expect(await appError(preds.create(a.id, id, { innings: 1, over: 1, bucket: '0-5' }))).toMatchObject({ code: 'over_locked', extra: { nextOpen: { innings: 1, over: 2 } } });
    // an over that is long gone is locked as well
    expect(await appError(preds.create(a.id, id, { innings: 1, over: 0, bucket: '0-5' }))).toMatchObject({ code: 'over_locked' });
  });

  it('allows exactly one prediction per fan per over when duplicates race', async () => {
    const { preds, id } = await setup();
    const u = await makeUser(db);
    const other = await makeUser(db);
    const results = await Promise.allSettled(BUCKETS.concat(BUCKETS, BUCKETS, ['0-5']).map((bucket) => preds.create(u.id, id, { innings: 1, over: 3, bucket })));
    const won = results.filter((r) => r.status === 'fulfilled');
    const lost = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    expect(won).toHaveLength(1);
    expect(lost).toHaveLength(9);
    for (const l of lost) expect(l.reason).toMatchObject({ status: 409, code: 'already_predicted' });
    const { rows } = await db.query<{ n: number }>('select count(*)::int as n from predictions where match_id = $1 and user_id = $2', [id, u.id]);
    expect(rows[0]!.n).toBe(1);
    // other fans and other overs are unaffected
    await expect(preds.create(other.id, id, { innings: 1, over: 3, bucket: '0-5' })).resolves.toBeTruthy();
    await expect(preds.create(u.id, id, { innings: 1, over: 4, bucket: '0-5' })).resolves.toBeTruthy();
    const lb = await db.query<{ n: number }>('select count(*)::int as n from leaderboard where match_id = $1 and user_id = $2', [id, u.id]);
    expect(lb.rows[0]!.n).toBe(1);
  });

  it('is serialised with the writer of the first ball: a prediction waits for the match row lock and then sees the new state', async () => {
    const { s, preds, id } = await setup();
    const u = await makeUser(db);
    await play(s, dots(6)); // over 0 done, over 1 not started
    const state = (await s.matches.getRow(id))!.sim_state as SimState;
    const afterFirstBallOfOver1 = nextDelivery(state).state;

    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let locked!: () => void;
    const holding = new Promise<void>((r) => (locked = r));
    const writer = db.tx(async (q) => {
      await q.query('select 1 from matches where id = $1 for update', [id]);
      locked();
      await gate;
      await q.query('update matches set sim_state = $2::jsonb where id = $1', [id, JSON.stringify(afterFirstBallOfOver1)]);
    });
    await holding;
    let settled = false;
    const attempt = appError(preds.create(u.id, id, { innings: 1, over: 1, bucket: '0-5' })).finally(() => {
      settled = true;
    });
    await sleep(150);
    expect(settled).toBe(false);
    release();
    await writer;
    expect(await attempt).toMatchObject({ code: 'over_locked' });
  });

  it('never accepts a prediction for an over whose first ball was committed first (race against deliver)', async () => {
    const { s, preds, id } = await setup();
    const users = await Promise.all(Array.from({ length: 12 }, () => makeUser(db)));
    await play(s, dots(6));
    const jobs = [
      ...users.map((u) => preds.create(u.id, id, { innings: 1, over: 1, bucket: '0-5' }).then(() => 'ok', (e: AppError) => e.code)),
      s.matches.deliver(id).then(() => 'ball'),
    ];
    const out = await Promise.all(jobs);
    expect(out.filter((x) => x === 'ball')).toHaveLength(1);
    for (const r of out) expect(['ok', 'over_locked', 'ball']).toContain(r);
    // whatever the interleaving, predictions only exist for users that got an 'ok'
    const { rows } = await db.query<{ n: number }>('select count(*)::int as n from predictions where match_id = $1 and over_no = 1', [id]);
    expect(rows[0]!.n).toBe(out.filter((x) => x === 'ok').length);
    // from now on the over is locked for everybody
    const late = await makeUser(db);
    expect(await appError(preds.create(late.id, id, { innings: 1, over: 1, bucket: '0-5' }))).toMatchObject({ code: 'over_locked' });
  });
});

describe('scoreOver()', () => {
  it('scores 10 / 3 / 0 for every bucket pairing, the same way as shared scorePrediction()', async () => {
    const { s, preds, id } = await setup();
    const fans = await Promise.all(BUCKETS.map((b) => makeUser(db, `fan ${b}`)));
    const scripts: Array<{ runs: number; events: ForcedEvent[] }> = [
      { runs: 5, events: ['four', 'single', ...dots(4)] },
      { runs: 6, events: ['six', ...dots(5)] },
      { runs: 10, events: ['six', 'four', ...dots(4)] },
      { runs: 11, events: ['six', 'four', 'single', ...dots(3)] },
      { runs: 0, events: dots(6) },
    ];
    const expectedTotals = new Map<string, { points: number; correct: number; near: number }>();
    for (const [over, script] of scripts.entries()) {
      for (const [i, f] of fans.entries()) await preds.create(f.id, id, { innings: 1, over, bucket: BUCKETS[i]! });
      await play(s, script.events.slice(0, 5));
      expect(await preds.scoreOver(id, 1, 1, over), 'over is not complete yet').toBeNull();
      await play(s, script.events.slice(5));
      const res = (await preds.scoreOver(id, 1, 1, over))!;
      expect(res.over).toMatchObject({ matchId: id, game: 1, innings: 1, over, runs: script.runs, wickets: 0, legalBalls: 6, complete: true, bucket: bucketOf(script.runs) });
      expect(res.over.bowler).toBeTruthy();
      expect(res.scored).toHaveLength(3);
      for (const [i, f] of fans.entries()) {
        const mine = res.scored.find((x) => x.userId === f.id)!.prediction;
        const points = scorePrediction(BUCKETS[i]!, bucketOf(script.runs));
        expect(mine).toMatchObject({ status: 'scored', points, actualRuns: script.runs, actualBucket: bucketOf(script.runs), bucket: BUCKETS[i], over });
        const t = expectedTotals.get(f.id) ?? { points: 0, correct: 0, near: 0 };
        expectedTotals.set(f.id, { points: t.points + points, correct: t.correct + (points === 10 ? 1 : 0), near: t.near + (points === 3 ? 1 : 0) });
      }
    }
    const lb = await db.query<{ user_id: string; points: number; correct: number; near: number; scored: number }>('select * from leaderboard where match_id = $1', [id]);
    expect(lb.rows).toHaveLength(3);
    for (const r of lb.rows) expect(r).toMatchObject({ ...expectedTotals.get(r.user_id)!, scored: scripts.length });
  });

  it('counts extras and wickets of the over and ignores wides when counting legal balls', async () => {
    const { s, preds, id } = await setup();
    const u = await makeUser(db);
    await preds.create(u.id, id, { innings: 1, over: 0, bucket: '6-10' });
    const balls = (await play(s, ['wide', 'wide', 'wicket', 'bye', 'single', 'noball', 'dot', 'legbye', 'dot'])).map((d) => d.ball);
    const legal = balls.filter((b) => b.legal).length;
    expect(legal).toBe(6);
    expect(await preds.scoreOver(id, 1, 1, 0)).not.toBeNull();
    const res = (await preds.scoreOver(id, 1, 1, 0))!;
    const runs = balls.reduce((sum, b) => sum + b.total, 0);
    expect(res.over).toMatchObject({ runs, wickets: 1, legalBalls: 6, bucket: bucketOf(runs) });
    const row = await db.query('select status, actual_runs from predictions where match_id = $1', [id]);
    expect(row.rows).toEqual([{ status: 'scored', actual_runs: runs }]);
  });

  it('returns null for overs that were not completed or never played, and never touches their predictions', async () => {
    const { s, preds, id } = await setup();
    const u = await makeUser(db);
    await preds.create(u.id, id, { innings: 1, over: 0, bucket: '0-5' });
    await preds.create(u.id, id, { innings: 1, over: 7, bucket: '0-5' });
    await play(s, ['wide', ...dots(5)]); // 5 legal balls and a wide
    expect(await preds.scoreOver(id, 1, 1, 0)).toBeNull();
    expect(await preds.scoreOver(id, 1, 1, 7)).toBeNull();
    expect(await preds.scoreOver(id, 1, 2, 0)).toBeNull();
    expect(await preds.scoreOver('nope', 1, 1, 0)).toBeNull();
    const { rows } = await db.query<{ status: string }>('select status from predictions where match_id = $1', [id]);
    expect(rows.map((r) => r.status)).toEqual(['pending', 'pending']);
  });

  it('is idempotent, also when several instances score the same over at once', async () => {
    const { s, preds, id } = await setup();
    const fans = await Promise.all(Array.from({ length: 5 }, () => makeUser(db)));
    for (const f of fans) await preds.create(f.id, id, { innings: 1, over: 0, bucket: '6-10' });
    await play(s, ['six', ...dots(5)]);
    const results = await Promise.all(Array.from({ length: 6 }, () => preds.scoreOver(id, 1, 1, 0)));
    expect(results.every((r) => r !== null)).toBe(true);
    expect(results.reduce((n, r) => n + r!.scored.length, 0)).toBe(5);
    const again = (await preds.scoreOver(id, 1, 1, 0))!;
    expect(again.scored).toEqual([]);
    expect(again.over).toMatchObject({ runs: 6, complete: true });
    const lb = await db.query<{ points: number; scored: number; correct: number }>('select points, scored, correct from leaderboard where match_id = $1', [id]);
    expect(lb.rows).toHaveLength(5);
    for (const r of lb.rows) expect(r).toEqual({ points: 10, scored: 1, correct: 1 });
  });
});

describe('voiding and reconcile()', () => {
  it('voids overs that can never complete: innings cut short, overs never reached, and leaves the future alone', async () => {
    const { s, preds, id } = await setup();
    const u = await makeUser(db);
    for (const [innings, over] of [[1, 0], [1, 1], [1, 2], [2, 0], [2, 5]] as const) await preds.create(u.id, id, { innings, over, bucket: '0-5' });
    // ten wickets in ten balls: over 0 completes, over 1 is cut short after 4 balls, the innings is over
    const balls = await play(s, Array.from({ length: 10 }, () => 'wicket'));
    expect(balls.at(-1)!.ball).toMatchObject({ inningsEnd: true, over: 1, ball: 4 });

    const scored = await preds.reconcile(id);
    expect(scored.map((x) => [x.over.innings, x.over.over, x.over.wickets])).toEqual([[1, 0, 6]]);
    const status = async () =>
      Object.fromEntries((await db.query<{ innings: number; over_no: number; status: string }>('select innings, over_no, status from predictions where match_id = $1', [id])).rows.map((r) => [`${r.innings}.${r.over_no}`, r.status]));
    expect(await status()).toEqual({ '1.0': 'scored', '1.1': 'void', '1.2': 'void', '2.0': 'pending', '2.5': 'pending' });
    expect(await preds.reconcile(id)).toEqual([]);

    const lb = await db.query<{ scored: number }>('select scored from leaderboard where match_id = $1', [id]);
    expect(lb.rows).toEqual([{ scored: 1 }]);

    expect(await preds.voidOvers(id, 1, { innings: 2, fromOver: 5 })).toBe(1);
    expect(await status()).toMatchObject({ '2.0': 'pending', '2.5': 'void' });
    expect(await preds.voidOvers(id, 1, {})).toBe(1);
    expect(await preds.voidOvers(id, 1, {})).toBe(0);
    expect(await preds.voidOvers(id, 99, {})).toBe(0);
  });

  it('never voids or scores an over that is still in progress, a wide-first over included', async () => {
    const { s, preds, id } = await setup();
    const u = await makeUser(db);
    await preds.create(u.id, id, { innings: 1, over: 0, bucket: '0-5' });
    await preds.create(u.id, id, { innings: 1, over: 1, bucket: '0-5' });
    await play(s, ['wide']);
    expect(await preds.reconcile(id)).toEqual([]);
    await play(s, dots(3));
    expect(await preds.reconcile(id)).toEqual([]);
    const { rows } = await db.query<{ over_no: number; status: string }>('select over_no, status from predictions where match_id = $1 order by over_no', [id]);
    expect(rows).toEqual([{ over_no: 0, status: 'pending' }, { over_no: 1, status: 'pending' }]);
  });

  it('settles an over whose scorer died: reconcile() scores it exactly once', async () => {
    const { s, preds, id } = await setup();
    const fans = await Promise.all([makeUser(db), makeUser(db)]);
    await preds.create(fans[0]!.id, id, { innings: 1, over: 0, bucket: '0-5' });
    await preds.create(fans[1]!.id, id, { innings: 1, over: 0, bucket: '11+' });
    await play(s, dots(6)); // nobody called scoreOver
    const first = await preds.reconcile(id);
    expect(first).toHaveLength(1);
    expect(first[0]!.scored.map((x) => x.prediction.points).sort()).toEqual([0, 10]);
    expect(await preds.reconcile(id)).toEqual([]);
  });

  it('settles every prediction of a finished game: complete overs are scored, the rest voided', async () => {
    const { s, preds, id } = await setup({ overs: 1 });
    const u = await makeUser(db);
    await preds.create(u.id, id, { innings: 1, over: 0, bucket: '6-10' });
    await preds.create(u.id, id, { innings: 2, over: 0, bucket: '6-10' });
    let end: DeliveredBall | undefined;
    for (let i = 0; i < 100 && !end; i++) {
      const d = (await s.matches.deliver(id))!;
      if (d.gameEnded) end = d;
    }
    expect(end).toBeDefined();
    const scored = await preds.reconcile(id);
    const { rows } = await db.query<{ innings: number; status: string; actual_runs: number | null }>(
      'select innings, status, actual_runs from predictions where match_id = $1 order by innings',
      [id],
    );
    expect(rows.every((r) => r.status === 'scored' || r.status === 'void')).toBe(true);
    for (const r of rows) {
      const { rows: agg } = await db.query<{ legal: number; runs: number }>(
        'select count(*) filter (where legal)::int as legal, coalesce(sum(total), 0)::int as runs from balls where match_id = $1 and game_no = 1 and innings = $2',
        [id, r.innings],
      );
      if (agg[0]!.legal >= 6) expect(r).toMatchObject({ status: 'scored', actual_runs: agg[0]!.runs });
      else expect(r).toMatchObject({ status: 'void', actual_runs: null });
    }
    expect(scored.length).toBe(rows.filter((r) => r.status === 'scored').length);
    // predictions made afterwards belong to the new game
    const p = await preds.create(u.id, id, { innings: 1, over: 0, bucket: '0-5' });
    expect(p.game).toBe(2);
  });
});

describe('leaderboard', () => {
  async function board(entries: Array<{ name: string; points: number; correct: number; near?: number; scored?: number; at?: string }>) {
    const { preds, id } = await setup();
    const users = [];
    for (const e of entries) {
      const u = await makeUser(db, e.name);
      users.push(u);
      await db.query('insert into leaderboard (match_id, user_id, points, correct, near, scored, updated_at) values ($1, $2, $3, $4, $5, $6, $7)', [
        id,
        u.id,
        e.points,
        e.correct,
        e.near ?? 0,
        e.scored ?? 1,
        e.at ?? '2026-01-01T00:00:00Z',
      ]);
    }
    return { preds, id, users };
  }

  it('ranks by points then correct picks, shares ranks on ties (with gaps) and orders ties by time then name', async () => {
    const { preds, id, users } = await board([
      { name: 'Zed', points: 10, correct: 1, at: '2026-01-01T00:00:01Z' },
      { name: 'Amy', points: 10, correct: 1, at: '2026-01-01T00:00:02Z' },
      { name: 'Bob', points: 10, correct: 1, at: '2026-01-01T00:00:01Z' },
      { name: 'Cat', points: 6, correct: 2 },
      { name: 'Dan', points: 6, correct: 0 },
      { name: 'Eve', points: 3, correct: 0 },
      { name: 'Fay', points: 0, correct: 0 },
    ]);
    const lb = await preds.leaderboard(id);
    expect(lb.map((e) => [e.rank, e.name])).toEqual([[1, 'Bob'], [1, 'Zed'], [1, 'Amy'], [4, 'Cat'], [5, 'Dan'], [6, 'Eve'], [7, 'Fay']]);
    expect(lb[0]).toMatchObject({ userId: users[2]!.id, points: 10, correct: 1, near: 0, scored: 1 });
    expect((await preds.leaderboard(id, 2)).map((e) => e.name)).toEqual(['Bob', 'Zed']);
    expect(await preds.rankOf(id, users[1]!.id)).toMatchObject({ rank: 1, name: 'Amy', points: 10 });
    expect(await preds.rankOf(id, users[4]!.id)).toMatchObject({ rank: 5, name: 'Dan' });
    expect(await preds.rankOf(id, (await makeUser(db)).id)).toBeNull();
    expect(await preds.rankOf('another-match', users[0]!.id)).toBeNull();
  });

  it('serves the requested number of rows even when a smaller request filled the cache first', async () => {
    const { preds, id } = await board(Array.from({ length: 60 }, (_, i) => ({ name: `Fan ${i}`, points: 100 - i, correct: 1 })));
    expect(await preds.leaderboard(id, 10)).toHaveLength(10);
    expect(await preds.leaderboard(id, 60)).toHaveLength(60);
    expect(await preds.leaderboard(id, 200)).toHaveLength(60);
    expect(await preds.leaderboard(id, 5)).toHaveLength(5);
  });

  it('reflects scoring immediately even right after a cached read', async () => {
    const { s, preds, id } = await setup();
    const u = await makeUser(db, 'Quick');
    await preds.create(u.id, id, { innings: 1, over: 0, bucket: '0-5' });
    expect((await preds.leaderboard(id)).map((e) => e.points)).toEqual([0]);
    await play(s, dots(6));
    await preds.scoreOver(id, 1, 1, 0);
    expect((await preds.leaderboard(id)).map((e) => e.points)).toEqual([10]);
  });
});

describe('rankOf and the shared leaderboard read', () => {
  const OLD_RANK = `with ranked as (
      select l.user_id, l.points, l.correct, rank() over (order by l.points desc, l.correct desc)::int as rank
        from leaderboard l join users u on u.id = l.user_id where l.match_id = $1
    ) select user_id, rank from ranked`;

  it('gives the same rank as the old window query on random boards, with many ties', async () => {
    const { preds, id } = await setup();
    let seed = 7;
    const rnd = (n: number) => ((seed = (seed * 1103515245 + 12345) % 2147483648), seed % n);
    for (let i = 0; i < 80; i++) {
      const u = await makeUser(db, `Fan ${i}`);
      await db.query('insert into leaderboard (match_id, user_id, points, correct) values ($1, $2, $3, $4)', [id, u.id, rnd(8) * 3, rnd(4)]);
    }
    const expected = (await db.query<{ user_id: string; rank: number }>(OLD_RANK, [id])).rows;
    expect(new Set(expected.map((r) => r.rank)).size).toBeLessThan(expected.length);
    for (const r of expected) expect((await preds.rankOf(id, r.user_id))?.rank).toBe(r.rank);
  });

  it('adds the covering index in a new migration', async () => {
    const { rows } = await db.query<{ n: number }>("select count(*)::int as n from pg_indexes where schemaname = current_schema() and indexname = 'leaderboard_rank_idx2'");
    expect(rows[0]!.n).toBe(1);
  });

  it('runs one query for simultaneous and immediately repeated reads, and a score starts a fresh one', async () => {
    const { s, preds, id } = await setup();
    const u = await makeUser(db, 'Shared');
    await preds.create(u.id, id, { innings: 1, over: 0, bucket: '0-5' });
    const query = vi.spyOn(db, 'query');
    const reads = () => query.mock.calls.filter((c) => String(c[0]).includes('rank() over')).length;
    const [a, b, c] = await Promise.all([preds.leaderboard(id), preds.leaderboard(id, 10), preds.leaderboard(id, 3)]);
    expect(reads()).toBe(1);
    expect(a).toEqual(b);
    expect(c).toEqual(a);
    await preds.leaderboard(id);
    expect(reads()).toBe(1);
    await play(s, dots(6));
    await preds.scoreOver(id, 1, 1, 0);
    expect((await preds.leaderboard(id))[0]!.points).toBe(10);
    expect(reads()).toBe(2);
    query.mockRestore();
  });

  it('does not keep a failed read', async () => {
    const { preds, id } = await setup();
    const query = vi.spyOn(db, 'query').mockRejectedValueOnce(new Error('db down'));
    await expect(preds.leaderboard(id)).rejects.toThrow('db down');
    query.mockRestore();
    await expect(preds.leaderboard(id)).resolves.toEqual([]);
  });
});
