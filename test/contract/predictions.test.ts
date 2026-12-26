// Contract checks for predictions (M4): window, lock, duplicates, validation, scoring 10/3/0, leaderboard and targeted results.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { EXTERNAL_BASE_URL, bucketOfRuns, fetchBalls, openTarget, overTotals, pointsFor, pollUntil, sleep, type ApiResponse, type ContractTarget, type Fan } from '../helpers/contract';
import { WsClient } from '../helpers/ws';
import type { Bucket } from '../../src/shared/types';

const BUCKETS: Bucket[] = ['0-5', '6-10', '11+'];
// A deployed demo plays an over in about 15 s; a local one in half a second.
const OVER_WAIT_MS = EXTERNAL_BASE_URL ? 120_000 : 20_000;

interface Slot {
  game: number;
  innings: number;
  over: number;
}

let t: ContractTarget;
let fan: Fan;

const predictUrl = () => `/api/matches/${t.matchId}/predictions`;

/** The next overs that have not started, from the open-window endpoint. */
async function upcoming(token?: string): Promise<{ game: number; open: { innings: number; over: number } | null; list: Array<{ innings: number; over: number }> }> {
  const res = await t.getJson(`/api/matches/${t.matchId}/predictions/open`, token);
  expect(res.status).toBe(200);
  return { game: res.json.game, open: res.json.open, list: res.json.upcoming };
}

/** Predicts the first over that has not started, retrying when it starts while the request is on its way. */
async function predictNextOpen(who: Fan, bucket: Bucket, ahead = 0): Promise<{ slot: Slot; res: ApiResponse }> {
  for (let attempt = 0; attempt < 8; attempt++) {
    const { game, list } = await upcoming(who.token);
    const pick = list[ahead];
    if (!pick) {
      await sleep(200); // the game is rolling over
      continue;
    }
    const slot = { game, ...pick };
    const res = await t.postJson(predictUrl(), { innings: slot.innings, over: slot.over, bucket }, who.token);
    if (res.status === 409 && res.json?.error === 'over_locked') continue;
    return { slot, res };
  }
  throw new Error('could not place a prediction: every window locked before the request arrived');
}

beforeAll(async () => {
  t = await openTarget({ kind: 'fast' });
  fan = await t.signup();
});

afterAll(async () => {
  await t?.close();
});

describe('placing predictions', () => {
  it('accepts the next open over with 201 and returns the stored prediction', async () => {
    const who = await t.signup();
    const { slot, res } = await predictNextOpen(who, '6-10');
    expect(res.status).toBe(201);
    expect(res.json.prediction).toMatchObject({ innings: slot.innings, over: slot.over, bucket: '6-10', status: 'pending', points: 0 });
  });

  it('allows one prediction per fan per over: the second is 409', async () => {
    const who = await t.signup();
    const { slot, res } = await predictNextOpen(who, '0-5', 1);
    expect(res.status).toBe(201);
    const again = await t.postJson(predictUrl(), { innings: slot.innings, over: slot.over, bucket: '11+' }, who.token);
    expect(again.status).toBe(409);
    const stored = await t.getJson(`/api/matches/${t.matchId}/predictions/mine`, who.token);
    expect(stored.json.predictions.filter((p: { innings: number; over: number }) => p.innings === slot.innings && p.over === slot.over)).toHaveLength(1);
  });

  it('locks an over the moment it starts: the current and earlier overs answer 409', async () => {
    for (let attempt = 0; attempt < 5; attempt++) {
      const { open } = await upcoming(fan.token);
      expect(open).toBeTruthy();
      // The over before the open one has started (or finished) in the same innings, or lies in the previous innings.
      const locked = open!.over > 0 ? { innings: open!.innings, over: open!.over - 1 } : { innings: 1, over: 19 };
      if (open!.innings === 1 && open!.over === 0) {
        await sleep(100); // a game has just begun: nothing is locked yet
        continue;
      }
      const res = await t.postJson(predictUrl(), { ...locked, bucket: '0-5' }, fan.token);
      if (res.status === 201) continue; // the game rolled over between the two requests
      expect(res.status).toBe(409);
      return;
    }
    throw new Error('the game kept rolling over');
  });

  it('rejects a bucket other than 0-5, 6-10 or 11+ with 422', async () => {
    const slot = (await upcoming(fan.token)).list[1]!;
    for (const bucket of ['99+', '5-10', '0-6', '11', '', 'abc']) {
      const res = await t.postJson(predictUrl(), { ...slot, bucket }, fan.token);
      expect(res.status, `bucket "${bucket}"`).toBe(422);
    }
  });

  it('rejects an impossible over or innings and a missing bucket', async () => {
    for (const body of [{ innings: 1, over: 999, bucket: '0-5' }, { innings: 1, over: -1, bucket: '0-5' }, { innings: 3, over: 1, bucket: '0-5' }, { innings: 1, over: 2 }, { bucket: '0-5' }]) {
      const res = await t.postJson(predictUrl(), body, fan.token);
      expect([400, 422], JSON.stringify(body)).toContain(res.status);
    }
  });

  it('needs a signed-in fan: 401 without a token', async () => {
    const res = await t.postJson(predictUrl(), { innings: 1, over: 19, bucket: '0-5' });
    expect(res.status).toBe(401);
  });
});

describe('leaderboard', () => {
  it('is public and ranked by points', async () => {
    const res = await t.getJson(`/api/matches/${t.matchId}/leaderboard`);
    expect(res.status).toBe(200);
    expect(Array.isArray(res.json.leaderboard)).toBe(true);
    const points = res.json.leaderboard.map((e: { points: number }) => e.points);
    expect(points).toEqual([...points].sort((a, b) => b - a));
    for (const e of res.json.leaderboard) expect(e).toMatchObject({ rank: expect.any(Number), name: expect.any(String), points: expect.any(Number) });
  });
});

describe('scoring after the over', () => {
  it('gives 10 for the right bucket, 3 for an adjacent one, 0 otherwise, updates the leaderboard and tells only the predictor', async () => {
    for (let round = 1; round <= 4; round++) {
      const outcome = await scoringRound();
      if (outcome === 'void') continue; // the innings ended before the over was bowled: its predictions are void, try again
      return;
    }
    throw new Error('four rounds in a row were cut short by the end of an innings');
  }, OVER_WAIT_MS * 4 + 30_000);
});

async function scoringRound(): Promise<'scored' | 'void'> {
  const fans = await Promise.all(BUCKETS.map(() => t.signup()));
  const sockets = await Promise.all(fans.map((f) => WsClient.connect(t.wsBase, { token: f.token })));
  const anonymous = await WsClient.connect(t.wsBase);
  try {
    // The over after the next one: it cannot start before the next over has been bowled, so all three requests land in time.
    let slot: Slot | undefined;
    let placed: ApiResponse[] = [];
    for (let attempt = 0; attempt < 8 && !slot; attempt++) {
      const { game, list } = await upcoming(fans[0]!.token);
      const pick = list[1];
      if (!pick) {
        await sleep(200);
        continue;
      }
      placed = await Promise.all(fans.map((f, i) => t.postJson(predictUrl(), { innings: pick.innings, over: pick.over, bucket: BUCKETS[i] }, f.token)));
      if (placed.every((r) => r.status === 201)) slot = { game, ...pick };
      else if (placed.some((r) => r.status === 201)) throw new Error(`only some predictions were accepted: ${placed.map((r) => r.status).join(',')}`);
    }
    expect(slot, 'a window to predict').toBeTruthy();

    const settled = await pollUntil(
      async () => {
        const balls = (await fetchBalls(t)).balls;
        const totals = overTotals(balls, slot!.game, slot!.innings, slot!.over);
        if (totals.complete) return { balls, totals, voided: false };
        const cutShort = balls.some((b) => b.game === slot!.game && b.innings === slot!.innings && b.inningsEnd) || balls.some((b) => b.game > slot!.game);
        return cutShort ? { balls, totals, voided: true } : false;
      },
      { timeoutMs: OVER_WAIT_MS, intervalMs: 50, what: `over ${slot!.over} of innings ${slot!.innings} to finish` },
    );
    if (settled.voided) return 'void';

    const actual = bucketOfRuns(settled.totals.runs);
    const expected = BUCKETS.map((b) => pointsFor(b, actual));

    // The sockets are told their own result; nobody else's.
    for (const [i, s] of sockets.entries()) {
      const frame = await s.waitForFrame('prediction_result', () => true, 10_000);
      expect(frame.data.prediction, `fan ${i}`).toMatchObject({ id: placed[i]!.json.prediction.id, bucket: BUCKETS[i], points: expected[i], status: 'scored', actualRuns: settled.totals.runs });
    }
    await sleep(300);
    for (const [i, s] of sockets.entries()) {
      const results = s.ofType('prediction_result');
      expect(results, `fan ${i} gets exactly its own result`).toHaveLength(1);
    }
    expect(anonymous.ofType('prediction_result')).toHaveLength(0);
    const overFrame = await anonymous.waitForFrame('over', (d) => d.over.innings === slot!.innings && d.over.over === slot!.over, 10_000);
    expect(overFrame.data.over).toMatchObject({ runs: settled.totals.runs, bucket: actual, legalBalls: 6 });

    // The leaderboard row of each fan carries exactly the points they earned.
    for (const [i, f] of fans.entries()) {
      const row = await pollUntil(
        async () => {
          const res = await t.getJson(`/api/matches/${t.matchId}/leaderboard?limit=200`, f.token);
          const me = res.json.me;
          return me && me.scored === 1 ? me : false;
        },
        { timeoutMs: 10_000, intervalMs: 100, what: `the leaderboard row of fan ${i}` },
      );
      expect(row, `fan ${i} predicted ${BUCKETS[i]} for a ${actual} over (${settled.totals.runs} runs)`).toMatchObject({
        userId: f.user.id,
        points: expected[i],
        correct: expected[i] === 10 ? 1 : 0,
        near: expected[i] === 3 ? 1 : 0,
        scored: 1,
      });
      const mine = await t.getJson(`/api/matches/${t.matchId}/predictions/mine`, f.token);
      expect(mine.json.predictions[0]).toMatchObject({ status: 'scored', points: expected[i], actualRuns: settled.totals.runs, actualBucket: actual });
    }
    // The three fans cover every bucket, so between them they hold 10 once and 3 at least once.
    expect(expected.filter((p) => p === 10)).toHaveLength(1);
    expect(expected.filter((p) => p === 3).length).toBeGreaterThanOrEqual(1);
    return 'scored';
  } finally {
    [...sockets, anonymous].forEach((s) => s.terminate());
  }
}
