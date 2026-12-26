// Commentary: a template line travels with every ball at once; the LLM line follows as a separate frame, only when it is
// grounded in the ball, and a slow or failing LLM never slows the feed.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { fetchBalls, pollUntil } from '../helpers/contract';
import { startFakeLlm, type FakeLlm } from '../helpers/fakeLlm';
import { createManualMatch, simulateBalls, startTestServer, type TestServer } from '../helpers/server';
import { WsClient } from '../helpers/ws';
import type { Ball } from '../../src/shared/types';

describe('commentary upgrade flow (a manual match, batches of three)', () => {
  let fake: FakeLlm;
  let srv: TestServer;

  beforeAll(async () => {
    fake = await startFakeLlm();
    srv = await startTestServer({ simEnabled: false, aiProviders: { url: fake.url }, env: { AI_COMMENTARY_BATCH: '3' } });
  });

  afterAll(async () => {
    await srv?.stop();
    await fake?.close();
  });

  const stats = () => srv.ctx.commentary.stats() as { upgraded: number; templateKept: number; rejected: Record<string, number>; batches: number };

  it('sends the template line with the ball, then an "llm" commentary frame, and stores the llm line', async () => {
    const id = await createManualMatch(srv, 2);
    const sock = await WsClient.connect(srv.wsBase, { matchId: id });
    try {
      const delivered = await simulateBalls(srv, id, { balls: 3, event: 'single' });
      expect(delivered.map((b) => b.commentarySource)).toEqual(['template', 'template', 'template']);
      await sock.waitForBalls(3, 5000);
      for (const b of sock.balls) {
        expect(b.commentarySource).toBe('template');
        expect(b.commentary).toEqual(expect.any(String));
        expect(b.commentary!.length).toBeGreaterThan(5);
      }

      const upgrades = await Promise.all(delivered.map((b) => sock.waitForFrame('commentary', (d) => d.seq === b.seq, 10_000)));
      for (const [i, frame] of upgrades.entries()) {
        expect(frame.data).toMatchObject({ type: 'commentary', matchId: id, seq: delivered[i]!.seq, source: 'llm' });
        expect(frame.data.text.length).toBeGreaterThan(5);
        // The ball always arrives before the line that upgrades it.
        const ballIndex = sock.frames.findIndex((f) => f.data.type === 'ball' && f.data.seq === delivered[i]!.seq);
        expect(ballIndex).toBeGreaterThanOrEqual(0);
        expect(ballIndex).toBeLessThan(sock.frames.indexOf(frame));
      }

      // REST, a replaying client and the snapshot all show the upgraded line.
      const rest = (await fetchBalls(srv, 0, id)).balls;
      const replay = await WsClient.connect(srv.wsBase, { matchId: id, since: 0 });
      try {
        await replay.waitForBalls(3, 5000);
        const snapshot = (await srv.getJson(`/api/matches/${id}/snapshot`)).json.balls as Ball[];
        for (const [i, frame] of upgrades.entries()) {
          for (const view of [rest, replay.balls, snapshot]) {
            const ball = view.find((b) => b.seq === delivered[i]!.seq)!;
            expect(ball.commentarySource).toBe('llm');
            expect(ball.commentary).toBe(frame.data.text);
          }
        }
      } finally {
        replay.terminate();
      }
      const { rows } = await srv.ctx.db.query<{ commentary_source: string }>('select commentary_source from balls where match_id = $1 order by seq', [id]);
      expect(rows.map((r) => r.commentary_source)).toEqual(['llm', 'llm', 'llm']);

      const ready = (await srv.getJson('/api/ready')).json;
      expect(ready.ai.providers[0]).toMatchObject({ id: 'custom', ok: expect.any(Number) });
      expect(ready.ai.commentary.upgraded).toBeGreaterThanOrEqual(3);
    } finally {
      sock.terminate();
    }
  });

  it('asks the model only for facts of the ball: no fan text, no other match', async () => {
    const call = fake.calls.find((c) => /live commentator/i.test(c.system))!;
    expect(call).toBeTruthy();
    expect(call.body.response_format?.json_schema?.name).toBe('commentary');
    expect(call.headers.authorization).toBe('Bearer test-key');
    expect(call.user).toContain('"seq"');
  });

  it('accepts a JSON answer wrapped in a code fence and chatter', async () => {
    fake.setMode('fenced');
    const id = await createManualMatch(srv, 2);
    const sock = await WsClient.connect(srv.wsBase, { matchId: id });
    try {
      const delivered = await simulateBalls(srv, id, { balls: 3, event: 'dot' });
      await Promise.all(delivered.map((b) => sock.waitForFrame('commentary', (d) => d.seq === b.seq, 15_000)));
    } finally {
      fake.setMode('echo-valid');
      sock.terminate();
    }
  });

  it('keeps the template line when the model invents facts, and says nothing about it', async () => {
    fake.setMode('hallucinate');
    fake.reset();
    const before = stats().templateKept;
    const id = await createManualMatch(srv, 2);
    const sock = await WsClient.connect(srv.wsBase, { matchId: id });
    try {
      const delivered = await simulateBalls(srv, id, { balls: 3, event: 'four' });
      await pollUntil(() => stats().templateKept >= before + 3, { timeoutMs: 15_000, intervalMs: 50, what: 'the hallucinated lines to be rejected' });
      expect(fake.calls.length).toBeGreaterThanOrEqual(1);
      expect(Object.keys(stats().rejected).length).toBeGreaterThan(0);
      expect(sock.ofType('commentary')).toHaveLength(0);
      const rest = (await fetchBalls(srv, 0, id)).balls;
      expect(rest.map((b) => b.commentarySource)).toEqual(['template', 'template', 'template']);
      expect(rest.map((b) => b.commentary)).toEqual(delivered.map((b) => b.commentary));
    } finally {
      fake.setMode('echo-valid');
      sock.terminate();
    }
  });

  it('upgrades the grounded lines of a mixed answer and keeps the template for the rest', async () => {
    fake.setMode('mixed');
    const id = await createManualMatch(srv, 2);
    const sock = await WsClient.connect(srv.wsBase, { matchId: id });
    try {
      const delivered = await simulateBalls(srv, id, { balls: 3, event: 'single' });
      // Lines 0 and 2 are echoes of the facts, line 1 is invented.
      await sock.waitForFrame('commentary', (d) => d.seq === delivered[2]!.seq, 15_000);
      expect(sock.ofType('commentary').map((f) => f.data.seq).sort()).toEqual([delivered[0]!.seq, delivered[2]!.seq]);
      const rest = (await fetchBalls(srv, 0, id)).balls;
      expect(rest.map((b) => b.commentarySource)).toEqual(['llm', 'template', 'llm']);
    } finally {
      fake.setMode('echo-valid');
      sock.terminate();
    }
  });
});

describe('a slow or failing model never slows the feed (demo match, a ball every 40 ms)', () => {
  let fake: FakeLlm;
  let srv: TestServer;

  beforeAll(async () => {
    fake = await startFakeLlm();
    srv = await startTestServer({ simIntervalMs: 40, aiProviders: { url: fake.url }, env: { AI_COMMENTARY_BATCH: '3' } });
  });

  afterAll(async () => {
    await srv?.stop();
    await fake?.close();
  });

  /** The slowest gap between two consecutive live balls over `count` balls, in ms. */
  async function worstGap(count: number): Promise<number> {
    const sock = await WsClient.connect(srv.wsBase);
    try {
      await sock.waitForBalls(count, 20_000);
      const frames = sock.ballFrames;
      let worst = 0;
      for (let i = 1; i < frames.length; i++) worst = Math.max(worst, frames[i]!.t - frames[i - 1]!.t);
      return worst;
    } finally {
      sock.terminate();
    }
  }

  it('keeps the cadence while every model call takes 3 seconds', async () => {
    fake.setMode('slow:3000');
    const worst = await worstGap(40);
    expect(fake.calls.length, 'the model was being used while the cadence was measured').toBeGreaterThanOrEqual(1);
    expect(worst).toBeLessThan(1000);
  });

  it('keeps the cadence while the provider answers 429, and counts the rate limit', async () => {
    fake.setMode('status:429');
    fake.reset();
    const worst = await worstGap(40);
    expect(worst).toBeLessThan(1000);
    await pollUntil(() => fake.calls.length >= 1, { timeoutMs: 10_000, what: 'a call to the failing provider' });
    expect(srv.ctx.llm.stats()[0]!.rateLimited).toBeGreaterThanOrEqual(1);
  });

  it('keeps the cadence while the provider answers 500, and the balls keep their template line', async () => {
    fake.setMode('status:500');
    fake.reset();
    const worst = await worstGap(40);
    expect(worst).toBeLessThan(1000);
    const page = await fetchBalls(srv, 0, 'demo', 40);
    expect(page.balls.length).toBeGreaterThan(0);
    for (const b of page.balls) expect(b.commentary).toEqual(expect.any(String));
  });
});

describe('model commentary is spent on an audience (a manual match, batches of three)', () => {
  let fake: FakeLlm;
  let srv: TestServer;

  beforeAll(async () => {
    fake = await startFakeLlm();
    srv = await startTestServer({ simEnabled: false, aiProviders: { url: fake.url }, env: { AI_COMMENTARY_BATCH: '3' } });
  });

  afterAll(async () => {
    await srv?.stop();
    await fake?.close();
  });

  it('makes no model call while nobody looks, then upgrades the recent balls once someone opens the match', async () => {
    const id = await createManualMatch(srv, 2);
    fake.reset();
    const delivered = await simulateBalls(srv, id, { balls: 6, event: 'single' });
    expect(delivered.map((b) => b.commentarySource)).toEqual(Array(6).fill('template'));
    await new Promise((r) => setTimeout(r, 800));
    expect(fake.calls.length, 'the model was used with nobody watching').toBe(0);

    // Opening the match is the signal: the balls already played get their model line.
    await srv.getJson(`/api/matches/${id}/snapshot`);
    const upgraded = await pollUntil(
      async () => {
        const { balls } = await fetchBalls(srv, 0, id);
        return balls.length === 6 && balls.every((b) => b.commentarySource === 'llm') ? balls : false;
      },
      { timeoutMs: 10_000, what: 'the six balls to get their model line' },
    );
    expect(upgraded).toHaveLength(6);
    expect(fake.calls.length).toBeGreaterThanOrEqual(2);
  });

  it('keeps upgrading new balls while a client stays connected', async () => {
    const id = await createManualMatch(srv, 2);
    const sock = await WsClient.connect(srv.wsBase, { matchId: id });
    try {
      const delivered = await simulateBalls(srv, id, { balls: 3, event: 'four' });
      const frames = await Promise.all(delivered.map((b) => sock.waitForFrame('commentary', (d) => d.seq === b.seq, 10_000)));
      for (const f of frames) expect(f.data).toMatchObject({ type: 'commentary', matchId: id, source: 'llm' });
    } finally {
      sock.terminate();
    }
  });
});
