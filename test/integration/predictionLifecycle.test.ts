// Prediction lifecycle against a real server: window, lock, duplicates, scoring 10/3/0, leaderboard, voided overs and the next game.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bucketOfRuns, fetchBalls, overTotals, pointsFor, pollUntil, type Fan } from '../helpers/contract';
import { createManualMatch, simulateBalls, startTestServer, type TestServer } from '../helpers/server';
import { WsClient } from '../helpers/ws';
import type { Ball, Bucket } from '../../src/shared/types';

let srv: TestServer;

beforeAll(async () => {
  srv = await startTestServer({ simEnabled: false });
});

afterAll(async () => {
  await srv?.stop();
});

const predict = (matchId: string, who: Fan, innings: number, over: number, bucket: string) =>
  srv.postJson(`/api/matches/${matchId}/predictions`, { innings, over, bucket }, who.token);

const mine = async (matchId: string, who: Fan) => (await srv.getJson(`/api/matches/${matchId}/predictions/mine`, who.token)).json;

const resultFor = (socket: WsClient, over: number) => socket.waitForFrame('prediction_result', (d) => d.prediction.over === over, 5000);

describe('window, lock and duplicates', () => {
  it('opens at the first over, moves on with every first ball and locks the over that started', async () => {
    const id = await createManualMatch(srv, 2);
    const [alice, bob] = await Promise.all([srv.signup(), srv.signup()]);

    const open = await srv.getJson(`/api/matches/${id}/predictions/open`, alice.token);
    expect(open.json.game).toBe(1);
    expect(open.json.open).toEqual({ innings: 1, over: 0 });
    expect(open.json.upcoming.map((o: { innings: number; over: number }) => `${o.innings}.${o.over}`)).toEqual(['1.0', '1.1', '2.0']);

    const placed = await predict(id, alice, 1, 0, '6-10');
    expect(placed.status).toBe(201);
    expect(placed.json.prediction).toMatchObject({ matchId: id, game: 1, innings: 1, over: 0, bucket: '6-10', status: 'pending', points: 0 });
    expect(placed.json.window).toEqual({ innings: 1, over: 0 });

    const again = await predict(id, alice, 1, 0, '11+');
    expect(again.status).toBe(409);
    expect(again.json.error).toBe('already_predicted');

    // Each fan sees only their own prediction in the open window.
    const aliceView = (await srv.getJson(`/api/matches/${id}/predictions/open`, alice.token)).json.upcoming[0].prediction;
    const bobView = (await srv.getJson(`/api/matches/${id}/predictions/open`, bob.token)).json.upcoming[0].prediction;
    const anonymousView = (await srv.getJson(`/api/matches/${id}/predictions/open`)).json.upcoming[0].prediction;
    expect(aliceView).toMatchObject({ bucket: '6-10' });
    expect(bobView).toBeNull();
    expect(anonymousView).toBeNull();

    await simulateBalls(srv, id, { event: 'dot' });
    expect((await srv.getJson(`/api/matches/${id}/predictions/open`)).json.open).toEqual({ innings: 1, over: 1 });
    const late = await predict(id, bob, 1, 0, '0-5');
    expect(late.status).toBe(409);
    expect(late.json.error).toBe('over_locked');
    expect(late.json.nextOpen).toEqual({ innings: 1, over: 1 });
    expect((await predict(id, bob, 1, 1, '0-5')).status).toBe(201);
  });

  it('counts a wide as the start of the over, and scores the over on every delivery in it', async () => {
    const id = await createManualMatch(srv, 2);
    const [f1, f2, f3, late] = await Promise.all([srv.signup(), srv.signup(), srv.signup(), srv.signup()]);
    const sockets = await Promise.all([f1, f2, f3].map((f) => WsClient.connect(srv.wsBase, { matchId: id, token: f.token })));
    const watcher = await WsClient.connect(srv.wsBase, { matchId: id });
    try {
      for (const [f, bucket] of [[f1, '11+'], [f2, '6-10'], [f3, '0-5']] as const) expect((await predict(id, f, 1, 0, bucket)).status).toBe(201);

      // A wide and a no-ball do not count as balls of the over, but they do start it and they do add runs.
      await simulateBalls(srv, id, { event: 'wide' });
      expect((await predict(id, late, 1, 0, '0-5')).status).toBe(409);
      for (const event of ['noball', 'six', 'four', 'single', 'dot', 'dot']) await simulateBalls(srv, id, { event });
      expect((await srv.getJson(`/api/matches/${id}/balls?since=0`)).json.balls.filter((b: { legal: boolean }) => b.legal)).toHaveLength(5);
      await simulateBalls(srv, id, { event: 'wicket' });

      const balls = (await fetchBalls(srv, 0, id)).balls;
      const totals = overTotals(balls, 1, 1, 0);
      expect(totals).toMatchObject({ legalBalls: 6, complete: true });
      expect(totals.runs).toBeGreaterThanOrEqual(13); // wide (1+) + no-ball (1) + 6 + 4 + 1
      const over = await watcher.waitForFrame('over', () => true, 5000);
      expect(over.data.over).toMatchObject({ innings: 1, over: 0, runs: totals.runs, legalBalls: 6, wickets: 1, bucket: '11+', complete: true });

      const expected = [10, 3, 0];
      for (const [i, s] of sockets.entries()) {
        const frame = await resultFor(s, 0);
        expect(frame.data.prediction).toMatchObject({ points: expected[i], status: 'scored', actualRuns: totals.runs, actualBucket: '11+' });
      }
    } finally {
      [...sockets, watcher].forEach((s) => s.terminate());
    }
  });
});

describe('scoring 10 / 3 / 0', () => {
  it('scores two overs, tells only the predictor, and keeps a ranked leaderboard with correct and near counts', async () => {
    const id = await createManualMatch(srv, 2);
    const [f1, f2, f3] = await Promise.all([srv.signup(), srv.signup(), srv.signup()]);
    const sockets = await Promise.all([f1, f2, f3].map((f) => WsClient.connect(srv.wsBase, { matchId: id, token: f.token })));
    const anonymous = await WsClient.connect(srv.wsBase, { matchId: id });
    try {
      // Over 0 will score 0 runs (bucket 0-5); over 1 will score 36 (11+).
      const picks: Record<string, [Bucket, Bucket]> = { f1: ['0-5', '0-5'], f2: ['6-10', '11+'], f3: ['11+', '6-10'] };
      const fans = { f1, f2, f3 };
      for (const [name, [first]] of Object.entries(picks)) expect((await predict(id, fans[name as keyof typeof fans], 1, 0, first)).status).toBe(201);
      await simulateBalls(srv, id, { event: 'dot' });
      for (const [name, [, second]] of Object.entries(picks)) expect((await predict(id, fans[name as keyof typeof fans], 1, 1, second)).status).toBe(201);
      await simulateBalls(srv, id, { balls: 5, event: 'dot' });

      // Over 0: exact 10, adjacent 3, two buckets away 0.
      const first = await Promise.all(sockets.map((s) => resultFor(s, 0)));
      expect(first.map((f) => f.data.prediction.points)).toEqual([10, 3, 0]);
      expect(first.map((f) => f.data.prediction.status)).toEqual(['scored', 'scored', 'scored']);
      const overFrame = await anonymous.waitForFrame('over', (d) => d.over.over === 0, 5000);
      expect(overFrame.data.over).toMatchObject({ matchId: id, game: 1, innings: 1, over: 0, runs: 0, wickets: 0, legalBalls: 6, complete: true, bucket: '0-5' });
      expect(overFrame.data.over.bowler).toEqual(expect.any(String));
      expect(overFrame.data.prediction).toEqual({ innings: 1, over: 1 });
      const board = await anonymous.waitForFrame('leaderboard', (d) => d.scoredOver.over === 0, 5000);
      expect(board.data.leaderboard.map((e: { userId: string; points: number; rank: number }) => [e.userId, e.points, e.rank])).toEqual([
        [f1.user.id, 10, 1],
        [f2.user.id, 3, 2],
        [f3.user.id, 0, 3],
      ]);

      await simulateBalls(srv, id, { balls: 6, event: 'six' });
      const second = await Promise.all(sockets.map((s) => resultFor(s, 1)));
      expect(second.map((f) => f.data.prediction.points)).toEqual([0, 10, 3]);
      expect(second.map((f) => f.data.prediction.actualRuns)).toEqual([36, 36, 36]);

      // Each fan got their own two results and nobody else's; a watcher without a token got none.
      for (const [i, s] of sockets.entries()) {
        const ids = s.ofType('prediction_result').map((f) => f.data.prediction.id);
        const own = (await mine(id, [f1, f2, f3][i]!)).predictions.map((p: { id: number }) => p.id);
        expect(ids.sort()).toEqual(own.sort());
        expect(ids).toHaveLength(2);
      }
      expect(anonymous.ofType('prediction_result')).toHaveLength(0);

      // f2: 3 + 10 = 13, f1: 10 + 0 = 10, f3: 0 + 3 = 3.
      const lb = await pollUntil(
        async () => {
          const res = await srv.getJson(`/api/matches/${id}/leaderboard`);
          return res.json.leaderboard.every((e: { scored: number }) => e.scored === 2) && res.json;
        },
        { what: 'both overs on the leaderboard' },
      );
      expect(lb.leaderboard.map((e: { userId: string; points: number; correct: number; near: number; scored: number; rank: number }) => [e.userId, e.points, e.correct, e.near, e.scored, e.rank])).toEqual([
        [f2.user.id, 13, 1, 1, 2, 1],
        [f1.user.id, 10, 1, 0, 2, 2],
        [f3.user.id, 3, 0, 1, 2, 3],
      ]);
      const me = await srv.getJson(`/api/matches/${id}/leaderboard`, f3.token);
      expect(me.json.me).toMatchObject({ userId: f3.user.id, rank: 3, points: 3 });
      const own = await mine(id, f2);
      expect(own.rank).toMatchObject({ rank: 1, points: 13 });
      expect(own.predictions.map((p: { over: number; points: number }) => [p.over, p.points]).sort()).toEqual([[0, 3], [1, 10]]);
      expect((await srv.getJson(`/api/matches/${id}/predictions/mine`)).status).toBe(401);
    } finally {
      [...sockets, anonymous].forEach((s) => s.terminate());
    }
  });

  it('scores an over once: replaying the crash-recovery sweep changes nothing', async () => {
    const id = await createManualMatch(srv, 1);
    const fan = await srv.signup();
    const socket = await WsClient.connect(srv.wsBase, { matchId: id, token: fan.token });
    try {
      expect((await predict(id, fan, 1, 0, '0-5')).status).toBe(201);
      await simulateBalls(srv, id, { balls: 6, event: 'dot' });
      await resultFor(socket, 0);
      const before = (await srv.getJson(`/api/matches/${id}/leaderboard`)).json.leaderboard;
      expect(before).toMatchObject([{ points: 10, correct: 1, scored: 1 }]);

      await srv.ctx.overs.reconcile(id, null);
      const again = await srv.ctx.predictions.scoreOver(id, 1, 1, 0);
      expect(again?.scored).toEqual([]);
      srv.ctx.predictions['lbCache'].clear();
      const after = (await srv.getJson(`/api/matches/${id}/leaderboard`)).json.leaderboard;
      expect(after).toEqual(before);
      expect(socket.ofType('prediction_result')).toHaveLength(1);
    } finally {
      socket.terminate();
    }
  });
});

describe('overs that are cut short, and the next game', () => {
  it('voids the over an innings ends in and the overs that will never be bowled, then opens the next game', async () => {
    const id = await createManualMatch(srv, 2);
    const fan = await srv.signup();
    const socket = await WsClient.connect(srv.wsBase, { matchId: id, token: fan.token });
    try {
      for (const [innings, over, bucket] of [[1, 0, '0-5'], [1, 1, '6-10'], [2, 0, '11+'], [2, 1, '0-5']] as const) expect((await predict(id, fan, innings, over, bucket)).status).toBe(201);

      // Ten wickets: over 0 is complete and scored (a run-out may add a run or two, so its bucket is read from the balls),
      // over 1 is cut short after four balls and void.
      await simulateBalls(srv, id, { balls: 10, event: 'wicket' });
      const firstInnings = (await fetchBalls(srv, 0, id)).balls;
      const over0 = overTotals(firstInnings, 1, 1, 0);
      expect(over0).toMatchObject({ legalBalls: 6, complete: true });
      const scoredPoints = pointsFor('0-5', bucketOfRuns(over0.runs));
      const target = firstInnings.reduce((sum, b) => sum + b.total, 0) + 1;
      const settled = await pollUntil(
        async () => {
          const list = (await mine(id, fan)).predictions as Array<{ innings: number; over: number; status: string; points: number }>;
          const pending = list.filter((p) => p.status === 'pending').map((p) => `${p.innings}.${p.over}`).sort();
          return pending.join() === '2.0,2.1' && list;
        },
        { what: 'the first innings to settle' },
      );
      const byOver = Object.fromEntries(settled.map((p) => [`${p.innings}.${p.over}`, `${p.status}:${p.points}`]));
      expect(byOver).toEqual({ '1.0': `scored:${scoredPoints}`, '1.1': 'void:0', '2.0': 'pending:0', '2.1': 'pending:0' });

      // The chase needs a handful of runs: sixes end the match inside the first over, so the second innings' overs are void.
      let finalBall: Ball | undefined;
      for (let i = 0; i < 4 && !finalBall?.matchEnd; i++) [finalBall] = await simulateBalls(srv, id, { event: 'six' });
      expect(finalBall).toMatchObject({ innings: 2, matchEnd: true, over: 0, target });
      expect(finalBall!.ball).toBeLessThan(6);
      const done = await pollUntil(
        async () => {
          const list = (await mine(id, fan)).predictions as Array<{ innings: number; over: number; status: string; points: number }>;
          return list.every((p) => p.status !== 'pending') && list;
        },
        { what: 'every prediction to settle' },
      );
      expect(Object.fromEntries(done.map((p) => [`${p.innings}.${p.over}`, `${p.status}:${p.points}`]))).toEqual({
        '1.0': `scored:${scoredPoints}`,
        '1.1': 'void:0',
        '2.0': 'void:0',
        '2.1': 'void:0',
      });
      // Only the scored over is announced to the fan; void predictions are not.
      expect(socket.ofType('prediction_result')).toHaveLength(1);
      const row = (await srv.getJson(`/api/matches/${id}/leaderboard`)).json.leaderboard[0];
      expect(row).toMatchObject({ userId: fan.user.id, points: scoredPoints, scored: 1, correct: scoredPoints === 10 ? 1 : 0 });

      // The next game starts at innings 1, over 0 and takes predictions again, kept apart from the old game's.
      const open = await srv.getJson(`/api/matches/${id}/predictions/open`, fan.token);
      expect(open.json.game).toBe(2);
      expect(open.json.open).toEqual({ innings: 1, over: 0 });
      expect(open.json.upcoming[0].prediction).toBeNull();
      const next = await predict(id, fan, 1, 0, '6-10');
      expect(next.status).toBe(201);
      expect(next.json.prediction.game).toBe(2);
    } finally {
      socket.terminate();
    }
  });

  it('rejects an innings or over that is not a number (null, empty, boolean, list), and still accepts digits sent as text', async () => {
    const id = await createManualMatch(srv, 2);
    const fan = await srv.signup();
    for (const body of [{ innings: null, over: 0 }, { innings: 1, over: '' }, { innings: true, over: 0 }, { innings: 1, over: [] }, { innings: 1, over: 'abc' }, { innings: {}, over: 0 }, { innings: 1 }, { over: 0 }]) {
      const res = await srv.postJson(`/api/matches/${id}/predictions`, { ...body, bucket: '0-5' }, fan.token);
      expect(res.status, JSON.stringify(body)).toBe(400);
    }
    const asText = await srv.postJson(`/api/matches/${id}/predictions`, { innings: '1', over: ' 0 ', bucket: '0-5' }, fan.token);
    expect(asText.status).toBe(201);
    expect(asText.json.prediction).toMatchObject({ innings: 1, over: 0 });
    expect((await mine(id, fan)).predictions).toHaveLength(1);
  });

  it('rejects impossible overs and unknown matches', async () => {
    const id = await createManualMatch(srv, 2);
    const fan = await srv.signup();
    for (const [innings, over, status, code] of [[1, 2, 422, 'invalid_over'], [1, -1, 422, 'invalid_over'], [1, 1.5, 422, 'invalid_over'], [3, 0, 422, 'invalid_innings'], [0, 0, 422, 'invalid_innings']] as const) {
      const res = await predict(id, fan, innings, over, '0-5');
      expect([res.status, res.json.error], `innings ${innings} over ${over}`).toEqual([status, code]);
    }
    expect((await predict(id, fan, 1, 0, '99')).json.error).toBe('invalid_bucket');
    expect((await predict('no-such-match', fan, 1, 0, '0-5')).status).toBe(404);
  });
});
