import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { ServerEvent } from '../../src/shared/types';
import { CommentaryService, type CommentaryOptions } from '../../src/server/ai/commentary';
import type { Publish } from '../../src/server/ai/contracts';
import { extractJson, LlmRouter } from '../../src/server/ai/llm';
import type { DeliveryFacts } from '../../src/server/ai/prompts';
import type { Db } from '../../src/server/db';
import type { DeliveredBall } from '../../src/server/services/matches';
import type { ForcedEvent } from '../../src/server/sim/engine';
import { collectPublish, createTestDb, makeRouter, seedGame, silentLog, sleep, testConfig, waitFor } from '../helpers/aiFixtures';
import { startFakeLlm, type FakeLlm, type FakeLlmMode, type FakeLlmRequest } from '../helpers/fakeLlm';

const FAST: CommentaryOptions = { holdMs: 40, pollMs: 25, minGapMs: 0, backoffBaseMs: 60, backoffMaxMs: 300, stopGraceMs: 100 };

let db: Db;
let fake: FakeLlm;
let counter = 0;
const services: CommentaryService[] = [];

beforeAll(async () => {
  db = await createTestDb();
  fake = await startFakeLlm();
});

afterEach(async () => {
  await Promise.all(services.splice(0).map((s) => s.stop()));
});

afterAll(async () => {
  await fake.close();
  await db.close();
});

interface SetupOptions {
  batch?: number;
  mode?: FakeLlmMode;
  balls?: number;
  startSeq?: number;
  forced?: Record<number, ForcedEvent>;
  llm?: LlmRouter;
  commentary?: boolean;
  service?: CommentaryOptions;
  publish?: Publish;
  db?: Db;
  start?: boolean;
}

async function setup(o: SetupOptions = {}) {
  fake.reset();
  fake.setReply(null);
  fake.setMode(o.mode ?? 'echo-valid');
  const matchId = `cm${++counter}`;
  const delivered = await seedGame(db, matchId, 1, { maxBalls: o.balls ?? 24, startSeq: o.startSeq, forced: o.forced });
  const llm = o.llm ?? makeRouter(fake.url);
  const cfg = testConfig({ batch: o.batch ?? 4, commentary: o.commentary });
  const collected = collectPublish();
  const svc = new CommentaryService({ cfg, db: o.db ?? db, llm, log: silentLog(), publish: o.publish ?? collected.publish }, { ...FAST, ...o.service });
  services.push(svc);
  if (o.start !== false) svc.start();
  return { matchId, delivered, svc, events: collected.events, llm, cfg };
}

async function rowsOf(matchId: string) {
  const { rows } = await db.query<{ seq: number; commentary: string; commentary_source: string | null }>(
    'select seq, commentary, commentary_source from balls where match_id = $1 order by seq',
    [matchId],
  );
  return rows;
}

type CommentaryEvent = Extract<ServerEvent, { type: 'commentary' }>;
const commentaryEvents = (events: Array<{ event: ServerEvent }>): CommentaryEvent[] => events.map((e) => e.event).filter((e): e is CommentaryEvent => e.type === 'commentary');
const factsOf = (r: FakeLlmRequest): DeliveryFacts[] => extractJson(r.user) as DeliveryFacts[];
const seqsOf = (r: FakeLlmRequest): number[] => factsOf(r).map((f) => f.seq);

describe('CommentaryService: LLM upgrades of template lines', () => {
  it('upgrades balls in micro-batches of cfg.ai.commentaryBatch, stores and publishes them in seq order', async () => {
    const { matchId, delivered, svc, events } = await setup({ batch: 4, balls: 12 });
    for (const d of delivered) svc.enqueue(d);
    await waitFor(() => events.length === 12);

    expect(fake.calls.map(seqsOf)).toEqual([
      [1, 2, 3, 4],
      [5, 6, 7, 8],
      [9, 10, 11, 12],
    ]);
    const published = commentaryEvents(events);
    expect(published.map((e) => e.seq)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
    expect(published.every((e) => e.source === 'llm' && e.matchId === matchId)).toBe(true);

    const rows = await rowsOf(matchId);
    expect(rows).toHaveLength(12);
    rows.forEach((r, i) => {
      expect(r.commentary_source).toBe('llm');
      expect(r.commentary).toBe(published[i]!.text);
      expect(r.commentary).not.toBe(delivered[i]!.ball.commentary);
    });
    expect(svc.stats()).toMatchObject({ enabled: true, queueDepth: 0, batches: 3, upgraded: 12, templateKept: 0, errors: 0, lastError: null });
    expect(svc.stats().rejected).toEqual({});
  });

  it('exposes the stats shape the lead reports', async () => {
    const { svc } = await setup();
    const s = svc.stats();
    expect(Object.keys(s)).toEqual(expect.arrayContaining(['enabled', 'queueDepth', 'batches', 'upgraded', 'templateKept', 'rejected', 'errors', 'lastError', 'lastLatencyMs', 'providers']));
    expect(Array.isArray(s.providers)).toBe(true);
  });

  it('sends only verified facts in one JSON prompt: JSON mode, ~0.5 temperature, room for thinking tokens', async () => {
    const { delivered, svc, events } = await setup({ batch: 6, balls: 8, forced: { 1: 'wicket', 3: 'six', 5: 'wide' } });
    for (const d of delivered.slice(0, 6)) svc.enqueue(d);
    await waitFor(() => events.length >= 1);

    const req = fake.calls[0]!;
    expect(req.body.response_format?.type).toBe('json_schema');
    expect(req.body.response_format?.json_schema?.name).toBe('commentary');
    expect(req.body.temperature).toBe(0.5);
    expect(req.body.max_tokens as number).toBeGreaterThanOrEqual(1024);
    expect(req.system).toMatch(/ONLY facts/);
    expect(req.system).toMatch(/24 words/);

    const facts = factsOf(req);
    expect(facts).toHaveLength(6);
    const wicketBall = delivered[1]!;
    expect(facts[1]!.wicket).toEqual({
      kind: wicketBall.ball.dismissal!.kind,
      playerOut: wicketBall.ball.dismissal!.playerOut,
      ...(wicketBall.ball.dismissal!.fielder ? { fielder: wicketBall.ball.dismissal!.fielder } : {}),
      playerOutTally: { runs: wicketBall.meta.outRuns, balls: wicketBall.meta.outBalls },
    });
    expect(facts[3]).toMatchObject({ isSix: true, runs: 6, total: 6 });
    expect(facts[5]).toMatchObject({ extraType: 'wide' });
    delivered.slice(0, 6).forEach((d, i) => {
      const b = d.ball;
      expect(facts[i]).toMatchObject({
        seq: b.seq,
        over: `${b.over}.${b.ball}`,
        innings: 1,
        batter: b.batter,
        nonStriker: b.nonStriker,
        bowler: b.bowler,
        runs: b.runs,
        extras: b.extras,
        total: b.total,
        scoreAfter: `${b.score.runs}/${b.score.wickets} after ${b.score.overs} overs`,
        batterTally: { runs: d.meta.batterRuns, balls: d.meta.batterBalls },
      });
      expect(req.user).not.toContain(b.commentary!);
    });
  });

  it('accepts a valid reply wrapped in code fences and chatter', async () => {
    const { matchId, delivered, svc, events } = await setup({ mode: 'fenced', batch: 4, balls: 4 });
    for (const d of delivered) svc.enqueue(d);
    await waitFor(() => events.length === 4);
    expect((await rowsOf(matchId)).every((r) => r.commentary_source === 'llm')).toBe(true);
  });

  it('keeps going when the provider first rejects JSON mode (400) and then answers', async () => {
    const { matchId, delivered, svc } = await setup({ mode: 'status:400-json', batch: 4, balls: 4 });
    for (const d of delivered) svc.enqueue(d);
    await waitFor(async () => (await rowsOf(matchId)).every((r) => r.commentary_source === 'llm'), 5000, 25);
    expect(fake.requests.length).toBeGreaterThanOrEqual(2);
    expect(fake.requests.at(-1)!.response_format).toBeUndefined();
  });

  it('batches only balls of one match per call and serves the oldest match first', async () => {
    const a = await setup({ batch: 3, balls: 6, startSeq: 1 });
    const second = await seedGame(db, 'cm-other', 1, { maxBalls: 6, startSeq: 1000 });
    for (let i = 0; i < 6; i++) {
      a.svc.enqueue(a.delivered[i]!);
      a.svc.enqueue(second[i]!);
    }
    await waitFor(() => a.events.length === 12);
    for (const r of fake.calls) {
      const s = seqsOf(r);
      expect(s.every((x) => x < 1000) || s.every((x) => x >= 1000)).toBe(true);
      expect(s.length).toBeLessThanOrEqual(3);
    }
    expect(fake.requests).toHaveLength(4);
    expect((await rowsOf('cm-other')).every((r) => r.commentary_source === 'llm')).toBe(true);
  });

  it('flushes a partial batch after the hold time instead of waiting for a full one', async () => {
    const { delivered, svc, events } = await setup({ batch: 6, balls: 2 });
    const t0 = Date.now();
    for (const d of delivered) svc.enqueue(d);
    await waitFor(() => events.length === 2);
    expect(fake.requests).toHaveLength(1);
    expect(seqsOf(fake.calls[0]!)).toEqual([1, 2]);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(35);
  });

  it('ignores a ball that is enqueued twice', async () => {
    const { delivered, svc, events } = await setup({ batch: 2, balls: 2 });
    svc.enqueue(delivered[0]!);
    svc.enqueue(delivered[0]!);
    svc.enqueue(delivered[1]!);
    await waitFor(() => events.length === 2);
    expect(fake.requests).toHaveLength(1);
    expect(seqsOf(fake.calls[0]!)).toEqual([1, 2]);
  });
});

describe('CommentaryService: grounding', () => {
  it('rejects hallucinated lines and keeps every template line', async () => {
    const { matchId, delivered, svc, events } = await setup({ mode: 'hallucinate', batch: 4, balls: 8 });
    for (const d of delivered) svc.enqueue(d);
    await waitFor(() => (svc.stats().templateKept as number) === 8);

    expect(events).toHaveLength(0);
    const rows = await rowsOf(matchId);
    rows.forEach((r, i) => {
      expect(r.commentary_source).toBe('template');
      expect(r.commentary).toBe(delivered[i]!.ball.commentary);
    });
    const stats = svc.stats();
    expect(stats.upgraded).toBe(0);
    expect(stats.queueDepth).toBe(0);
    const rejected = stats.rejected as Record<string, number>;
    expect(Object.values(rejected).reduce((a, b) => a + b, 0)).toBe(8);
    expect(Object.keys(rejected).every((k) => /^[a-z_]+$/.test(k))).toBe(true);
    expect(Object.keys(rejected)).toEqual(expect.arrayContaining(['unsupported_claim']));
  });

  it('upgrades the valid lines of a mixed reply and keeps the template for the rest', async () => {
    const { matchId, delivered, svc, events } = await setup({ mode: 'mixed', batch: 4, balls: 8 });
    for (const d of delivered) svc.enqueue(d);
    await waitFor(() => (svc.stats().batches as number) === 2 && (svc.stats().queueDepth as number) === 0 && (svc.stats().upgraded as number) + (svc.stats().templateKept as number) === 8);

    expect(commentaryEvents(events).map((e) => e.seq)).toEqual([1, 3, 5, 7]);
    const rows = await rowsOf(matchId);
    expect(rows.map((r) => r.commentary_source)).toEqual(['llm', 'template', 'llm', 'template', 'llm', 'template', 'llm', 'template']);
    rows.filter((r) => r.commentary_source === 'template').forEach((r) => expect(r.commentary).toBe(delivered[r.seq - 1]!.ball.commentary));
    expect(svc.stats()).toMatchObject({ upgraded: 4, templateKept: 4 });
  });

  it('counts lines the model forgot, invented or duplicated', async () => {
    const dots: Record<number, ForcedEvent> = { 0: 'dot', 1: 'dot', 2: 'dot', 3: 'dot' };
    const { matchId, delivered, svc, events } = await setup({ batch: 4, balls: 4, forced: dots });
    const dotLine = (f: DeliveryFacts) => `Dot ball from ${f.bowler.split(' ')[1]} to ${f.batter.split(' ')[1]}.`;
    fake.setReply((req) => {
      const f = factsOf(req);
      return JSON.stringify({
        lines: [
          { seq: f[0]!.seq, text: `FOUR! ${f[0]!.batter.split(' ')[1]} defends.` },
          { seq: 9999, text: 'A line for a ball nobody asked about.' },
          { seq: f[1]!.seq, text: dotLine(f[1]!) },
          { seq: f[3]!.seq, text: dotLine(f[3]!) },
          { seq: f[3]!.seq, text: 'A duplicate that must be ignored.' },
        ],
      });
    });
    for (const d of delivered) svc.enqueue(d);
    await waitFor(() => (svc.stats().upgraded as number) + (svc.stats().templateKept as number) === 4);

    const rejected = svc.stats().rejected as Record<string, number>;
    expect(rejected.missing_line).toBe(1);
    expect(Object.values(rejected).reduce((a, b) => a + b, 0)).toBe(2);
    expect((await rowsOf(matchId)).map((r) => r.commentary_source)).toEqual(['template', 'llm', 'template', 'llm']);
    expect(commentaryEvents(events).map((e) => e.seq)).toEqual([2, 4]);
    for (const e of commentaryEvents(events)) expect(e.text).not.toMatch(/duplicate|nobody/);
  });

  it('strips quotes the model put around a line', async () => {
    const { matchId, delivered, svc, events } = await setup({ batch: 2, balls: 2, forced: { 0: 'dot', 1: 'dot' } });
    fake.setReply((req) => JSON.stringify({ lines: factsOf(req).map((f) => ({ seq: f.seq, text: `"Dot ball from ${f.bowler.split(' ')[1]} to ${f.batter.split(' ')[1]}."` })) }));
    for (const d of delivered) svc.enqueue(d);
    await waitFor(() => events.length === 2);
    const rows = await rowsOf(matchId);
    expect(rows[0]!.commentary).toMatch(/^Dot ball from \w+ to \w+\.$/);
  });
});

describe('CommentaryService: providers that misbehave', () => {
  it('429: no crash, template lines stay, no hammering, and the backlog is upgraded once the limit lifts', async () => {
    const { matchId, delivered, svc, events } = await setup({ mode: 'status:429', batch: 3, balls: 6 });
    for (const d of delivered) svc.enqueue(d);
    await waitFor(() => fake.requests.length >= 1);
    await sleep(300);

    expect(fake.requests).toHaveLength(1);
    const during = svc.stats();
    expect(during.errors).toBeGreaterThanOrEqual(1);
    expect(during.queueDepth).toBe(6);
    expect(during.upgraded).toBe(0);
    expect((await rowsOf(matchId)).every((r) => r.commentary_source === 'template')).toBe(true);

    fake.setMode('echo-valid');
    await waitFor(() => events.length === 6, 6000, 25);
    expect((await rowsOf(matchId)).every((r) => r.commentary_source === 'llm')).toBe(true);
    expect(commentaryEvents(events).map((e) => e.seq)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(svc.stats().queueDepth).toBe(0);
  });

  it.each<[FakeLlmMode]>([['status:500'], ['garbage']])('%s: retries with backoff, then gives up and keeps the template', async (mode) => {
    const { matchId, delivered, svc, events } = await setup({ mode, batch: 3, balls: 3 });
    for (const d of delivered) svc.enqueue(d);
    await waitFor(() => (svc.stats().templateKept as number) === 3, 5000, 20);

    const s = svc.stats();
    expect(s.errors).toBeGreaterThanOrEqual(3);
    expect(s.lastError).toEqual(expect.any(String));
    expect(s.queueDepth).toBe(0);
    expect((s.rejected as Record<string, number>).gave_up).toBe(3);
    expect(events).toHaveLength(0);
    expect((await rowsOf(matchId)).every((r) => r.commentary_source === 'template')).toBe(true);
    expect(fake.requests).toHaveLength(3);
  });

  it('a slow provider never blocks anything: stop() returns quickly and the late answer is discarded', async () => {
    const { matchId, delivered, svc, events } = await setup({ mode: 'slow:700', batch: 4, balls: 4 });
    for (const d of delivered) svc.enqueue(d);
    await waitFor(() => fake.requests.length === 1);
    const t0 = Date.now();
    await svc.stop();
    expect(Date.now() - t0).toBeLessThan(500);
    await sleep(800);
    expect(events).toHaveLength(0);
    expect((await rowsOf(matchId)).every((r) => r.commentary_source === 'template')).toBe(true);
  });

  it('does not call the provider while it is rate limited (canServe false) and keeps the balls queued', async () => {
    const llm = makeRouter(fake.url, { rpm: 1 });
    const { delivered, svc } = await setup({ llm, batch: 2, balls: 4 });
    expect(llm.canServe('commentary')).toBe(false);
    for (const d of delivered) svc.enqueue(d);
    await sleep(250);
    expect(fake.requests).toHaveLength(0);
    expect(svc.stats()).toMatchObject({ queueDepth: 4, errors: 0, batches: 0 });
  });

  it('survives an unexpected exception in the worker and carries on', async () => {
    const llm = makeRouter(fake.url);
    const real = llm.canServe.bind(llm);
    let calls = 0;
    llm.canServe = (task, userText) => {
      if (calls++ === 0) throw new Error('boom');
      return real(task, userText);
    };
    const { matchId, delivered, svc, events } = await setup({ llm, batch: 4, balls: 4 });
    for (const d of delivered) svc.enqueue(d);
    await waitFor(() => events.length === 4);
    expect(svc.stats().errors).toBe(1);
    expect(svc.stats().lastError).toContain('boom');
    expect((await rowsOf(matchId)).every((r) => r.commentary_source === 'llm')).toBe(true);
  });

  it('survives a failing publish: lines are stored, the error is counted', async () => {
    const failing = collectPublish({ failWith: new Error('bus down') });
    const { matchId, delivered, svc } = await setup({ batch: 4, balls: 4, publish: failing.publish });
    for (const d of delivered) svc.enqueue(d);
    await waitFor(() => (svc.stats().errors as number) >= 4);
    expect((await rowsOf(matchId)).every((r) => r.commentary_source === 'llm')).toBe(true);
    expect(svc.stats().upgraded).toBe(4);
  });

  it('survives a failing database write: no publish, template lines stay, error counted', async () => {
    const flaky: Db = {
      ...db,
      query: (text: string, params?: unknown[]) => (/update balls/.test(text) ? Promise.reject(new Error('db down')) : db.query(text, params)),
    };
    const { matchId, delivered, svc, events } = await setup({ batch: 4, balls: 4, db: flaky });
    for (const d of delivered) svc.enqueue(d);
    await waitFor(() => (svc.stats().errors as number) >= 1);
    expect(events).toHaveLength(0);
    expect(svc.stats()).toMatchObject({ upgraded: 0, templateKept: 4 });
    expect((await rowsOf(matchId)).every((r) => r.commentary_source === 'template')).toBe(true);
  });
});

describe('CommentaryService: switched off', () => {
  it('does nothing without providers: no queue, no requests, no errors', async () => {
    const llm = new LlmRouter([], silentLog());
    const { delivered, svc } = await setup({ llm, balls: 6 });
    svc.start();
    for (const d of delivered) svc.enqueue(d);
    await sleep(150);
    expect(fake.requests).toHaveLength(0);
    expect(svc.stats()).toMatchObject({ enabled: false, queueDepth: 0, batches: 0, upgraded: 0, errors: 0 });
  });

  it('does nothing when AI_COMMENTARY is off even though a provider exists', async () => {
    const { matchId, delivered, svc } = await setup({ commentary: false, balls: 6 });
    for (const d of delivered) svc.enqueue(d);
    await sleep(150);
    expect(fake.requests).toHaveLength(0);
    expect(svc.stats()).toMatchObject({ enabled: false, queueDepth: 0 });
    expect((await rowsOf(matchId)).every((r) => r.commentary_source === 'template')).toBe(true);
  });

  it('ignores balls after stop()', async () => {
    const { delivered, svc } = await setup({ balls: 4 });
    await svc.stop();
    for (const d of delivered) svc.enqueue(d);
    await sleep(100);
    expect(svc.stats().queueDepth).toBe(0);
    expect(fake.requests).toHaveLength(0);
  });
});

describe('CommentaryService: queue and ordering', () => {
  it('drops the oldest balls beyond 40 pending (they keep their template line)', async () => {
    const { matchId, delivered, svc, events } = await setup({ batch: 10, balls: 60 });
    for (const d of delivered) svc.enqueue(d);
    expect(svc.stats()).toMatchObject({ queueDepth: 40, dropped: 20, templateKept: 20 });
    await waitFor(() => events.length === 40);

    const published = commentaryEvents(events).map((e) => e.seq);
    expect(published).toEqual(Array.from({ length: 40 }, (_, i) => i + 21));
    const rows = await rowsOf(matchId);
    expect(rows.filter((r) => r.commentary_source === 'template').map((r) => r.seq)).toEqual(Array.from({ length: 20 }, (_, i) => i + 1));
    expect(rows.filter((r) => r.commentary_source === 'llm')).toHaveLength(40);
    expect(fake.calls.map(seqsOf).flat()).toEqual(published);
  });

  it('keeps seq order inside every request and across requests', async () => {
    const { delivered, svc, events } = await setup({ batch: 5, balls: 30 });
    for (const d of delivered) svc.enqueue(d);
    await waitFor(() => events.length === 30);
    const flat = fake.calls.map(seqsOf).flat();
    expect(flat).toEqual(Array.from({ length: 30 }, (_, i) => i + 1));
    for (const r of fake.calls) expect(seqsOf(r)).toEqual([...seqsOf(r)].sort((a, b) => a - b));
    expect(commentaryEvents(events).map((e) => e.seq)).toEqual(flat);
  });

  it('keeps balls that arrive while a call is in flight for the next call, in order', async () => {
    const { delivered, svc, events } = await setup({ mode: 'slow:120', batch: 2, balls: 6 });
    svc.enqueue(delivered[0]!);
    svc.enqueue(delivered[1]!);
    await waitFor(() => fake.requests.length === 1);
    for (const d of delivered.slice(2)) svc.enqueue(d);
    await waitFor(() => events.length === 6);
    expect(fake.calls.map(seqsOf)).toEqual([
      [1, 2],
      [3, 4],
      [5, 6],
    ]);
  });
});

describe('CommentaryService: never delays a ball', () => {
  it('enqueue is synchronous, returns nothing and costs far less than 0.1 ms per ball', async () => {
    const { delivered, svc } = await setup({ mode: 'slow:5000', batch: 6, balls: 8 });
    const base = delivered[0]!;
    const many: DeliveredBall[] = Array.from({ length: 5000 }, (_, i) => ({ ...base, ball: { ...base.ball, seq: 10_000 + i } }));

    const t0 = performance.now();
    for (const d of many) svc.enqueue(d);
    const perCall = (performance.now() - t0) / many.length;

    expect(perCall).toBeLessThan(0.1);
    expect(svc.enqueue(many[0]!)).toBeUndefined();
    expect(fake.requests).toHaveLength(0);
    expect(svc.stats().queueDepth).toBe(40);
    await svc.stop();
  });

  it('never throws from enqueue, even for malformed input', async () => {
    const { svc } = await setup();
    expect(() => svc.enqueue(undefined as unknown as DeliveredBall)).not.toThrow();
    expect(() => svc.enqueue({} as DeliveredBall)).not.toThrow();
    expect(svc.stats().queueDepth).toBe(0);
  });

  it('a call in flight does not hold up the next ball: its database write and enqueue stay fast', async () => {
    const { matchId, delivered, svc } = await setup({ mode: 'slow:2000', batch: 4, balls: 4 });
    for (const d of delivered) svc.enqueue(d);
    await waitFor(() => fake.requests.length === 1);

    const t0 = performance.now();
    const next = (await seedGame(db, `${matchId}-live`, 1, { maxBalls: 1 }))[0]!;
    svc.enqueue(next);
    expect(performance.now() - t0).toBeLessThan(1000);
    expect(svc.stats().queueDepth).toBe(1);
    await svc.stop();
  });
});
