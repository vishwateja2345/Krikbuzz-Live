// Contract checks for POST /api/matches/:id/simulate (admin only): a delivered ball reaches WebSocket clients at once,
// unknown ids create manual matches, forced events do what they say.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ADMIN_AVAILABLE, EXTERNAL_BASE_URL, fetchBalls, openTarget, scoreboardViolations, sleep, stripCommentary as strip, unique, type ContractTarget } from '../helpers/contract';
import { WsClient, seqFault } from '../helpers/ws';
import type { Ball } from '../../src/shared/types';

let t: ContractTarget;
let token: string;

beforeAll(async () => {
  t = await openTarget({ kind: 'cadence' });
  if (ADMIN_AVAILABLE) token = await t.adminToken();
});

afterAll(async () => {
  await t?.close();
});

const simulate = (matchId: string, body: Record<string, unknown>) => t.postJson(`/api/matches/${matchId}/simulate`, body, token);

describe.skipIf(!ADMIN_AVAILABLE)('simulate delivers balls', () => {
  it('a ball delivered over HTTP reaches every WebSocket client within 1 s, as the same object', async () => {
    const clients = await WsClient.connectMany(t.wsBase, 10);
    try {
      const sent = Date.now();
      const res = await simulate(t.matchId, { balls: 1, event: 'dot' });
      expect(res.status).toBe(200);
      expect(res.json.ok).toBe(true);
      expect(res.json.balls).toHaveLength(1);
      const ball: Ball = res.json.balls[0];
      expect(ball).toMatchObject({ type: 'ball', total: 0, wicket: false });
      for (const [i, c] of clients.entries()) {
        const frame = await c.waitForFrame<Ball>('ball', (d) => d.seq === ball.seq, 1500);
        expect(frame.wall - sent, `client ${i} (ms after the request)`).toBeLessThan(EXTERNAL_BASE_URL ? 2500 : 1000);
        expect(strip(frame.data)).toEqual(strip(ball));
      }
    } finally {
      clients.forEach((c) => c.terminate());
    }
  });

  it('keeps seq contiguous when admin balls are mixed into the live feed', async () => {
    const sock = await WsClient.connect(t.wsBase);
    try {
      await sock.waitForBalls(1, 10_000);
      await simulate(t.matchId, { balls: 1, event: 'dot' });
      await simulate(t.matchId, { balls: 1, event: 'dot' });
      await sock.waitForBalls(4, 15_000);
      expect(seqFault(sock.seqs)).toBeNull();
    } finally {
      sock.terminate();
    }
  }, 30_000);
});

describe.skipIf(!ADMIN_AVAILABLE)('an unknown match id creates a manual match', () => {
  it('creates it on first use, lists it, serves its balls and never ticks on its own', async () => {
    const id = `contract-${unique()}`;
    expect((await t.getJson(`/api/matches/${id}/balls`)).status).toBe(404);
    const res = await simulate(id, { balls: 2 });
    expect(res.status).toBe(200);
    expect(res.json.balls.map((b: Ball) => b.seq)).toEqual([1, 2]);
    const list = await t.getJson('/api/matches');
    expect(list.json.matches.find((m: { id: string }) => m.id === id)).toMatchObject({ id, mode: 'manual', lastSeq: 2 });
    const sock = await WsClient.connect(t.wsBase, { matchId: id, since: 0 });
    try {
      await sock.waitForBalls(2, 5000);
      expect(sock.seqs).toEqual([1, 2]);
      await sleep(2800);
      expect((await fetchBalls(t, 0, id)).lastSeq).toBe(2);
      expect(sock.seqs).toEqual([1, 2]);
    } finally {
      sock.terminate();
    }
  }, 20_000);

  it('does not create a match for an id that is not a valid slug', async () => {
    for (const id of ['Bad_ID', 'a', 'has space']) {
      const res = await simulate(encodeURIComponent(id), { balls: 1 });
      expect([400, 404], id).toContain(res.status);
    }
  });

  it('rejects an unknown event and an absurd number of balls', async () => {
    const id = `contract-${unique()}`;
    expect((await simulate(id, { event: 'teleport' })).status).toBe(400);
    expect((await simulate(id, { balls: 1000 })).status).toBe(400);
    expect((await t.getJson(`/api/matches/${id}/balls`)).status).toBe(404);
  });
});

describe.skipIf(!ADMIN_AVAILABLE)('forced events apply', () => {
  it('delivers exactly the event that was asked for, with a consistent scoreboard', async () => {
    const id = `contract-${unique()}`;
    const events = ['dot', 'single', 'two', 'three', 'four', 'six', 'wicket', 'wide', 'noball', 'bye', 'legbye'] as const;
    const delivered: Record<string, Ball> = {};
    let previousSeq = 0;
    for (const event of events) {
      const res = await simulate(id, { balls: 1, event });
      expect(res.status, event).toBe(200);
      const ball: Ball = res.json.balls[0];
      expect(ball.seq, event).toBe(previousSeq + 1);
      previousSeq = ball.seq;
      delivered[event] = ball;
    }
    expect(delivered.dot).toMatchObject({ runs: 0, extras: 0, total: 0, wicket: false, legal: true, isFour: false, isSix: false });
    expect(delivered.single).toMatchObject({ runs: 1, total: 1, wicket: false, legal: true });
    expect(delivered.two).toMatchObject({ runs: 2, total: 2, legal: true });
    expect(delivered.three).toMatchObject({ runs: 3, total: 3, legal: true });
    expect(delivered.four).toMatchObject({ runs: 4, total: 4, isFour: true, isSix: false });
    expect(delivered.six).toMatchObject({ runs: 6, total: 6, isSix: true, isFour: false });
    expect(delivered.wicket.wicket).toBe(true);
    expect(delivered.wicket.dismissal).toBeTruthy();
    expect(delivered.wicket.score.wickets).toBe(1);
    expect(delivered.wide).toMatchObject({ extraType: 'wide', legal: false, runs: 0, wicket: false });
    expect(delivered.wide.extras).toBeGreaterThanOrEqual(1);
    expect(delivered.wide.total).toBe(delivered.wide.extras);
    expect(delivered.noball).toMatchObject({ extraType: 'noball', legal: false, extras: 1, runs: 0, wicket: false });
    expect(delivered.bye).toMatchObject({ extraType: 'bye', legal: true, runs: 0 });
    expect(delivered.bye.extras).toBeGreaterThanOrEqual(1);
    expect(delivered.legbye).toMatchObject({ extraType: 'legbye', legal: true, runs: 0 });
    expect(delivered.legbye.extras).toBeGreaterThanOrEqual(1);

    // The ball after a no-ball is a free hit; overs only counted the legal balls.
    const next = await simulate(id, { balls: 1, event: 'dot' });
    expect(next.json.balls[0].freeHit).toBe(false); // the bye and leg bye were bowled after the no-ball, so the free hit was used up
    const page = await fetchBalls(t, 0, id);
    expect(scoreboardViolations(page.balls)).toEqual([]);
    const last = page.balls.at(-1)!;
    expect(last.score.legalBalls).toBe(page.balls.filter((b) => b.legal).length);
    expect(last.score.runs).toBe(page.balls.reduce((sum, b) => sum + b.total, 0));
  });

  it('delivers a whole over of sixes in one call and counts it as 36 runs in six legal balls', async () => {
    const id = `contract-${unique()}`;
    const res = await simulate(id, { balls: 6, event: 'six' });
    expect(res.status).toBe(200);
    expect(res.json.balls).toHaveLength(6);
    const last: Ball = res.json.balls.at(-1);
    expect(last.score).toMatchObject({ runs: 36, wickets: 0, legalBalls: 6, overs: '1.0', runRate: 36 });
    expect(res.json.balls.map((b: Ball) => `${b.over}.${b.ball}`)).toEqual(['0.1', '0.2', '0.3', '0.4', '0.5', '0.6']);
  });
});
