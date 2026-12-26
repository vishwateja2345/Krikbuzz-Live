// Contract checks for the match list and the balls API: sequencing, since semantics, cadence and a correct scoreboard.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { fetchBalls, openTarget, pollUntil, recomputeTally, scoreboardViolations, sleep, stripCommentary, type ContractTarget } from '../helpers/contract';
import { seqFault } from '../helpers/ws';

let t: ContractTarget;

beforeAll(async () => {
  t = await openTarget({ kind: 'cadence' });
});

afterAll(async () => {
  await t?.close();
});

describe('GET /api/matches', () => {
  it('lists the always-live "demo" match', async () => {
    const res = await t.getJson('/api/matches');
    expect(res.status).toBe(200);
    expect(Array.isArray(res.json.matches)).toBe(true);
    const demo = res.json.matches.find((m: { id: string }) => m.id === 'demo');
    expect(demo).toBeTruthy();
    expect(demo).toMatchObject({ status: 'live', lastSeq: expect.any(Number), title: expect.any(String) });
    expect(demo.lastSeq).toBeGreaterThan(0);
  });
});

describe('GET /api/matches/:id/balls', () => {
  it('since=0 returns every ball in ascending, gap-free seq order with the fields a client needs', async () => {
    const page = await fetchBalls(t, 0);
    expect(page.balls.length).toBeGreaterThan(5);
    expect(seqFault(page.balls.map((b) => b.seq))).toBeNull();
    expect(page.lastSeq).toBeGreaterThanOrEqual(page.balls.at(-1)!.seq);
    for (const b of page.balls) {
      expect(b.type).toBe('ball');
      expect(Number.isInteger(b.seq)).toBe(true);
      expect(Number.isInteger(b.over) && Number.isInteger(b.ball) && Number.isInteger(b.runs)).toBe(true);
      expect(typeof b.batter).toBe('string');
      expect(typeof b.bowler).toBe('string');
      expect(typeof b.wicket).toBe('boolean');
      expect(typeof b.ts).toBe('number');
      expect(b.score).toMatchObject({ runs: expect.any(Number), wickets: expect.any(Number), overs: expect.any(String), runRate: expect.any(Number) });
    }
    const stamps = page.balls.map((b) => b.ts);
    expect(stamps).toEqual([...stamps].sort((a, b) => a - b));
  });

  it('since=lastSeq-3 returns exactly the last three balls', async () => {
    for (let attempt = 0; attempt < 5; attempt++) {
      const lastSeq = (await fetchBalls(t, 0, t.matchId, 1)).lastSeq;
      const page = await fetchBalls(t, lastSeq - 3);
      if (page.lastSeq !== lastSeq) continue; // a ball was bowled between the two requests: look again
      expect(page.balls.map((b) => b.seq)).toEqual([lastSeq - 2, lastSeq - 1, lastSeq]);
      expect(page.hasMore).toBe(false);
      return;
    }
    throw new Error('the match kept moving between the two requests');
  });

  it('answers an empty list when the client is up to date or ahead', async () => {
    const lastSeq = (await fetchBalls(t, 0, t.matchId, 1)).lastSeq;
    const ahead = await fetchBalls(t, lastSeq + 1000);
    expect(ahead.balls).toEqual([]);
    const upToDate = await fetchBalls(t, lastSeq);
    expect(upToDate.balls.length).toBeLessThanOrEqual(1);
  });

  it('limit caps the page and hasMore says there is more', async () => {
    const page = await fetchBalls(t, 0, t.matchId, 5);
    expect(page.balls).toHaveLength(5);
    expect(page.hasMore).toBe(true);
    expect(page.balls[0]!.seq).toBeLessThan(page.lastSeq);
  });

  it('rejects a malformed since and an unknown match', async () => {
    for (const since of ['abc', '-1', '1.5', '99999999999']) {
      const res = await t.getJson(`/api/matches/${t.matchId}/balls?since=${since}`);
      expect(res.status, `since=${since}`).toBe(400);
    }
    expect((await t.getJson('/api/matches/no-such-match/balls?since=0')).status).toBe(404);
  });

  it('brings a new ball within 3 s and then at least one every 3 s', async () => {
    let seen = (await fetchBalls(t, 0, t.matchId, 1)).lastSeq;
    let previousAt = Date.now();
    const stamps: number[] = [];
    for (let i = 0; i < 3; i++) {
      const ball = await pollUntil(async () => (await fetchBalls(t, seen, t.matchId, 5)).balls[0], { timeoutMs: 3500, intervalMs: 50, what: `a ball after seq ${seen}` });
      const now = Date.now();
      expect(now - previousAt, `wait for ball ${ball.seq}`).toBeLessThan(3200);
      expect(ball.seq).toBe(seen + 1);
      stamps.push(ball.ts);
      seen = ball.seq;
      previousAt = now;
    }
    for (let i = 1; i < stamps.length; i++) expect(stamps[i]! - stamps[i - 1]!, 'gap between ball timestamps').toBeLessThan(3000);
  }, 20_000);
});

describe('scoreboard', () => {
  it('every ball carries the score a brute-force recomputation gives (runs, wickets, legal overs, run rate)', async () => {
    const summary = (await t.getJson('/api/matches')).json.matches.find((m: { id: string }) => m.id === t.matchId);
    const page = await fetchBalls(t, 0);
    expect(scoreboardViolations(page.balls, { oversPerInnings: summary.oversPerInnings })).toEqual([]);
  });

  it('wides and no-balls add runs but not legal balls, so overs only count legal deliveries', async () => {
    const page = await fetchBalls(t, 0);
    const innings = page.balls.filter((b) => b.game === page.balls.at(-1)!.game && b.innings === page.balls.at(-1)!.innings);
    const last = innings.at(-1)!;
    const legal = innings.filter((b) => b.extraType !== 'wide' && b.extraType !== 'noball').length;
    expect(last.score.legalBalls).toBe(legal);
    expect(last.score.overs).toBe(`${Math.floor(legal / 6)}.${legal % 6}`);
    expect(last.score.runRate).toBe(legal ? Math.round(((last.score.runs * 6) / legal) * 100) / 100 : 0);
  });

  it('the match list and the scorecard agree with the balls', async () => {
    const consistent = await pollUntil(
      async () => {
        const matches = await t.getJson('/api/matches');
        const demo = matches.json.matches.find((m: { id: string }) => m.id === t.matchId);
        const card = await t.getJson(`/api/matches/${t.matchId}/scorecard`);
        const page = await fetchBalls(t, 0);
        // The three reads are not atomic: only compare when they describe the same ball.
        if (!demo.score || demo.lastSeq !== card.json.lastSeq || page.lastSeq < demo.lastSeq) return false;
        return { demo, card: card.json, balls: page.balls };
      },
      { timeoutMs: 10_000, intervalMs: 100, what: 'a consistent read of the match list, scorecard and balls' },
    );
    const latest = consistent.balls.find((b) => b.seq === consistent.demo.lastSeq)!;
    expect(consistent.demo.score).toEqual(latest.score);
    expect(consistent.demo.game).toBe(latest.game);
    expect(consistent.demo.innings).toBe(latest.innings);
    for (const innings of consistent.card.innings as Array<{ innings: number; runs: number; wickets: number; legalBalls: number; overs: string; runRate: number }>) {
      const tally = recomputeTally(consistent.balls.filter((b) => b.seq <= consistent.card.lastSeq && b.game === consistent.card.game && b.innings === innings.innings));
      expect({ runs: innings.runs, wickets: innings.wickets, legalBalls: innings.legalBalls, overs: innings.overs, runRate: innings.runRate }).toEqual(tally);
    }
  });

  it('never rewrites a ball that was already delivered (only its commentary may be upgraded)', async () => {
    const first = await fetchBalls(t, 0, t.matchId, 40);
    await sleep(50);
    const second = await fetchBalls(t, 0, t.matchId, 40);
    expect(second.balls.map(stripCommentary)).toEqual(first.balls.map(stripCommentary));
  });
});
