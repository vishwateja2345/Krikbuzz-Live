import pino from 'pino';
import { describe, expect, it } from 'vitest';
import { LlmRouter, LlmUnavailableError, extractJson, stripReasoning, type LlmRequest } from '../../src/server/ai/llm';
import type { AiProviderConfig } from '../../src/server/config';

const log = pino({ level: 'silent' });
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

interface Call {
  url: string;
  body: Record<string, any>;
  headers: Record<string, string>;
}
interface Reply {
  status?: number;
  json?: unknown;
  text?: string;
  headers?: Record<string, string>;
  throws?: unknown;
  /** Never answers; aborts when the caller's timeout fires. */
  hang?: boolean;
  gate?: Promise<void>;
}

const completion = (content: string | null) => ({ choices: [{ message: { content }, finish_reason: 'stop' }] });

function server(handler: (call: Call, n: number) => Reply | Promise<Reply>) {
  const calls: Call[] = [];
  const fetchImpl = (async (input: unknown, init?: RequestInit) => {
    const call: Call = { url: String(input), body: JSON.parse(String(init?.body)), headers: init?.headers as Record<string, string> };
    const n = calls.push(call) - 1;
    const r = await handler(call, n);
    if (r.throws !== undefined) throw r.throws;
    if (r.hang) {
      await new Promise((_, reject) => {
        init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason));
      });
    }
    if (r.gate) await r.gate;
    return new Response(r.text ?? JSON.stringify(r.json ?? completion('hello')), { status: r.status ?? 200, headers: r.headers });
  }) as typeof fetch;
  return { fetchImpl, calls };
}

const prov = (over: Partial<AiProviderConfig> = {}): AiProviderConfig => ({
  id: 'p1',
  baseUrl: 'https://llm.test/v1/',
  apiKey: 'sekret',
  models: ['m1'],
  rpm: 10,
  maxConcurrent: 2,
  jsonMode: 'json_object',
  extraBody: {},
  headers: {},
  allowUserText: true,
  ...over,
});

const clock = { t: 10_000_000_000 };
const router = (providers: AiProviderConfig[], srv: { fetchImpl: typeof fetch }) => {
  clock.t = 10_000_000_000;
  return new LlmRouter(providers, log, srv.fetchImpl, () => clock.t);
};
const ask: LlmRequest = { task: 'ask', system: 'sys', user: 'hi' };
const unavailable = (p: Promise<unknown>) => expect(p).rejects.toBeInstanceOf(LlmUnavailableError);

describe('LlmRouter basics', () => {
  it('speaks the OpenAI chat-completions protocol and reports the result', async () => {
    const srv = server(() => ({ json: completion('hello there') }));
    const r = router([prov({ extraBody: { reasoning_effort: 'low' }, headers: { 'X-Title': 'kb' } })], srv);
    const res = await r.complete({ task: 'ask', system: 'SYS', user: 'USER', maxTokens: 50, temperature: 0.7 });
    expect(res).toMatchObject({ text: 'hello there', provider: 'p1', model: 'm1' });
    const c = srv.calls[0]!;
    expect(c.url).toBe('https://llm.test/v1/chat/completions');
    expect(c.headers).toMatchObject({ Authorization: 'Bearer sekret', 'Content-Type': 'application/json', 'X-Title': 'kb' });
    expect(c.body).toEqual({
      model: 'm1',
      messages: [{ role: 'system', content: 'SYS' }, { role: 'user', content: 'USER' }],
      temperature: 0.7,
      max_tokens: 50,
      reasoning_effort: 'low',
    });
    expect(r.stats()[0]).toMatchObject({ id: 'p1', model: 'm1', ok: 1, errors: 0, available: true, tokens: 9, inflight: 0 });
    await r.complete(ask);
    expect(srv.calls[1]!.body).toMatchObject({ temperature: 0.2, max_tokens: 600 });
  });

  it('reports itself disabled and unavailable without providers', async () => {
    const r = router([], server(() => ({})));
    expect(r.enabled).toBe(false);
    expect(r.canServe('ask')).toBe(false);
    expect(r.stats()).toEqual([]);
    await unavailable(r.complete(ask));
    await unavailable(r.completeJson(ask, (v) => v));
  });

  it('measures latency with its clock', async () => {
    const srv = server(() => {
      clock.t += 120;
      return {};
    });
    const r = router([prov()], srv);
    expect((await r.complete(ask)).latencyMs).toBe(120);
    await r.complete(ask);
    expect(r.stats()[0]!.avgLatencyMs).toBe(120);
  });
});

describe('token bucket and the interactive reserve', () => {
  it('spends one token per request, refills continuously and never beyond rpm', async () => {
    const srv = server(() => ({}));
    const r = router([prov({ rpm: 10 })], srv);
    for (let i = 0; i < 10; i++) await r.complete({ ...ask, task: 'moderation' });
    expect(srv.calls).toHaveLength(10);
    await unavailable(r.complete({ ...ask, task: 'moderation' }));
    expect(srv.calls).toHaveLength(10); // refused without touching the network
    clock.t += 5_000; // 0.83 tokens: not yet
    await unavailable(r.complete({ ...ask, task: 'moderation' }));
    clock.t += 1_100; // 1.0+ tokens
    await r.complete({ ...ask, task: 'moderation' });
    await unavailable(r.complete({ ...ask, task: 'moderation' }));
    clock.t += 3_600_000; // an hour later the bucket is full, not overfull
    for (let i = 0; i < 10; i++) await r.complete({ ...ask, task: 'moderation' });
    await unavailable(r.complete({ ...ask, task: 'moderation' }));
    expect(r.stats()[0]!.tokens).toBe(0);
  });

  it('is not hurt by a clock that jumps backwards', async () => {
    const srv = server(() => ({}));
    const r = router([prov({ rpm: 10 })], srv);
    await r.complete(ask);
    clock.t -= 3_600_000;
    expect(r.stats()[0]!.tokens).toBe(9);
    await r.complete(ask);
    expect(r.stats()[0]!.tokens).toBe(8);
  });

  it('keeps 40% of the budget free for interactive work: commentary may only use the rest', async () => {
    const srv = server(() => ({}));
    const r = router([prov({ rpm: 10 })], srv);
    for (let i = 0; i < 6; i++) await r.complete({ ...ask, task: 'commentary' });
    expect(r.canServe('commentary')).toBe(false);
    expect(r.canServe('ask')).toBe(true);
    expect(r.canServe('moderation', true)).toBe(true);
    await unavailable(r.complete({ ...ask, task: 'commentary' }));
    expect(srv.calls).toHaveLength(6);
    for (const task of ['ask', 'moderation', 'summary'] as const) await r.complete({ ...ask, task });
    expect(r.canServe('ask')).toBe(false);
    await r.complete({ ...ask, task: 'moderation' });
    await unavailable(r.complete(ask));
  });

  it('rounds the reserve the safe way for fractional budgets (rpm 12 keeps 4.8 tokens)', async () => {
    const srv = server(() => ({}));
    const r = router([prov({ rpm: 12 })], srv);
    for (let i = 0; i < 7; i++) await r.complete({ ...ask, task: 'commentary' });
    expect(r.canServe('commentary')).toBe(false);
    expect(r.stats()[0]!.tokens).toBe(5);
  });
});

describe('circuit breaker and error handling', () => {
  it('opens after three consecutive server errors, skips the provider while open, probes after the pause and escalates', async () => {
    let healthy = false;
    const srv = server(() => (healthy ? { json: completion('fine') } : { status: 503, text: 'overloaded' }));
    const r = router([prov({ rpm: 1000 })], srv);
    for (let i = 0; i < 3; i++) await expect(r.complete(ask)).rejects.toThrow(/HTTP 503 from p1: overloaded/);
    expect(r.stats()[0]).toMatchObject({ available: false, openForMs: 60_000, errors: 3, ok: 0 });
    expect(r.stats()[0]!.lastError).toContain('HTTP 503');
    expect(r.canServe('ask')).toBe(false);
    const before = srv.calls.length;
    await unavailable(r.complete(ask));
    expect(srv.calls.length).toBe(before);

    clock.t += 60_001; // half-open: the next request is a probe; a failure re-opens for longer
    expect(r.canServe('ask')).toBe(true);
    await expect(r.complete(ask)).rejects.toThrow();
    expect(r.stats()[0]!.openForMs).toBe(80_000);

    clock.t += 80_001;
    healthy = true;
    await expect(r.complete(ask)).resolves.toMatchObject({ text: 'fine' });
    expect(r.stats()[0]).toMatchObject({ available: true, openForMs: 0 });
    healthy = false; // the success reset the counter: two more failures do not open it
    await expect(r.complete(ask)).rejects.toThrow();
    await expect(r.complete(ask)).rejects.toThrow();
    expect(r.stats()[0]!.available).toBe(true);
  });

  it('counts network failures, timeouts and unusable bodies, but not a success in between', async () => {
    const replies: Reply[] = [
      { throws: new TypeError('fetch failed') },
      { text: 'this is not json' },
      { json: { choices: [] } },
      { json: completion('ok again') },
      { throws: new TypeError('fetch failed') },
      { json: completion('   ') },
      { json: { nothing: true } },
    ];
    const srv = server((_c, n) => replies[n]!);
    const r = router([prov({ rpm: 1000 })], srv);
    for (let i = 0; i < 3; i++) await unavailable(r.complete(ask));
    expect(r.stats()[0]).toMatchObject({ available: false, openForMs: 45_000, errors: 3 });
    clock.t += 45_001;
    await expect(r.complete(ask)).resolves.toMatchObject({ text: 'ok again' });
    for (let i = 0; i < 3; i++) await unavailable(r.complete(ask));
    expect(r.stats()[0]).toMatchObject({ available: false, openForMs: 45_000 });
  });

  it('wraps non-Error rejections instead of crashing the accounting', async () => {
    const srv = server(() => ({ throws: 'plain string failure' }));
    const r = router([prov()], srv);
    await expect(r.complete(ask)).rejects.toThrow('plain string failure');
    expect(r.stats()[0]).toMatchObject({ errors: 1, lastError: 'plain string failure', inflight: 0 });
  });

  it.each([
    ['7', 7_000],
    ['1', 1_000],
    [undefined, 30_000],
    ['soon', 30_000],
    ['0', 30_000],
    ['-5', 30_000],
    ['99999', 600_000],
  ])('429 with Retry-After %s keeps the provider closed for %i ms', async (header, expected) => {
    const headers: Record<string, string> = {};
    if (header !== undefined) headers['retry-after'] = header;
    const srv = server(() => ({ status: 429, text: 'slow down', headers }));
    const r = router([prov()], srv);
    await unavailable(r.complete(ask));
    expect(r.stats()[0]).toMatchObject({ available: false, openForMs: expected, rateLimited: 1, errors: 1 });
    clock.t += expected + 1;
    expect(r.canServe('ask')).toBe(true);
  });

  it('treats 402 like a rate limit, and 401/403 as a long outage', async () => {
    for (const [status, ms] of [[402, 30_000], [401, 600_000], [403, 600_000]] as const) {
      const srv = server(() => ({ status, text: 'nope' }));
      const r = router([prov()], srv);
      await unavailable(r.complete(ask));
      expect(r.stats()[0]!.openForMs, `status ${status}`).toBe(ms);
    }
  });

  it('does not open the breaker for ordinary client errors (a bad prompt is not a broken provider)', async () => {
    const srv = server(() => ({ status: 422, text: 'content filter' }));
    const r = router([prov({ rpm: 1000 })], srv);
    for (let i = 0; i < 5; i++) await unavailable(r.complete(ask));
    expect(r.stats()[0]).toMatchObject({ available: true, errors: 5 });
  });

  it('falls through to the next provider and then keeps skipping the one that is closed', async () => {
    const srv = server((c) => (c.url.startsWith('https://a.test') ? { status: 429, headers: { 'retry-after': '20' } } : { json: completion('from b') }));
    const r = router([prov({ id: 'a', baseUrl: 'https://a.test/v1' }), prov({ id: 'b', baseUrl: 'https://b.test/v1' })], srv);
    await expect(r.complete(ask)).resolves.toMatchObject({ provider: 'b', text: 'from b' });
    expect(srv.calls.map((c) => c.url)).toEqual(['https://a.test/v1/chat/completions', 'https://b.test/v1/chat/completions']);
    await r.complete(ask);
    expect(srv.calls).toHaveLength(3); // a is closed: straight to b
    clock.t += 20_001;
    await r.complete(ask);
    expect(srv.calls[3]!.url).toContain('a.test');
  });
});

describe('model and JSON-mode fallbacks', () => {
  it('moves on to the next model id on 404 and on "model" 400s, within the same request', async () => {
    const srv = server((c) => (c.body.model === 'a' ? { status: 404, text: 'model not found' } : c.body.model === 'b' ? { status: 400, text: 'The model `b` does not exist' } : { json: completion('on c') }));
    const r = router([prov({ models: ['a', 'b', 'c'], rpm: 100 })], srv);
    await expect(r.complete(ask)).resolves.toMatchObject({ text: 'on c', model: 'c' });
    expect(srv.calls.map((c) => c.body.model)).toEqual(['a', 'b', 'c']);
    expect(r.stats()[0]!.model).toBe('c');
    await r.complete(ask);
    expect(srv.calls.at(-1)!.body.model).toBe('c'); // remembered
  });

  it('gives up (for five minutes) when the last model id is gone too', async () => {
    const srv = server(() => ({ status: 404, text: 'no such model' }));
    const r = router([prov({ models: ['a', 'b'], rpm: 100 })], srv);
    await unavailable(r.complete(ask));
    expect(srv.calls.map((c) => c.body.model)).toEqual(['a', 'b']);
    expect(r.stats()[0]).toMatchObject({ available: false, openForMs: 300_000, model: 'b' });
  });

  it('does not mistake a JSON-mode complaint that mentions the model for a missing model', async () => {
    const srv = server((c) => (c.body.response_format ? { status: 400, text: 'This model does not support response_format' } : { json: completion('{"ok":true}') }));
    const r = router([prov({ models: ['a', 'b'], rpm: 100 })], srv);
    await expect(r.completeJson({ ...ask, json: true }, (v) => v)).resolves.toMatchObject({ value: { ok: true }, meta: { model: 'a' } });
    expect(srv.calls.map((c) => c.body.model)).toEqual(['a', 'a']);
  });

  it('retries once without JSON mode when the provider rejects response_format, and remembers it', async () => {
    const srv = server((c) => (c.body.response_format ? { status: 400, text: 'Unsupported parameter: response_format' } : { json: completion('```json\n{"verdict": "fine"}\n```') }));
    const r = router([prov({ jsonMode: 'json_schema', rpm: 100 })], srv);
    const schema = { type: 'object' };
    const out = await r.completeJson({ ...ask, json: { name: 'verdict', schema } }, (v) => (v as { verdict?: string }).verdict);
    expect(out.value).toBe('fine');
    expect(srv.calls).toHaveLength(2);
    expect(srv.calls[0]!.body.response_format).toEqual({ type: 'json_schema', json_schema: { name: 'verdict', schema } });
    expect(srv.calls[1]!.body.response_format).toBeUndefined();
    await r.completeJson({ ...ask, json: true }, (v) => v);
    expect(srv.calls).toHaveLength(3);
    expect(srv.calls[2]!.body.response_format).toBeUndefined();
    expect(r.stats()[0]).toMatchObject({ available: true, ok: 2 });
  });

  it('picks the response format from the provider capability and the request', async () => {
    const seen: unknown[] = [];
    const srv = server((c) => {
      seen.push(c.body.response_format);
      return { json: completion('{"a":1}') };
    });
    const schemaReq = { ...ask, json: { name: 'x', schema: { type: 'object' } } };
    await router([prov({ jsonMode: 'json_schema' })], srv).completeJson(schemaReq, (v) => v);
    await router([prov({ jsonMode: 'json_schema' })], srv).completeJson({ ...ask, json: true }, (v) => v);
    await router([prov({ jsonMode: 'json_object' })], srv).completeJson(schemaReq, (v) => v);
    await router([prov({ jsonMode: 'none' })], srv).completeJson(schemaReq, (v) => v);
    await router([prov({ jsonMode: 'json_schema' })], srv).complete(ask);
    expect(seen).toEqual([
      { type: 'json_schema', json_schema: { name: 'x', schema: { type: 'object' } } },
      { type: 'json_object' },
      { type: 'json_object' },
      undefined,
      undefined,
    ]);
  });
});

describe('timeouts and concurrency', () => {
  it('aborts a hanging provider at the timeout and counts it as a failure', async () => {
    const srv = server(() => ({ hang: true }));
    const r = new LlmRouter([prov({ rpm: 100 })], log, srv.fetchImpl);
    const started = Date.now();
    await unavailable(r.complete({ ...ask, timeoutMs: 120 }));
    const took = Date.now() - started;
    expect(took).toBeGreaterThanOrEqual(250); // a single call is never given less than 300 ms
    expect(took).toBeLessThan(1500);
    expect(r.stats()[0]).toMatchObject({ errors: 1, inflight: 0 });
    expect(r.stats()[0]!.lastError).toMatch(/timeout|abort/i);
    for (let i = 0; i < 2; i++) await unavailable(r.complete({ ...ask, timeoutMs: 120 }));
    expect(r.stats()[0]).toMatchObject({ available: false, errors: 3 });
    expect(r.stats()[0]!.openForMs).toBeGreaterThan(40_000);
  });

  it('keeps part of the time budget for the fallback: a hanging first provider does not starve the second', async () => {
    const srv = server((c) => (c.url.startsWith('https://a.test') ? { hang: true } : { json: completion('b answered') }));
    const r = new LlmRouter([prov({ id: 'a', baseUrl: 'https://a.test/v1' }), prov({ id: 'b', baseUrl: 'https://b.test/v1' })], log, srv.fetchImpl);
    const started = Date.now();
    await expect(r.complete({ ...ask, timeoutMs: 1000 })).resolves.toMatchObject({ provider: 'b', text: 'b answered' });
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it('never runs more than maxConcurrent requests per provider and releases the slot afterwards', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const srv = server(() => ({ gate }));
    const r = router([prov({ maxConcurrent: 2, rpm: 100 })], srv);
    const a = r.complete(ask);
    const b = r.complete(ask);
    expect(r.stats()[0]!.inflight).toBe(2);
    expect(r.canServe('ask')).toBe(false);
    await unavailable(r.complete(ask)); // rejected on the spot
    expect(srv.calls).toHaveLength(2);
    release();
    await Promise.all([a, b]);
    expect(r.stats()[0]!.inflight).toBe(0);
    expect(r.canServe('ask')).toBe(true);
  });

  it('spills over to the next provider when the first is at its concurrency cap, and frees slots on failure too', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const srv = server((c) => (c.url.startsWith('https://a.test') ? { gate, status: 500 } : { json: completion('b') }));
    const r = router([prov({ id: 'a', baseUrl: 'https://a.test/v1', maxConcurrent: 1 }), prov({ id: 'b', baseUrl: 'https://b.test/v1' })], srv);
    const first = r.complete(ask); // sits in a
    await expect(r.complete(ask)).resolves.toMatchObject({ provider: 'b' });
    release();
    await expect(first).resolves.toMatchObject({ provider: 'b' }); // a failed with 500, b took over
    expect(r.stats().map((s) => s.inflight)).toEqual([0, 0]);
  });
});

describe('provider order and user text', () => {
  const two = () => [prov({ id: 'private', baseUrl: 'https://a.test/v1', allowUserText: false }), prov({ id: 'open', baseUrl: 'https://b.test/v1', allowUserText: true })];

  it('prefers providers in configured order but only shows fan text to providers that allow it', async () => {
    const srv = server(() => ({}));
    const r = router(two(), srv);
    expect((await r.complete(ask)).provider).toBe('private');
    expect((await r.complete({ ...ask, task: 'moderation', userText: true })).provider).toBe('open');
    expect(r.canServe('moderation', true)).toBe(true);
    expect(r.canServe('moderation')).toBe(true);
  });

  it('cannot serve user-text tasks at all when no provider allows them', async () => {
    const srv = server(() => ({}));
    const r = router([two()[0]!], srv);
    expect(r.canServe('moderation', true)).toBe(false);
    expect(r.canServe('ask')).toBe(true);
    await unavailable(r.complete({ ...ask, task: 'moderation', userText: true }));
    expect(srv.calls).toHaveLength(0);
  });

  it('uses the next provider while the first one is closed', async () => {
    const srv = server((c) => (c.url.startsWith('https://a.test') ? { status: 401 } : {}));
    const r = router(two(), srv);
    expect((await r.complete(ask)).provider).toBe('open');
    expect((await r.complete(ask)).provider).toBe('open');
    expect(srv.calls.filter((c) => c.url.startsWith('https://a.test'))).toHaveLength(1);
  });
});

describe('completeJson', () => {
  const objects = (v: unknown) => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined);

  it('parses fenced and chatty replies, validates them and reports where they came from', async () => {
    const srv = server(() => ({ json: completion('Sure! Here you go:\n```json\n{"abusive": false, "category": "none"}\n```\nAnything else?') }));
    const r = router([prov()], srv);
    const out = await r.completeJson(ask, objects);
    expect(out.value).toEqual({ abusive: false, category: 'none' });
    expect(out.meta).toMatchObject({ provider: 'p1', model: 'm1' });
    expect(srv.calls[0]!.body.response_format).toEqual({ type: 'json_object' }); // json defaults to true
  });

  it('treats an invalid reply as a failure of that provider and asks the next one', async () => {
    const srv = server((c) => ({ json: completion(c.url.startsWith('https://a.test') ? 'I cannot help with that' : '{"x": 1}') }));
    const r = router([prov({ id: 'a', baseUrl: 'https://a.test/v1' }), prov({ id: 'b', baseUrl: 'https://b.test/v1' })], srv);
    const out = await r.completeJson(ask, objects);
    expect(out).toMatchObject({ value: { x: 1 }, meta: { provider: 'b' } });
    const [a, b] = r.stats();
    expect(a).toMatchObject({ ok: 0, errors: 1 });
    expect(a!.lastError).toMatch(/invalid reply/);
    expect(b).toMatchObject({ ok: 1, errors: 0 });
  });

  it('fails with LlmUnavailableError when nobody produces a valid reply, and eventually stops asking a provider that keeps failing', async () => {
    const srv = server(() => ({ json: completion('{"wrong": "shape"}') }));
    const r = router([prov({ rpm: 1000 })], srv);
    const strict = (v: unknown) => (objects(v)?.right ? v : undefined);
    for (let i = 0; i < 3; i++) await expect(r.completeJson(ask, strict)).rejects.toThrow(/invalid reply/);
    await expect(r.completeJson(ask, strict)).rejects.toBeInstanceOf(LlmUnavailableError);
    expect(srv.calls).toHaveLength(3); // the 4th was refused by the open breaker
    expect(r.stats()[0]).toMatchObject({ available: false, ok: 0 });
  });
});

describe('extractJson / stripReasoning', () => {
  const cases: Array<[string, string, unknown]> = [
    ['a bare object', '{"a":1}', { a: 1 }],
    ['a bare array', '[1, 2, {"b": 3}]', [1, 2, { b: 3 }]],
    ['surrounding whitespace', '\n\n  {"a": [1,2]}  \n', { a: [1, 2] }],
    ['a json fence', '```json\n{"a":1}\n```', { a: 1 }],
    ['a plain fence', '```\n{"a":1}\n```', { a: 1 }],
    ['chatter around it', 'Sure, here is the answer: {"a": 1}. Hope that helps!', { a: 1 }],
    ['chatter with braces before it', 'I used {curly} braces. Result: {"a": 1}', { a: 1 }],
    ['braces inside strings', '{"text": "use { and } and [ and ] freely", "n": 2}', { text: 'use { and } and [ and ] freely', n: 2 }],
    ['escaped quotes inside strings', 'x {"q": "He said \\"hi {\\"", "n": 3} y', { q: 'He said "hi {"', n: 3 }],
    ['a backslash before the closing quote', 'x {"p": "C:\\\\dir\\\\", "n": 4} y', { p: 'C:\\dir\\', n: 4 }],
    ['an array in chatter', 'Here: [1,2,3] done', [1, 2, 3]],
    ['an array of objects with nesting', 'result => [{"a": {"b": [1, {"c": 2}]}}, {"d": 4}] <=', [{ a: { b: [1, { c: 2 }] } }, { d: 4 }]],
    ['the first of two objects', '{"first": 1} and then {"second": 2}', { first: 1 }],
    ['a stray bracket before the object', 'see [note: {"a": 1}', { a: 1 }],
    ['unicode', '{"t": "छक्का! 🏏 \\u00e9"}', { t: 'छक्का! 🏏 é' }],
    ['a reasoning block before the answer', '<think>I should reply {"a": 2} maybe\nor not</think>\n{"a": 1}', { a: 1 }],
    ['an uppercase reasoning block', '<THINK>{"a":2}</THINK>{"a":1}', { a: 1 }],
    ['a thinking block', '<thinking>\n{"a": 2}\n</thinking>```json\n{"a": 1}\n```', { a: 1 }],
    ['two reasoning blocks', '<think>{"x":0}</think>{"a":1}<think>{"y":0}</think>', { a: 1 }],
    ['a closing tag without an opening one', 'Let me think... {"a": 2} hmm.</think>{"a": 1}', { a: 1 }],
    ['a json string value', '"just a string"', 'just a string'],
    ['a number', '42', 42],
  ];
  it.each(cases)('extracts %s', (_name, input, expected) => {
    expect(extractJson(input)).toEqual(expected);
  });

  it.each([
    ['empty text', ''],
    ['plain prose', 'I am sorry, I cannot do that.'],
    ['a truncated object', '{"a": 1, "b": '],
    ['a truncated reply inside a string', '{"a": "never closed'],
    ['single quotes', "{'a': 1}"],
    ['a trailing comma', '{"a": 1,}'],
    ['unquoted keys', '{a: 1}'],
    ['an unterminated reasoning block holding the only JSON', '<think>maybe {"a": 1} is the answer'],
    ['only a reasoning block', '<think>{"a":1}</think>'],
  ])('finds nothing in %s', (_name, input) => {
    expect(extractJson(input)).toBeUndefined();
  });

  it('gives up quickly on hostile input instead of burning CPU', () => {
    const inputs = ['['.repeat(150_000), '{"a":'.repeat(40_000), '{'.repeat(150_000) + '}', `[${'"x",'.repeat(60_000)}`, '<think>' + '{'.repeat(100_000)];
    const started = performance.now();
    for (const input of inputs) expect(extractJson(input)).toBeUndefined();
    expect(performance.now() - started).toBeLessThan(500);
  });

  it('strips reasoning in all its forms', () => {
    expect(stripReasoning('<think>a</think>answer')).toBe('answer');
    expect(stripReasoning('  <think>\nmulti\nline\n</think>\n\nanswer  ')).toBe('answer');
    expect(stripReasoning('<think>a</think>one<think>b</think>two')).toBe('onetwo');
    expect(stripReasoning('reasoning...</think>answer')).toBe('answer');
    expect(stripReasoning('answer<think>cut off by max tokens')).toBe('answer');
    expect(stripReasoning('no tags at all')).toBe('no tags at all');
    expect(stripReasoning('a < b and c > d')).toBe('a < b and c > d');
  });
});
