import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { buildCatchUpTemplate, CatchUpService, closedSpan } from '../../src/server/ai/catchup';
import { LlmRouter } from '../../src/server/ai/llm';
import { validateSummary } from '../../src/server/ai/validators';
import type { Db } from '../../src/server/db';
import { playGame } from '../../src/server/sim/simulate';
import { createTestDb, ensureMatch, insertDelivered, makeRouter, playDelivered, seedGame, silentLog, testConfig } from '../helpers/aiFixtures';
import { startFakeLlm, type FakeLlm } from '../helpers/fakeLlm';

describe('buildCatchUpTemplate', () => {
  it('states the real runs, wickets and rate of the span and passes its own validator', () => {
    for (let g = 1; g <= 60; g++) {
      const { balls } = playGame('cu', g);
      for (const upTo of [18, 40, 70, 130]) {
        const span = closedSpan(balls.slice(0, upTo), 20);
        if (!span) continue;
        const t = buildCatchUpTemplate(span);
        const runs = span.balls.reduce((n, b) => n + b.total, 0);
        const wickets = span.balls.filter((b) => b.wicket).length;
        const legal = span.balls.filter((b) => b.legal).length;
        expect(t.headline).toContain(`${runs}/${wickets}`);
        expect(t.points[0]).toContain(`${runs} runs`);
        expect(t.points[0]).toContain(`${((runs * 6) / legal).toFixed(1)} an over`);
        expect(t.points).toHaveLength(3);
        expect(new Set(t.points).size).toBe(3);
        expect(validateSummary(t.facts, { headline: t.headline, highlights: t.points }), t.points.join(' | ')).toEqual({ ok: true });
      }
    }
  });

  it('covers at most the last five closed overs and every closed over when fewer have been bowled', () => {
    const { balls } = playGame('cu-span', 1);
    const few = closedSpan(balls.slice(0, 20), 20)!;
    expect([few.fromOver, few.toOver]).toEqual([1, 3]);
    const many = closedSpan(balls.slice(0, 80), 20)!;
    expect(many.toOver - many.fromOver).toBe(4);
    expect(closedSpan(balls.slice(0, 5), 20)).toBeNull();
  });

  it('names the key wicket from the deliveries when a wicket fell', () => {
    const forced = { 7: 'wicket' } as const;
    const balls = playDelivered('cu-wk', 1, { maxBalls: 24, forced }).map((d) => d.ball);
    const out = balls[7]!;
    expect(out.wicket).toBe(true);
    const t = buildCatchUpTemplate(closedSpan(balls, 20)!);
    expect(t.points[1]).toContain(out.dismissal!.playerOut);
  });
});

describe('CatchUpService', () => {
  let db: Db;
  let fake: FakeLlm;
  let counter = 0;

  beforeAll(async () => {
    db = await createTestDb();
    fake = await startFakeLlm();
  });
  afterEach(() => {
    fake.setMode('echo-valid');
    fake.setReply(null);
    fake.reset();
  });
  afterAll(async () => {
    await fake.close();
    await db.close();
  });

  const service = (llm: LlmRouter | null, opts: { maxEntries?: number; timeoutMs?: number } = {}) =>
    new CatchUpService({ cfg: testConfig(), db, llm: llm ?? new LlmRouter([], silentLog()), log: silentLog() }, opts);

  it('is not ready before any ball and before the first over closes', async () => {
    const svc = service(null);
    const empty = `cu-empty${++counter}`;
    await ensureMatch(db, empty);
    expect(await svc.get(empty)).toMatchObject({ points: [], toOver: 0 });

    const early = `cu-early${++counter}`;
    await seedGame(db, early, 1, { maxBalls: 4 });
    const res = await svc.get(early);
    expect(res.points).toEqual([]);
    expect(res.game).toBe(1);
  });

  it('builds a template catch-up without an LLM, ending at the last closed over', async () => {
    const id = `cu-t${++counter}`;
    const delivered = await seedGame(db, id, 1, { maxBalls: 45 });
    const res = await service(null).get(id);
    const last = delivered.filter((d) => d.ball.legal)[41]!.ball;
    expect(res).toMatchObject({ game: 1, innings: 1, fromOver: 3, toOver: 7, source: 'template', lastSeq: last.seq });
    expect(res.points).toHaveLength(3);
    expect(res.score).toBe(`${last.score.runs}/${last.score.wickets} (${last.score.overs} ov)`);
  });

  it('uses the LLM rewrite when it stays inside the facts, with one call for a whole crowd', async () => {
    const id = `cu-l${++counter}`;
    await seedGame(db, id, 1, { maxBalls: 45 });
    const svc = service(makeRouter(fake.url));
    fake.setReply((req) => {
      const facts = JSON.parse(req.user.slice(req.user.indexOf('{'))) as { headline: string; highlights: string[] };
      return JSON.stringify({ headline: facts.headline, highlights: facts.highlights });
    });
    const all = await Promise.all(Array.from({ length: 25 }, () => svc.get(id)));
    expect(all.every((r) => r.source === 'llm')).toBe(true);
    await svc.get(id);
    expect(fake.requests).toHaveLength(1);
  });

  it('keeps the template when the LLM invents a number or a name', async () => {
    const id = `cu-h${++counter}`;
    await seedGame(db, id, 1, { maxBalls: 45 });
    fake.setReply(() => JSON.stringify({ headline: 'Kohli hits 245', highlights: ['Virat Kohli made 142 off 61', 'A record 100th win', 'The crowd went wild'] }));
    const svc = service(makeRouter(fake.url));
    const res = await svc.get(id);
    expect(res.source).toBe('template');
    expect(res.headline).not.toContain('Kohli');
    expect(svc.stats().rejected).not.toEqual({});
    // The rejected answer is cached too: no second call for the same over.
    await svc.get(id);
    expect(fake.requests).toHaveLength(1);
  });

  it('keeps the template when the LLM adds a scoring event that the facts do not state', async () => {
    const id = `cu-e${++counter}`;
    await seedGame(db, id, 1, { maxBalls: 45 });
    fake.setReply((req) => {
      const facts = JSON.parse(req.user.slice(req.user.indexOf('{'))) as { headline: string; highlights: string[] };
      return JSON.stringify({ headline: facts.headline, highlights: [`${facts.highlights[0]}, with boundaries flowing`, ...facts.highlights.slice(1)] });
    });
    const svc = service(makeRouter(fake.url));
    expect((await svc.get(id)).source).toBe('template');
    expect(svc.stats().rejected).toEqual({ event_not_in_facts: 1 });
  });

  it('keeps the template when the LLM is too slow', async () => {
    const id = `cu-s${++counter}`;
    await seedGame(db, id, 1, { maxBalls: 45 });
    fake.setMode('slow:600');
    const res = await service(makeRouter(fake.url), { timeoutMs: 100 }).get(id);
    expect(res.source).toBe('template');
    expect(res.points).toHaveLength(3);
  });

  it('is keyed by the last closed over: a new over makes a new catch-up and a new call', async () => {
    const id = `cu-k${++counter}`;
    const all = playDelivered(id, 1, { maxBalls: 60 });
    await ensureMatch(db, id);
    await insertDelivered(db, all.slice(0, 45));
    const svc = service(makeRouter(fake.url));
    const a = await svc.get(id);
    expect(a.toOver).toBe(7);
    await insertDelivered(db, all.slice(45, 58));
    const b = await svc.get(id);
    expect(b.toOver).toBeGreaterThan(a.toOver);
    expect(b.fromOver).toBe(b.toOver - 4);
    expect(fake.requests).toHaveLength(2);
    expect((await svc.get(id)).lastSeq).toBe(b.lastSeq);
    expect(fake.requests).toHaveLength(2);
  });

  it('bounds the cache', async () => {
    const svc = service(null, { maxEntries: 2 });
    for (let i = 0; i < 5; i++) {
      const id = `cu-b${++counter}`;
      await seedGame(db, id, 1, { maxBalls: 20 });
      await svc.get(id);
    }
    expect(svc.stats().cached).toBeLessThanOrEqual(2);
  });
});
