import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { extractJson, LlmRouter } from '../../src/server/ai/llm';
import { SummaryService } from '../../src/server/ai/summary';
import { buildTemplateSummary } from '../../src/server/ai/summaryTemplates';
import { validateSummary } from '../../src/server/ai/validators';
import type { Db } from '../../src/server/db';
import type { ForcedEvent } from '../../src/server/sim/engine';
import { playGame } from '../../src/server/sim/simulate';
import type { InningsSummaryDTO } from '../../src/shared/types';
import { collectPublish, createTestDb, lastOfInnings, makeRouter, playDelivered, seedGame, silentLog, testConfig } from '../helpers/aiFixtures';
import { startFakeLlm, type FakeLlm, type FakeLlmMode } from '../helpers/fakeLlm';

const TEAM_CODE = /^[A-Z]{3}$/;

describe('buildTemplateSummary (deterministic)', () => {
  it('always yields a headline and exactly three distinct, non-empty highlights that pass their own validator', () => {
    let checked = 0;
    for (let g = 1; g <= 150; g++) {
      const { balls } = playGame('tpl', g);
      for (const innings of [1, 2]) {
        const s = buildTemplateSummary(balls, innings);
        checked++;
        expect(s.highlights, `game ${g} innings ${innings}`).toHaveLength(3);
        expect(new Set(s.highlights).size).toBe(3);
        for (const h of s.highlights) {
          expect(h.trim().length).toBeGreaterThan(5);
          expect(h.length).toBeLessThanOrEqual(200);
          expect(h).not.toMatch(/undefined|NaN|null/);
        }
        expect(s.headline.length).toBeGreaterThan(5);
        expect(s.headline.length).toBeLessThanOrEqual(120);
        expect(s.battingTeam).toMatch(TEAM_CODE);
        expect(s.score).toMatch(/^\d+\/\d+ \(\d+\.\d ov\)$/);
        expect(s.kinds).toHaveLength(3);
        const verdict = validateSummary(s.facts, { headline: s.headline, highlights: s.highlights });
        expect(verdict, `${s.headline} | ${s.highlights.join(' | ')}`).toEqual({ ok: true });
      }
    }
    expect(checked).toBe(300);
  });

  it('writes "MUM post 164/6 in 20 overs" style headlines for the first innings', () => {
    for (let g = 1; g <= 60; g++) {
      const { balls } = playGame('head', g);
      const inn1 = buildTemplateSummary(balls, 1);
      expect(inn1.headline).toMatch(/^[A-Z]{3} (post \d+\/\d+ in \d+(\.\d)? overs?|all out for \d+ in \d+(\.\d)? overs?)$/);
      const inn2 = buildTemplateSummary(balls, 2);
      expect(inn2.headline).toMatch(
        /^[A-Z]{3} (chase down \d+ with \d+ balls? to spare|chase down \d+ on the last ball|fall short on \d+\/\d+ chasing \d+|bowled out for \d+ chasing \d+|tie it on \d+ chasing \d+)$/,
      );
    }
  });

  describe('a scripted two-over game: 48 in the first innings, then a chase of 49 in 9 balls', () => {
    const forced: Record<number, ForcedEvent> = {};
    for (let i = 0; i < 12; i++) forced[i] = 'four';
    for (let i = 12; i < 21; i++) forced[i] = 'six';
    const balls = playDelivered('script', 2, { oversPerInnings: 2, forced }).map((d) => d.ball);

    it('first innings', () => {
      const s = buildTemplateSummary(balls, 1, 2);
      const team = balls[0]!.battingTeam;
      expect(s.headline).toBe(`${team} post 48/0 in 2 overs`);
      expect(s.score).toBe('48/0 (2.0 ov)');
      expect(s.highlights.join(' | ')).toMatch(/top-scored with \d+ not out off \d+ balls/);
      expect(s.highlights.join(' | ')).toMatch(/unbroken stand of \d+/);
    });

    it('second innings: the chase story and the result text come first', () => {
      const s = buildTemplateSummary(balls, 2, 2);
      const team = balls[20]!.battingTeam;
      expect(s.headline).toBe(`${team} chase down 49 with 3 balls to spare`);
      expect(s.highlights[0]).toBe(`${team} chased down the target of 49 for the loss of 0 wickets, with 3 balls to spare`);
      expect(s.highlights[1]).toMatch(/^Result: .* won by 10 wickets \(3 balls left\)$/);
      expect(s.kinds.slice(0, 2)).toEqual(['chase', 'result']);
      expect(s.highlights[2].length).toBeGreaterThan(10);
    });
  });

  it('reports a collapse of three or more wickets inside four overs', () => {
    const forced: Record<number, ForcedEvent> = { 40: 'wicket', 41: 'wicket', 43: 'wicket', 44: 'wicket' };
    const balls = playDelivered('collapse', 4, { forced, maxBalls: 120 }).map((d) => d.ball);
    const s = buildTemplateSummary(balls, 1);
    expect(s.kinds).toContain('collapse');
    expect(s.highlights.find((h) => h.includes(' lost '))).toMatch(/lost [3-9] wickets for \d+ runs? in \d+(\.\d)? overs?, from \d+\/\d+ to \d+\/\d+/);
  });

  it('reports the finishing burst in the last five overs', () => {
    const forced: Record<number, ForcedEvent> = {};
    for (let i = 0; i < 120; i++) forced[i] = i >= 90 && i < 110 ? 'six' : 'single';
    const balls = playDelivered('burst', 6, { forced, maxBalls: 120 }).map((d) => d.ball);
    const team = balls[0]!.battingTeam;
    const s = buildTemplateSummary(balls, 1);
    expect(s.headline).toBe(`${team} post 220/0 in 20 overs`);
    expect(s.highlights).toContain(`${team} scored 130 in overs 16 to 20`);
    expect(s.kinds).toContain('death_burst');
    expect(s.kinds).not.toContain('best_over');
  });

  it('survives degenerate input without throwing', () => {
    const { balls } = playGame('deg', 1);
    const s0 = buildTemplateSummary([], 1);
    expect(s0.highlights).toHaveLength(3);
    expect(s0.highlights.every((h) => h.length > 0)).toBe(true);
    const s1 = buildTemplateSummary([balls[0]!], 1);
    expect(s1.highlights).toHaveLength(3);
    const s2 = buildTemplateSummary(balls, 2, 20, balls.at(-1));
    expect(s2.highlights).toHaveLength(3);
    const s3 = buildTemplateSummary(balls.filter((b) => b.innings === 1), 2, 20, balls.at(-1));
    expect(s3.highlights).toHaveLength(3);
  });
});

describe('SummaryService', () => {
  let db: Db;
  let fake: FakeLlm;
  let counter = 0;

  beforeAll(async () => {
    db = await createTestDb();
    fake = await startFakeLlm();
  });
  afterEach(() => {
    fake.setReply(null);
    fake.reset();
  });
  afterAll(async () => {
    await fake.close();
    await db.close();
  });

  async function setup(o: { mode?: FakeLlmMode; llm?: LlmRouter; publishFails?: boolean; retainGames?: number; timeoutMs?: number; db?: Db } = {}) {
    fake.setMode(o.mode ?? 'echo-valid');
    const matchId = `sm${++counter}`;
    const delivered = await seedGame(db, matchId, 1);
    const collected = collectPublish(o.publishFails ? { failWith: new Error('bus down') } : {});
    const llm = o.llm ?? makeRouter(fake.url);
    const svc = new SummaryService({ cfg: testConfig({ retainGames: o.retainGames }), db: o.db ?? db, llm, log: silentLog(), publish: collected.publish }, { timeoutMs: o.timeoutMs });
    return { matchId, delivered, svc, events: collected.events, llm };
  }

  const summaries = (events: Array<{ event: { type: string } }>) => events.filter((e) => e.event.type === 'innings_summary');

  it('without an LLM it stores, publishes and lists a template summary with exactly three highlights', async () => {
    const { matchId, delivered, svc, events } = await setup({ llm: new LlmRouter([], silentLog()) });
    const end1 = lastOfInnings(delivered, 1);
    await svc.onInningsEnd(end1);

    const list = await svc.list(matchId);
    expect(list).toHaveLength(1);
    const s = list[0]!;
    expect(s).toMatchObject({ matchId, game: 1, innings: 1, source: 'template', battingTeam: end1.ball.battingTeam });
    expect(s.highlights).toHaveLength(3);
    expect(s.highlights.every((h) => h.trim().length > 0)).toBe(true);
    expect(s.headline).toMatch(/post|all out/);
    expect(s.score).toBe(`${end1.ball.score.runs}/${end1.ball.score.wickets} (${end1.ball.score.overs} ov)`);
    expect(s.ts).toBeGreaterThan(1_600_000_000_000);

    expect(fake.requests).toHaveLength(0);
    expect(summaries(events)).toHaveLength(1);
    expect(events[0]).toMatchObject({ matchId, event: { type: 'innings_summary', matchId, summary: s } });

    const { rows } = await db.query<{ summary: InningsSummaryDTO; source: string }>('select summary, source from innings_summaries where match_id = $1', [matchId]);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.source).toBe('template');
    expect(rows[0]!.summary.highlights).toHaveLength(3);
  });

  it('summarises both innings; the second one tells the chase and gives the result', async () => {
    const { matchId, delivered, svc, events } = await setup({ llm: new LlmRouter([], silentLog()) });
    await svc.onInningsEnd(lastOfInnings(delivered, 1));
    await svc.onInningsEnd(lastOfInnings(delivered, 2));

    const list = await svc.list(matchId);
    expect(list.map((s) => s.innings)).toEqual([1, 2]);
    expect(list.every((s) => s.highlights.length === 3)).toBe(true);
    const final = delivered.at(-1)!.ball;
    expect(list[1]!.highlights.some((h) => h.startsWith('Result: ') && h.includes(final.result!))).toBe(true);
    expect(list[1]!.headline).toMatch(/chase down|fall short|bowled out|tie it/);
    expect(summaries(events)).toHaveLength(2);
  });

  it('an LLM rewrite that stays inside the facts is used (source llm) and asks for JSON mode', async () => {
    const { matchId, delivered, svc, events } = await setup();
    await svc.onInningsEnd(lastOfInnings(delivered, 1));

    expect(fake.requests).toHaveLength(1);
    const req = fake.calls[0]!;
    expect(req.body.response_format?.json_schema?.name).toBe('innings_summary');
    expect(req.body.temperature).toBeLessThanOrEqual(0.5);
    expect(req.system).toMatch(/exactly 3 highlights/);
    const facts = extractJson(req.user) as { highlights: string[]; headline: string };
    expect(facts.highlights).toHaveLength(3);

    const [s] = await svc.list(matchId);
    expect(s!.source).toBe('llm');
    expect(s!.highlights).toEqual(facts.highlights);
    expect(s!.headline).toBe(facts.headline);
    expect(summaries(events)).toHaveLength(1);
    expect((summaries(events)[0]!.event as unknown as { summary: InningsSummaryDTO }).summary.source).toBe('llm');
  });

  it('a fenced reply is accepted too', async () => {
    const { matchId, delivered, svc } = await setup({ mode: 'fenced' });
    await svc.onInningsEnd(lastOfInnings(delivered, 1));
    expect((await svc.list(matchId))[0]!.source).toBe('llm');
  });

  it.each<[string, FakeLlmMode]>([
    ['hallucinated facts', 'hallucinate'],
    ['a non-JSON answer', 'garbage'],
    ['a 429', 'status:429'],
    ['a 500', 'status:500'],
  ])('falls back to the template on %s', async (_name, mode) => {
    const { matchId, delivered, svc, events } = await setup({ mode });
    const tpl = buildTemplateSummary(delivered.map((d) => d.ball), 1, 20);
    await svc.onInningsEnd(lastOfInnings(delivered, 1));

    const [s] = await svc.list(matchId);
    expect(fake.requests.length).toBeGreaterThanOrEqual(1);
    expect(s).toMatchObject({ source: 'template', headline: tpl.headline });
    expect(s!.highlights).toEqual(tpl.highlights);
    expect(summaries(events)).toHaveLength(1);
  });

  it.each<[string, (facts: { headline: string; highlights: string[] }) => unknown]>([
    ['two highlights', (f) => ({ headline: f.headline, highlights: f.highlights.slice(0, 2) })],
    ['four highlights', (f) => ({ headline: f.headline, highlights: [...f.highlights, 'One more highlight.'] })],
    ['an invented number', (f) => ({ headline: f.headline, highlights: [f.highlights[0] + ' That is 987 runs.', f.highlights[1], f.highlights[2]] })],
    ['an invented name', (f) => ({ headline: f.headline, highlights: [f.highlights[0], f.highlights[1], 'Virat Kohli watched from the stands.'] })],
    ['a missing headline', (f) => ({ highlights: f.highlights })],
    ['an over-long highlight', (f) => ({ headline: f.headline, highlights: [f.highlights[0] + ' ' + 'x'.repeat(250), f.highlights[1], f.highlights[2]] })],
  ])('keeps the template when the model returns %s', async (_name, make) => {
    const { matchId, delivered, svc } = await setup();
    fake.setReply((req) => JSON.stringify(make(extractJson(req.user) as { headline: string; highlights: string[] })));
    await svc.onInningsEnd(lastOfInnings(delivered, 1));
    const [s] = await svc.list(matchId);
    expect(s!.source).toBe('template');
    expect(s!.highlights).toHaveLength(3);
  });

  it('does not wait longer than the timeout for a slow model', async () => {
    const { matchId, delivered, svc } = await setup({ mode: 'slow:800', timeoutMs: 150 });
    const t0 = Date.now();
    await svc.onInningsEnd(lastOfInnings(delivered, 1));
    expect(Date.now() - t0).toBeLessThan(700);
    expect((await svc.list(matchId))[0]!.source).toBe('template');
  });

  it('skips the LLM entirely when the router cannot serve a summary right now', async () => {
    const { matchId, delivered, svc } = await setup({ llm: makeRouter(fake.url, { rpm: 0 }) });
    await svc.onInningsEnd(lastOfInnings(delivered, 1));
    expect(fake.requests).toHaveLength(0);
    expect((await svc.list(matchId))[0]!.source).toBe('template');
  });

  it('is idempotent: summarising the same innings twice keeps one row', async () => {
    const { matchId, delivered, svc } = await setup({ llm: new LlmRouter([], silentLog()) });
    const end = lastOfInnings(delivered, 1);
    await svc.onInningsEnd(end);
    await svc.onInningsEnd(end);
    expect(await svc.list(matchId)).toHaveLength(1);
    const { rows } = await db.query('select 1 from innings_summaries where match_id = $1', [matchId]);
    expect(rows).toHaveLength(1);
  });

  it('list() defaults to the latest game that has summaries and can be asked for another game', async () => {
    const { matchId, delivered, svc } = await setup({ llm: new LlmRouter([], silentLog()) });
    const second = await seedGame(db, matchId, 2, { startSeq: delivered.length + 1 });
    await svc.onInningsEnd(lastOfInnings(delivered, 1));
    await svc.onInningsEnd(lastOfInnings(delivered, 2));
    expect((await svc.list(matchId)).map((s) => [s.game, s.innings])).toEqual([[1, 1], [1, 2]]);
    await svc.onInningsEnd(lastOfInnings(second, 1));
    expect((await svc.list(matchId)).map((s) => [s.game, s.innings])).toEqual([[2, 1]]);
    expect((await svc.list(matchId, 1)).map((s) => [s.game, s.innings])).toEqual([[1, 1], [1, 2]]);
    expect(await svc.list(matchId, 7)).toEqual([]);
    expect(await svc.list('no-such-match')).toEqual([]);
  });

  it('keeps summaries of the last retainGames games only', async () => {
    const { matchId, delivered, svc } = await setup({ llm: new LlmRouter([], silentLog()), retainGames: 2 });
    const g2 = await seedGame(db, matchId, 2, { startSeq: delivered.length + 1 });
    const g3 = await seedGame(db, matchId, 3, { startSeq: delivered.length + g2.length + 1 });
    await svc.onInningsEnd(lastOfInnings(delivered, 1));
    await svc.onInningsEnd(lastOfInnings(g2, 1));
    expect((await svc.list(matchId, 1)).length).toBe(1);
    await svc.onInningsEnd(lastOfInnings(g3, 1));
    expect(await svc.list(matchId, 1)).toEqual([]);
    expect((await svc.list(matchId, 2)).length).toBe(1);
    expect((await svc.list(matchId, 3)).length).toBe(1);
  });

  it('falls back to the delivered ball when the stored balls are gone', async () => {
    const { delivered, svc } = await setup({ llm: new LlmRouter([], silentLog()) });
    const orphan = lastOfInnings(delivered, 1);
    const empty = { ...orphan, ball: { ...orphan.ball, matchId: 'sm-orphan' } };
    await svc.onInningsEnd(empty);
    const [s] = await svc.list('sm-orphan');
    expect(s!.highlights).toHaveLength(3);
    expect(s!.highlights.every((h) => h.length > 0)).toBe(true);
    expect(s!.battingTeam).toBe(orphan.ball.battingTeam);
  });

  it('never throws: a failing database is counted, a failing publish still leaves the stored summary', async () => {
    const flaky: Db = { ...db, query: (text: string, params?: unknown[]) => (/innings_summaries/.test(text) ? Promise.reject(new Error('db down')) : db.query(text, params)) };
    const broken = await setup({ llm: new LlmRouter([], silentLog()), db: flaky });
    await expect(broken.svc.onInningsEnd(lastOfInnings(broken.delivered, 1))).resolves.toBeUndefined();
    expect(broken.events).toHaveLength(0);
    expect(broken.svc.stats()).toMatchObject({ generated: 0, errors: 1 });

    const noBus = await setup({ llm: new LlmRouter([], silentLog()), publishFails: true });
    await expect(noBus.svc.onInningsEnd(lastOfInnings(noBus.delivered, 1))).resolves.toBeUndefined();
    expect((await noBus.svc.list(noBus.matchId))).toHaveLength(1);
    expect(noBus.svc.stats()).toMatchObject({ generated: 1, errors: 1 });
  });
});
