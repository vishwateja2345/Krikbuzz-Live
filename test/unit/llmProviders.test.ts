// Provider-by-provider contract of the LLM router, checked against each provider's live docs and error formats (2026-12-26):
// the exact request each one receives, and how the router reacts to the answers real providers give.
import pino from 'pino';
import { describe, expect, it } from 'vitest';
import { LlmRouter, LlmUnavailableError, type LlmRequest } from '../../src/server/ai/llm';
import { loadConfig, type AiProviderConfig } from '../../src/server/config';

const log = pino({ level: 'silent' });

interface Call {
  url: string;
  headers: Record<string, string>;
  body: Record<string, any>;
}
interface Reply {
  status?: number;
  json?: unknown;
  text?: string;
  headers?: Record<string, string>;
}

const ok = (content: unknown, finish = 'stop'): Reply => ({ json: { choices: [{ message: { content }, finish_reason: finish }] } });
const fail = (status: number, body: unknown, headers?: Record<string, string>): Reply => ({ status, text: typeof body === 'string' ? body : JSON.stringify(body), headers });

function server(handler: (call: Call, n: number) => Reply) {
  const calls: Call[] = [];
  const fetchImpl = (async (input: unknown, init?: RequestInit) => {
    const call: Call = { url: String(input), headers: init?.headers as Record<string, string>, body: JSON.parse(String(init?.body)) };
    const n = calls.push(call) - 1;
    const r = handler(call, n);
    return new Response(r.text ?? JSON.stringify(r.json ?? {}), { status: r.status ?? 200, headers: r.headers });
  }) as typeof fetch;
  return { fetchImpl, calls };
}

// A real-looking wall clock: the router reads OpenRouter's X-RateLimit-Reset as epoch milliseconds.
const clock = { t: Date.UTC(2026, 11, 26, 14, 0, 0) };
const router = (providers: AiProviderConfig[], srv: { fetchImpl: typeof fetch }) => {
  clock.t = Date.UTC(2026, 11, 26, 14, 0, 0);
  return new LlmRouter(providers, log, srv.fetchImpl, () => clock.t);
};

const KEYS: Record<string, string> = {
  GEMINI_API_KEY: 'gemini-secret',
  GROQ_API_KEY: 'groq-secret',
  CLOUDFLARE_API_TOKEN: 'cf-secret',
  CLOUDFLARE_ACCOUNT_ID: 'acc123',
  OPENROUTER_API_KEY: 'or-secret',
  OPENAI_COMPAT_BASE_URL: 'http://localhost:11434/v1',
  OPENAI_COMPAT_MODEL: 'gpt-oss:20b',
};
const RPM_VAR: Record<string, string> = { gemini: 'GEMINI_RPM', groq: 'GROQ_RPM', cloudflare: 'CLOUDFLARE_RPM', openrouter: 'OPENROUTER_RPM', custom: 'OPENAI_COMPAT_RPM' };
const load = (env: Record<string, string>) => loadConfig({ NODE_ENV: 'test', ...env }, { dotenv: false }).ai.providers;
/** The provider as the app configures it from the environment; the request budget is lifted so tests can send many requests. */
const provider = (id: string, env: Record<string, string> = {}): AiProviderConfig => load({ ...KEYS, [RPM_VAR[id]!]: '100000', ...env }).find((p) => p.id === id)!;
const OPENAI = { OPENAI_COMPAT_BASE_URL: '', OPENAI_COMPAT_MODEL: '', OPENAI_API_KEY: 'openai-secret' };

const SCHEMA = { type: 'object', properties: { lines: { type: 'array' } }, required: ['lines'] };
const MESSAGES = [
  { role: 'system', content: 'SYS' },
  { role: 'user', content: 'USER' },
];
const commentary: LlmRequest = { task: 'commentary', system: 'SYS', user: 'USER', json: { name: 'commentary', schema: SCHEMA }, maxTokens: 1536, temperature: 0.5 };
const moderation: LlmRequest = { task: 'moderation', system: 'SYS', user: 'USER', json: { name: 'moderation', schema: SCHEMA }, maxTokens: 120, temperature: 0 };
const ask: LlmRequest = { task: 'ask', system: 'SYS', user: 'USER', maxTokens: 120, temperature: 0 };
const askJson: LlmRequest = { ...ask, json: { name: 'x', schema: SCHEMA } };
const unavailable = (p: Promise<unknown>) => expect(p).rejects.toBeInstanceOf(LlmUnavailableError);

const REPLY = '{"lines":[]}';
const schemaFormat = (name: string) => ({ type: 'json_schema', json_schema: { name, schema: SCHEMA } });
const objectFormat = { type: 'json_object' };

describe('request sent to each provider (golden)', () => {
  const cases: Array<{
    name: string;
    cfg: () => AiProviderConfig;
    url: string;
    headers: Record<string, string>;
    commentaryBody: Record<string, unknown>;
    moderationBody: Record<string, unknown>;
  }> = [
    {
      name: 'gemini',
      cfg: () => provider('gemini'),
      url: 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer gemini-secret' },
      // 1536 + 1024: thinking tokens count against max_tokens
      commentaryBody: { model: 'gemini-3.5-flash-lite', messages: MESSAGES, temperature: 0.5, max_tokens: 2560, reasoning_effort: 'low', response_format: schemaFormat('commentary') },
      moderationBody: { model: 'gemini-3.5-flash-lite', messages: MESSAGES, temperature: 0, max_tokens: 1144, reasoning_effort: 'low', response_format: schemaFormat('moderation') },
    },
    {
      name: 'groq',
      cfg: () => provider('groq'),
      url: 'https://api.groq.com/openai/v1/chat/completions',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer groq-secret' },
      commentaryBody: { model: 'openai/gpt-oss-20b', messages: MESSAGES, temperature: 0.5, max_completion_tokens: 2048, reasoning_effort: 'low', response_format: objectFormat },
      moderationBody: { model: 'openai/gpt-oss-20b', messages: MESSAGES, temperature: 0, max_completion_tokens: 632, reasoning_effort: 'low', response_format: objectFormat },
    },
    {
      name: 'cloudflare (no response_format: JSON mode is documented for legacy models only)',
      cfg: () => provider('cloudflare'),
      url: 'https://api.cloudflare.com/client/v4/accounts/acc123/ai/v1/chat/completions',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer cf-secret' },
      commentaryBody: { model: '@cf/google/gemma-4-26b-a4b-it', messages: MESSAGES, temperature: 0.5, max_completion_tokens: 2048 },
      moderationBody: { model: '@cf/google/gemma-4-26b-a4b-it', messages: MESSAGES, temperature: 0, max_completion_tokens: 632 },
    },
    {
      name: 'openrouter',
      cfg: () => provider('openrouter', { PUBLIC_URL: 'https://kb.example' }),
      url: 'https://openrouter.ai/api/v1/chat/completions',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer or-secret',
        'HTTP-Referer': 'https://kb.example',
        'X-OpenRouter-Title': 'Krikbuzz Live',
        'X-OpenRouter-App-Visibility': 'hidden',
      },
      commentaryBody: { model: 'google/gemma-4-26b-a4b-it:free', messages: MESSAGES, temperature: 0.5, max_tokens: 2560, provider: { require_parameters: true }, response_format: objectFormat },
      moderationBody: { model: 'google/gemma-4-26b-a4b-it:free', messages: MESSAGES, temperature: 0, max_tokens: 1144, provider: { require_parameters: true }, response_format: objectFormat },
    },
    {
      name: 'openai',
      cfg: () => provider('custom', OPENAI),
      url: 'https://api.openai.com/v1/chat/completions',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer openai-secret' },
      commentaryBody: { model: 'gpt-4o-mini', messages: MESSAGES, temperature: 0.5, max_tokens: 1536, response_format: objectFormat },
      moderationBody: { model: 'gpt-4o-mini', messages: MESSAGES, temperature: 0, max_tokens: 120, response_format: objectFormat },
    },
    {
      name: 'ollama (keyless OpenAI-compatible server)',
      cfg: () => provider('custom'),
      url: 'http://localhost:11434/v1/chat/completions',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer none' },
      commentaryBody: { model: 'gpt-oss:20b', messages: MESSAGES, temperature: 0.5, max_tokens: 1536, response_format: objectFormat },
      moderationBody: { model: 'gpt-oss:20b', messages: MESSAGES, temperature: 0, max_tokens: 120, response_format: objectFormat },
    },
  ];

  it.each(cases)('$name: commentary and moderation requests', async ({ cfg, url, headers, commentaryBody, moderationBody }) => {
    const srv = server(() => ok(REPLY));
    const r = router([cfg()], srv);
    await r.completeJson(commentary, (v) => v);
    await r.completeJson(moderation, (v) => v);
    expect(srv.calls).toHaveLength(2);
    for (const c of srv.calls) {
      expect(c.url).toBe(url);
      expect(c.headers).toEqual(headers);
      expect(c.body).not.toHaveProperty('stream');
    }
    expect(srv.calls[0]!.body).toEqual(commentaryBody);
    expect(srv.calls[1]!.body).toEqual(moderationBody);
  });

  it('puts the schema shape the provider documents into response_format (json_schema providers: OpenAI shape without strict)', async () => {
    const srv = server(() => ok(REPLY));
    await router([provider('gemini')], srv).completeJson(commentary, (v) => v);
    expect(srv.calls[0]!.body.response_format).toEqual({ type: 'json_schema', json_schema: { name: 'commentary', schema: SCHEMA } });
    expect(srv.calls[0]!.body.response_format.json_schema).not.toHaveProperty('strict');
  });

  it('sends plain text requests without response_format and defaults to a small limit and low temperature', async () => {
    const srv = server(() => ok('hello'));
    await router([provider('custom')], srv).complete({ task: 'ask', system: 'SYS', user: 'USER' });
    expect(srv.calls[0]!.body).toEqual({ model: 'gpt-oss:20b', messages: MESSAGES, temperature: 0.2, max_tokens: 600 });
  });

  it('lets the owner override the JSON mode, token headroom and extra body per provider', () => {
    const g = provider('gemini', { GEMINI_JSON_MODE: 'json_object', GEMINI_TOKEN_HEADROOM: '0', GEMINI_EXTRA_BODY: '{"reasoning_effort":"minimal"}' });
    expect(g).toMatchObject({ jsonMode: 'json_object', tokenHeadroom: 0, extraBody: { reasoning_effort: 'minimal' } });
    expect(provider('cloudflare', { CLOUDFLARE_JSON_MODE: 'json_schema' }).jsonMode).toBe('json_schema');
    expect(provider('groq', { GROQ_JSON_MODE: 'json_schema' }).jsonMode).toBe('json_schema');
    expect(provider('openrouter', { OPENROUTER_JSON_MODE: 'none' }).jsonMode).toBe('none');
    expect(() => provider('gemini', { GEMINI_JSON_MODE: 'yaml' })).toThrowError(/GEMINI_JSON_MODE must be one of json_schema, json_object, none/);
    expect(() => provider('groq', { GROQ_TOKEN_HEADROOM: '-5' })).toThrowError(/GROQ_TOKEN_HEADROOM must be a whole number of at least 0/);
    expect(() => provider('groq', { GROQ_TOKEN_HEADROOM: '1.5' })).toThrowError(/GROQ_TOKEN_HEADROOM must be a whole number/);
  });

  it('uses the documented default model lists and falls back to them when the variable holds only separators', () => {
    expect(provider('gemini').models).toEqual(['gemini-3.5-flash-lite', 'gemini-3.6-flash', 'gemini-helium']);
    expect(provider('groq').models).toEqual(['openai/gpt-oss-20b', 'openai/gpt-oss-120b', 'qwen/qwen3.8-27b']);
    expect(provider('cloudflare').models).toEqual(['@cf/google/gemma-4-26b-a4b-it', '@cf/openai/gpt-oss-20b', '@cf/meta/llama-3.3-70b-instruct-fp8-fast']);
    expect(provider('openrouter').models).toEqual(['google/gemma-4-26b-a4b-it:free', 'google/gemma-4-31b-it:free', 'openrouter/free']);
    expect(provider('gemini', { GEMINI_MODEL: ' , ' }).models).toEqual(provider('gemini').models);
    expect(provider('gemini', { GEMINI_MODEL: 'gemini-4-neon, gemini-helium' }).models).toEqual(['gemini-4-neon', 'gemini-helium']);
  });

  it('keeps the request rates under the free limits published for each provider', () => {
    // Groq 10 RPM, OpenRouter :free 20 RPM, Workers AI text generation 300 RPM; Gemini publishes its limits only in AI Studio.
    const rpm = Object.fromEntries(load(KEYS).map((p) => [p.id, p.rpm]));
    expect(rpm).toMatchObject({ gemini: 12, groq: 9, cloudflare: 60, openrouter: 15 });
    expect(rpm.groq!).toBeLessThanOrEqual(10);
    expect(rpm.openrouter!).toBeLessThanOrEqual(20);
    expect(rpm.cloudflare!).toBeLessThanOrEqual(300);
  });
});

describe('Gemini', () => {
  const geminiError = (code: number, message: string, status: string, details: unknown[] = []) => [{ error: { code, message, status, ...(details.length ? { details } : {}) } }];
  const quota = (message: string, opts: { delay?: string; quotaId?: string } = {}) =>
    geminiError(429, message, 'RESOURCE_EXHAUSTED', [
      {
        '@type': 'type.googleapis.com/google.rpc.QuotaFailure',
        violations: [{ quotaMetric: 'generativelanguage.googleapis.com/generate_content_free_tier_requests', quotaId: opts.quotaId ?? 'GenerateRequestsPerMinutePerProjectPerModel-FreeTier', quotaValue: '15' }],
      },
      ...(opts.delay ? [{ '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: opts.delay }] : []),
    ]);

  it.each(['Please pass a valid API key', 'Missing or invalid Authorization header.', 'API key not valid. Please pass a valid API key.', 'API key expired. Please renew the API key.'])(
    'a wrong or missing key arrives as HTTP 400 INVALID_ARGUMENT ("%s"): a short pause first (a new key needs up to a minute), a long one if it persists',
    async (message) => {
      const srv = server(() => fail(400, geminiError(400, message, 'INVALID_ARGUMENT')));
      const r = router([provider('gemini')], srv);
      await expect(r.complete(ask)).rejects.toThrow(`HTTP 400 from gemini: ${message}`);
      expect(r.stats()[0]).toMatchObject({ available: false, openForMs: 60_000, errors: 1 });
      await unavailable(r.complete(ask));
      expect(srv.calls).toHaveLength(1); // paused: no hammering
      clock.t += 60_001;
      await unavailable(r.complete(ask));
      expect(srv.calls).toHaveLength(2);
      expect(r.stats()[0]).toMatchObject({ available: false, openForMs: 600_000 });
    },
  );

  it('a freshly created auth key answers 401 UNAUTHENTICATED for up to a minute: one short pause, then the provider simply works', async () => {
    let active = false;
    const unauthenticated = geminiError(401, 'Request had invalid authentication credentials. Expected OAuth 2 access token, login cookie or other valid authentication credential.', 'UNAUTHENTICATED');
    const srv = server(() => (active ? ok('hello') : fail(401, unauthenticated)));
    const r = router([provider('gemini')], srv);
    await unavailable(r.complete(ask));
    expect(r.stats()[0]).toMatchObject({ available: false, openForMs: 60_000 });
    clock.t += 60_001;
    active = true;
    await expect(r.complete(ask)).resolves.toMatchObject({ text: 'hello' });
    expect(r.stats()[0]).toMatchObject({ available: true, ok: 1 });
  });

  it('a key that worked and is then rejected is a long outage right away, and so is a rejection without the UNAUTHENTICATED status', async () => {
    let rejected = false;
    const srv = server(() => (rejected ? fail(401, geminiError(401, 'API key revoked', 'UNAUTHENTICATED')) : ok('hello')));
    const r = router([provider('gemini')], srv);
    await r.complete(ask);
    rejected = true;
    await unavailable(r.complete(ask));
    expect(r.stats()[0]!.openForMs).toBe(600_000);
    const plain = server(() => fail(401, 'unauthorized'));
    const p = router([provider('gemini')], plain);
    await unavailable(p.complete(ask));
    expect(p.stats()[0]!.openForMs).toBe(600_000);
  });

  it('treats 403 PERMISSION_DENIED (project restricted, free tier unavailable) as a long outage', async () => {
    const srv = server(() => fail(403, geminiError(403, 'Your project has been denied access. Please contact support.', 'PERMISSION_DENIED')));
    const r = router([provider('gemini')], srv);
    await unavailable(r.complete(ask));
    expect(r.stats()[0]).toMatchObject({ available: false, openForMs: 600_000 });
  });

  it.each([
    ['RetryInfo.retryDelay in the error details', quota('You exceeded your current quota.', { delay: '34s' }), undefined, 34_000],
    ['a fractional retryDelay', quota('You exceeded your current quota.', { delay: '27.5s' }), undefined, 27_500],
    ['"Please retry in 12.5s." in the message only', quota('You exceeded your current quota. Please retry in 12.5s.'), undefined, 12_500],
    ['a Retry-After header, which wins over the body', quota('Please retry in 12.5s.', { delay: '34s' }), { 'retry-after': '5' }, 5_000],
    ['no hint at all', quota('You exceeded your current quota.'), undefined, 30_000],
    ['a per-day quota, which will not lift in seconds', quota('You exceeded your current quota.', { delay: '34s', quotaId: 'GenerateRequestsPerDayPerProjectPerModel-FreeTier' }), undefined, 600_000],
  ])('429 RESOURCE_EXHAUSTED with %s pauses the provider for the right time', async (_name, body, headers, expectedMs) => {
    const srv = server(() => fail(429, body, headers));
    const r = router([provider('gemini')], srv);
    await unavailable(r.complete(ask));
    // A per-model daily quota is worth one try on each other model; a short limit is not.
    const tries = /PerModel/.test(JSON.stringify(body)) && expectedMs === 600_000 ? provider('gemini').models.length : 1;
    expect(r.stats()[0]).toMatchObject({ available: false, openForMs: expectedMs, rateLimited: tries });
    clock.t += expectedMs + 1;
    expect(r.canServe('ask')).toBe(true);
  });

  it('moves on to the next model when the quota text says "limit: 0" (a model with no free quota), and keeps the provider open', async () => {
    const srv = server((c) =>
      c.body.model === 'gemini-3.5-flash-lite'
        ? fail(429, quota('Quota exceeded for metric: generativelanguage.googleapis.com/generate_content_free_tier_requests, limit: 0, model: gemini-3.5-flash-lite'))
        : ok('fine'),
    );
    const r = router([provider('gemini')], srv);
    await expect(r.complete(ask)).resolves.toMatchObject({ text: 'fine', model: 'gemini-3.6-flash' });
    expect(srv.calls.map((c) => c.body.model)).toEqual(['gemini-3.5-flash-lite', 'gemini-3.6-flash']);
    expect(r.stats()[0]).toMatchObject({ available: true, model: 'gemini-3.6-flash' });
  });

  it('does the same when only the structured violation says quotaValue "0"', async () => {
    const noQuota = geminiError(429, 'You exceeded your current quota.', 'RESOURCE_EXHAUSTED', [{ '@type': 'type.googleapis.com/google.rpc.QuotaFailure', violations: [{ quotaId: 'GenerateRequestsPerMinutePerProjectPerModel-FreeTier', quotaValue: '0' }] }]);
    const srv = server((c) => (c.body.model === 'gemini-3.5-flash-lite' ? fail(429, noQuota) : ok('fine')));
    const r = router([provider('gemini')], srv);
    await expect(r.complete(ask)).resolves.toMatchObject({ model: 'gemini-3.6-flash' });
  });

  it.each([
    ['names the field', geminiError(400, 'Invalid JSON payload received. Unknown name "reasoning_effort": Cannot find field.', 'INVALID_ARGUMENT')],
    ['names the feature (minimal is rejected by gemini-3.8-flash and the other Gemini 4 models)', geminiError(400, "Thinking level 'minimal' is not supported by this model.", 'INVALID_ARGUMENT')],
  ])('a 400 that %s makes the router stop sending reasoning_effort and retry at once', async (_name, body) => {
    const srv = server((c) => ('reasoning_effort' in c.body ? fail(400, body) : ok('fine')));
    const r = router([provider('gemini')], srv);
    await expect(r.complete(ask)).resolves.toMatchObject({ text: 'fine', model: 'gemini-3.5-flash-lite' });
    expect(srv.calls).toHaveLength(2);
    expect(srv.calls[1]!.body).not.toHaveProperty('reasoning_effort');
    await r.complete(ask);
    expect(srv.calls[2]!.body).not.toHaveProperty('reasoning_effort'); // remembered
    expect(r.stats()[0]).toMatchObject({ available: true, ok: 2, errors: 1, adaptations: ['reasoning_effort not sent'] });
  });

  it('rejected structured output (a schema that is too complex for constrained decoding) turns JSON mode off and retries', async () => {
    const msg = geminiError(400, 'The specified schema produces a constraint that has too many states for serving. Simplify the schema.', 'INVALID_ARGUMENT');
    const srv = server((c) => (c.body.response_format ? fail(400, msg) : ok('{"a":1}')));
    const r = router([provider('gemini')], srv);
    await expect(r.completeJson(askJson, (v) => v)).resolves.toMatchObject({ value: { a: 1 } });
    expect(srv.calls.map((c) => 'response_format' in c.body)).toEqual([true, false]);
    expect(r.stats()[0]!.adaptations).toEqual(['JSON mode off']);
  });

  it('thinking tokens count against max_tokens: an answer cut off before it started is retried once with a bigger limit, which is then remembered', async () => {
    const srv = server((_c, n) => (n === 0 ? ok('', 'length') : ok('{"ok":true}')));
    const r = router([provider('gemini')], srv);
    await expect(r.completeJson(askJson, (v) => v)).resolves.toMatchObject({ value: { ok: true } });
    expect(srv.calls.map((c) => c.body.max_tokens)).toEqual([120 + 1024, 120 + 1024 + 1024]);
    await r.completeJson(askJson, (v) => v);
    expect(srv.calls[2]!.body.max_tokens).toBe(120 + 1024 + 1024);
    // a cut-off retry is not a sign of a sick provider: only the one failed attempt shows up in the counters
    expect(r.stats()[0]).toMatchObject({ available: true, ok: 2, errors: 1, adaptations: ['output limit raised by 1024 tokens'] });
  });

  it('retries a JSON reply that was cut off mid-way too, and stops raising the limit after three steps', async () => {
    const srv = server(() => ok('{"lines": [{"seq": 1, "te', 'length'));
    const r = router([provider('gemini')], srv);
    await expect(r.completeJson(askJson, (v) => v)).rejects.toBeInstanceOf(LlmUnavailableError);
    expect(srv.calls.map((c) => c.body.max_tokens)).toEqual([1144, 2168, 3192, 5240]);
    expect(r.stats()[0]).toMatchObject({ available: true, errors: 4 });
    expect(r.stats()[0]!.lastError).toMatch(/invalid reply/);
  });

  it('keeps a truncated plain-text answer instead of retrying it', async () => {
    const srv = server(() => ok('The bowler runs in and', 'length'));
    await expect(router([provider('gemini')], srv).complete(ask)).resolves.toMatchObject({ text: 'The bowler runs in and' });
    expect(srv.calls).toHaveLength(1);
  });
});

describe('Groq', () => {
  const groqLimit = (message: string, type = 'tokens') => ({ error: { message, type, code: 'rate_limit_exceeded' } });
  const tpm = 'Rate limit reached for model `openai/gpt-oss-20b` in organization `org_x` service tier `on_demand` on tokens per minute (TPM): Limit 8000, Used 7900, Requested 500. Please try again in 3.75s.';

  it.each([
    ['retry-after in seconds', fail(429, groqLimit(tpm), { 'retry-after': '4' }), 4_000],
    ['the duration in the message', fail(429, groqLimit(tpm)), 3_750],
    ['a minutes-and-seconds duration', fail(429, groqLimit(tpm.replace('3.75s', '1m30s'))), 90_000],
    ['a tokens-per-day limit', fail(429, groqLimit('Rate limit reached on tokens per day (TPD): Limit 200000, Used 199900, Requested 500. Please try again in 14m22.5s.')), 600_000],
    ['a requests-per-day limit announced by retry-after only', fail(429, groqLimit('Rate limit reached on requests per day (RPD): Limit 100, Used 100, Requested 1.', 'requests'), { 'retry-after': '3000' }), 600_000],
  ])('429 with %s', async (_name, reply, expectedMs) => {
    const srv = server(() => reply);
    const r = router([provider('groq')], srv);
    await unavailable(r.complete(ask));
    expect(r.stats()[0]).toMatchObject({ available: false, openForMs: expectedMs });
  });

  it('401 invalid_api_key opens the provider for ten minutes and reports the message, not the raw JSON', async () => {
    const srv = server(() => fail(401, { error: { message: 'Invalid API Key', type: 'invalid_request_error', code: 'invalid_api_key' } }));
    const r = router([provider('groq')], srv);
    await expect(r.complete(ask)).rejects.toThrow('HTTP 401 from groq: Invalid API Key');
    expect(r.stats()[0]).toMatchObject({ available: false, openForMs: 600_000 });
  });

  it('json_validate_failed is one bad generation, not a missing feature: this request goes on without JSON mode and the next one tries it again', async () => {
    const bad = { error: { message: "Failed to generate JSON. Please adjust your prompt. See 'failed_generation' for more details.", type: 'invalid_request_error', code: 'json_validate_failed', failed_generation: '{"ok":' } };
    const srv = server((c, n) => (n === 0 ? fail(400, bad) : ok(`{"n":${n}}`)));
    const r = router([provider('groq')], srv);
    await expect(r.completeJson(askJson, (v) => v)).resolves.toMatchObject({ value: { n: 1 } });
    await expect(r.completeJson(askJson, (v) => v)).resolves.toMatchObject({ value: { n: 2 } });
    expect(srv.calls.map((c) => c.body.response_format)).toEqual([objectFormat, undefined, objectFormat]);
    expect(r.stats()[0]!.adaptations).toEqual([]);
  });

  it('a model that does not take reasoning_effort loses it and the request is retried on the same model', async () => {
    const srv = server((c) => ('reasoning_effort' in c.body ? fail(400, { error: { message: '`reasoning_effort` is not supported with this model', type: 'invalid_request_error' } }) : ok('fine')));
    const r = router([provider('groq')], srv);
    await expect(r.complete(ask)).resolves.toMatchObject({ text: 'fine', model: 'openai/gpt-oss-20b' });
    expect(srv.calls[1]!.body).toEqual({ model: 'openai/gpt-oss-20b', messages: MESSAGES, temperature: 0, max_completion_tokens: 632 });
  });

  it('a decommissioned model moves on to the next one', async () => {
    const gone = { error: { message: 'The model `openai/gpt-oss-20b` has been decommissioned and is no longer supported. Please refer to https://console.groq.com/docs/deprecations for a recommendation on which model to use instead.', type: 'invalid_request_error', code: 'model_decommissioned' } };
    const srv = server((c) => (c.body.model === 'openai/gpt-oss-20b' ? fail(400, gone) : ok('fine')));
    const r = router([provider('groq')], srv);
    await expect(r.complete(ask)).resolves.toMatchObject({ model: 'openai/gpt-oss-120b' });
  });
});

describe('OpenRouter', () => {
  const orError = (code: number, message: string, metadata?: Record<string, unknown>) => ({ error: { code, message, ...(metadata ? { metadata } : {}) } });

  it('a free-model 429 carries only X-RateLimit-Reset (epoch milliseconds): the provider waits until then', async () => {
    const srv = server(() => fail(429, orError(429, 'Rate limit exceeded: free-models-per-min', { error_type: 'rate_limit_exceeded' }), { 'x-ratelimit-reset': String(clock.t + 45_000) }));
    const r = router([provider('openrouter')], srv);
    await unavailable(r.complete(ask));
    expect(r.stats()[0]).toMatchObject({ available: false, openForMs: 45_000 });
  });

  it('the daily free-model cap (50 or 1000 requests) pauses the provider for the full ten minutes', async () => {
    const srv = server(() => fail(429, orError(429, 'Rate limit exceeded: free-models-per-day. Add 10 credits to unlock 1000 free model requests per day', { error_type: 'rate_limit_exceeded' }), { 'x-ratelimit-reset': String(clock.t + 3 * 3_600_000) }));
    const r = router([provider('openrouter')], srv);
    await unavailable(r.complete(ask));
    expect(r.stats()[0]).toMatchObject({ available: false, openForMs: 600_000 });
  });

  it('Retry-After wins over X-RateLimit-Reset', async () => {
    const srv = server(() => fail(429, orError(429, 'Rate limit exceeded'), { 'retry-after': '9', 'x-ratelimit-reset': String(clock.t + 45_000) }));
    const r = router([provider('openrouter')], srv);
    await unavailable(r.complete(ask));
    expect(r.stats()[0]!.openForMs).toBe(9_000);
  });

  it('understands a Retry-After HTTP date', async () => {
    const srv = server(() => fail(429, 'slow down', { 'retry-after': 'Sat, 26 Dec 2026 14:00:30 GMT' }));
    const r = router([provider('openrouter')], srv);
    await unavailable(r.complete(ask));
    expect(r.stats()[0]!.openForMs).toBe(30_000);
  });

  it('negative credits answer 402 even for :free models: short pause, no key alarm', async () => {
    const srv = server(() => fail(402, orError(402, 'Insufficient credits. Add more using https://openrouter.ai/credits')));
    const r = router([provider('openrouter')], srv);
    await unavailable(r.complete(ask));
    expect(r.stats()[0]).toMatchObject({ available: false, openForMs: 30_000, rateLimited: 1 });
  });

  it('a free model hidden by the privacy settings (404 "data policy") or by routing requirements moves on to the next model', async () => {
    const srv = server((c) =>
      c.body.model === 'google/gemma-4-26b-a4b-it:free'
        ? fail(404, orError(404, 'No endpoints found matching your data policy (Free model publication). Configure: https://openrouter.ai/settings/privacy'))
        : c.body.model === 'google/gemma-4-31b-it:free'
          ? fail(404, orError(404, 'No endpoints found that support the requested parameters'))
          : ok('fine'),
    );
    const r = router([provider('openrouter')], srv);
    await expect(r.complete(ask)).resolves.toMatchObject({ model: 'openrouter/free' });
    expect(srv.calls.map((c) => c.body.model)).toEqual(['google/gemma-4-26b-a4b-it:free', 'google/gemma-4-31b-it:free', 'openrouter/free']);
  });

  it('reads the upstream provider\'s complaint from error.metadata.raw and drops the offending parameter', async () => {
    const raw = JSON.stringify({ error: { message: "Unsupported parameter: 'temperature' is not supported with this model." } });
    const srv = server((c) => ('temperature' in c.body ? fail(400, orError(400, 'Provider returned error', { raw, provider_name: 'Example' })) : ok('fine')));
    const r = router([provider('openrouter')], srv);
    await expect(r.complete(ask)).resolves.toMatchObject({ text: 'fine' });
    expect(srv.calls[1]!.body).not.toHaveProperty('temperature');
    expect(srv.calls[1]!.body.provider).toEqual({ require_parameters: true }); // routing preferences are never dropped
  });

  it('reasoning models that spend max_tokens thinking return an empty answer with finish_reason length: the limit is raised', async () => {
    const srv = server((_c, n) => (n === 0 ? ok(null, 'length') : ok('{"ok":true}')));
    const r = router([provider('openrouter')], srv);
    await expect(r.completeJson(askJson, (v) => v)).resolves.toMatchObject({ value: { ok: true } });
    expect(srv.calls.map((c) => c.body.max_tokens)).toEqual([1144, 2168]);
  });
});

describe('Cloudflare Workers AI', () => {
  const cf = (code: number, message: string) => ({ result: null, success: false, errors: [{ code, message }], messages: [] });

  it('401 "Authentication error" (a wrong token or account id) opens the provider for ten minutes', async () => {
    const srv = server(() => fail(401, cf(10000, 'Authentication error')));
    const r = router([provider('cloudflare')], srv);
    await expect(r.complete(ask)).rejects.toThrow('HTTP 401 from cloudflare: Authentication error');
    expect(r.stats()[0]).toMatchObject({ available: false, openForMs: 600_000 });
  });

  it.each([
    ['410 5028 model deprecated', fail(410, cf(5028, '`@cf/google/gemma-4-26b-a4b-it` was deprecated on 2026-12-01. See the model catalog for alternatives.'))],
    ['400 5007 no such model', fail(400, cf(5007, 'No such model `@cf/google/gemma-4-26b-a4b-it` or task'))],
    ['404 3042 invalid model id', fail(404, cf(3042, 'The model name is invalid'))],
    ['403 5035 model needs the Workers Paid plan', fail(403, cf(5035, 'This model requires a Workers Paid plan. See pricing for details.'))],
    ['403 5016 licence not accepted', fail(403, cf(5016, 'User has not agreed to Llama3.2 model terms'))],
  ])('%s: that model is skipped, the key is not blamed and the provider stays open', async (_name, reply) => {
    const srv = server((c) => (c.body.model === '@cf/google/gemma-4-26b-a4b-it' ? reply : ok('fine')));
    const r = router([provider('cloudflare')], srv);
    await expect(r.complete(ask)).resolves.toMatchObject({ text: 'fine', model: '@cf/openai/gpt-oss-20b' });
    expect(r.stats()[0]).toMatchObject({ available: true, model: '@cf/openai/gpt-oss-20b' });
    await r.complete(ask);
    expect(srv.calls.at(-1)!.body.model).toBe('@cf/openai/gpt-oss-20b');
  });

  it('429 3036 "daily free allocation of 10,000 neurons" will not lift in seconds: paused for the full ten minutes', async () => {
    const srv = server(() => fail(429, cf(3036, "You have used up your daily free allocation of 10,000 neurons. Please upgrade to Cloudflare's Workers Paid plan if you would like to continue usage.")));
    const r = router([provider('cloudflare')], srv);
    await unavailable(r.complete(ask));
    expect(r.stats()[0]).toMatchObject({ available: false, openForMs: 600_000, rateLimited: 1 });
  });

  it('429 3040 "Capacity temporarily exceeded" is an ordinary short pause', async () => {
    const srv = server(() => fail(429, cf(3040, 'Capacity temporarily exceeded, please try again.')));
    const r = router([provider('cloudflare')], srv);
    await unavailable(r.complete(ask));
    expect(r.stats()[0]!.openForMs).toBe(30_000);
  });

  it('JSON mode may hand back the reply as an already parsed object instead of a string', async () => {
    const srv = server(() => ok({ lines: [{ seq: 1, text: 'FOUR!' }] }));
    const out = await router([provider('cloudflare')], srv).completeJson(askJson, (v) => v as { lines: unknown[] });
    expect(out.value).toEqual({ lines: [{ seq: 1, text: 'FOUR!' }] });
    expect(srv.calls[0]!.body).not.toHaveProperty('response_format');
  });

  it('joins a reply delivered as content parts', async () => {
    const srv = server(() => ok([{ type: 'text', text: '{"a":' }, { type: 'text', text: '1}' }]));
    const out = await router([provider('cloudflare')], srv).completeJson(askJson, (v) => v);
    expect(out.value).toEqual({ a: 1 });
  });
});

describe('OpenAI and other OpenAI-compatible servers', () => {
  const openai = (message: string, code: string | null = null, param: string | null = null) => ({ error: { message, type: 'invalid_request_error', param, code } });
  const maxTokens = "Unsupported parameter: 'max_tokens' is not supported with this model. Use 'max_completion_tokens' instead.";
  const temperature = "Unsupported value: 'temperature' does not support 0.2 with this model. Only the default (1) value is supported.";

  it('a model that wants max_completion_tokens is not mistaken for a missing model: the field is renamed and the same model retried', async () => {
    const srv = server((c) => ('max_tokens' in c.body ? fail(400, openai(maxTokens, 'unsupported_parameter', 'max_tokens')) : ok('fine')));
    const r = router([provider('custom', { ...OPENAI, OPENAI_COMPAT_MODEL: 'gpt-6-luna,gpt-4o-mini' })], srv);
    await expect(r.complete(ask)).resolves.toMatchObject({ text: 'fine', model: 'gpt-6-luna' });
    expect(srv.calls[1]!.body).toEqual({ model: 'gpt-6-luna', messages: MESSAGES, temperature: 0, max_completion_tokens: 120 });
    await r.complete(ask);
    expect(srv.calls[2]!.body).toHaveProperty('max_completion_tokens', 120); // remembered: no more failed first attempts
    expect(srv.calls).toHaveLength(3);
    expect(r.stats()[0]).toMatchObject({ model: 'gpt-6-luna', adaptations: ['output limit sent as max_completion_tokens'] });
  });

  it('reasoning models reject temperature: it is dropped for good', async () => {
    const srv = server((c) => ('temperature' in c.body ? fail(400, openai(temperature, 'unsupported_value', 'temperature')) : ok('fine')));
    const r = router([provider('custom', OPENAI)], srv);
    await expect(r.complete({ ...ask, temperature: 0.2 })).resolves.toMatchObject({ text: 'fine' });
    expect(srv.calls[1]!.body).toEqual({ model: 'gpt-4o-mini', messages: MESSAGES, max_tokens: 120 });
    await r.complete(ask);
    expect(srv.calls[2]!.body).not.toHaveProperty('temperature');
  });

  it('copes with a model that rejects both at once, one retry per change', async () => {
    const srv = server((c) => {
      if ('max_tokens' in c.body) return fail(400, openai(maxTokens));
      if ('temperature' in c.body) return fail(400, openai(temperature));
      return ok('{"fine":true}');
    });
    const r = router([provider('custom', OPENAI)], srv);
    await expect(r.completeJson(askJson, (v) => v)).resolves.toMatchObject({ value: { fine: true } });
    expect(srv.calls).toHaveLength(3);
    expect(srv.calls[2]!.body).toEqual({ model: 'gpt-4o-mini', messages: MESSAGES, max_completion_tokens: 120, response_format: objectFormat });
    expect(r.stats()[0]).toMatchObject({ available: true, ok: 1, errors: 2 });
  });

  it('omits the output limit when the server accepts neither field name', async () => {
    const srv = server((c) => {
      if ('max_tokens' in c.body) return fail(400, openai("Unsupported parameter: 'max_tokens'."));
      if ('max_completion_tokens' in c.body) return fail(400, openai("Unknown parameter: 'max_completion_tokens'."));
      return ok('fine');
    });
    const r = router([provider('custom', OPENAI)], srv);
    await expect(r.complete(ask)).resolves.toMatchObject({ text: 'fine' });
    expect(srv.calls.map((c) => Object.keys(c.body).filter((k) => k.startsWith('max_')))).toEqual([['max_tokens'], ['max_completion_tokens'], []]);
  });

  it('never loops on a complaint it cannot fix', async () => {
    const srv = server(() => fail(400, openai("Unsupported parameter: 'temperature'.")));
    const r = router([provider('custom', OPENAI)], srv);
    await unavailable(r.complete(ask));
    expect(srv.calls).toHaveLength(2); // the second try already had no temperature; nothing else to change
    expect(r.stats()[0]).toMatchObject({ available: true, errors: 2 });
  });

  it.each([
    ['OpenAI unrecognized argument', 400, openai('Unrecognized request argument supplied: reasoning_effort')],
    ['OpenAI unsupported parameter', 400, openai("Unsupported parameter: 'reasoning_effort' is not supported with this model.", 'unsupported_parameter', 'reasoning_effort')],
    ['FastAPI/vLLM extra field', 422, { detail: [{ type: 'extra_forbidden', loc: ['body', 'reasoning_effort'], msg: 'Extra inputs are not permitted', input: 'low' }] }],
  ])('%s: an extra_body key the server does not know is dropped', async (_name, status, body) => {
    const srv = server((c) => ('reasoning_effort' in c.body ? fail(status, body) : ok('fine')));
    const r = router([provider('custom', { OPENAI_COMPAT_EXTRA_BODY: '{"reasoning_effort":"low"}' })], srv);
    await expect(r.complete(ask)).resolves.toMatchObject({ text: 'fine' });
    expect(srv.calls[1]!.body).not.toHaveProperty('reasoning_effort');
    expect(r.stats()[0]!.adaptations).toEqual(['reasoning_effort not sent']);
  });

  it.each([
    ['Gemma on Google AI Studio', 'Developer instruction is not enabled for models/gemma-3-27b-it'],
    ['a chat template without a system role', 'System role not supported'],
    ['Mistral-style templates', 'Conversation roles must alternate user/assistant/user/assistant/...'],
    ['a message about system messages', 'System messages are not supported by this model'],
  ])('%s: the system prompt is folded into the user message and the request retried', async (_name, message) => {
    const srv = server((c) => (c.body.messages.some((m: { role: string }) => m.role === 'system') ? fail(400, openai(message)) : ok('fine')));
    const r = router([provider('custom')], srv);
    await expect(r.complete(ask)).resolves.toMatchObject({ text: 'fine' });
    expect(srv.calls[1]!.body.messages).toEqual([{ role: 'user', content: 'SYS\n\nUSER' }]);
    await r.complete(ask);
    expect(srv.calls[2]!.body.messages).toEqual([{ role: 'user', content: 'SYS\n\nUSER' }]);
    expect(r.stats()[0]!.adaptations).toEqual(['system prompt folded into the user message']);
  });

  it('Ollama: a model that is not pulled (404) is a missing model, and a keyless server needs no Authorization secret', async () => {
    const srv = server((c) => (c.body.model === 'gpt-oss:20b' ? fail(404, { error: { message: "model 'gpt-oss:20b' not found" } }) : ok('fine')));
    const r = router([provider('custom', { OPENAI_COMPAT_MODEL: 'gpt-oss:20b,llama3.2' })], srv);
    await expect(r.complete(ask)).resolves.toMatchObject({ model: 'llama3.2' });
    expect(srv.calls[0]!.headers.Authorization).toBe('Bearer none');
  });

  it.each([
    'The model `gpt-9` does not exist or you do not have access to it.',
    'invalid model ID',
    'Unsupported model: gpt-9',
    'The model `gpt-9` has been decommissioned and is no longer supported.',
  ])('a 400 about the model itself ("%s") moves on to the next model id', async (message) => {
    const srv = server((c) => (c.body.model === 'gpt-9' ? fail(400, openai(message)) : ok('fine')));
    const r = router([provider('custom', { OPENAI_COMPAT_MODEL: 'gpt-9,gpt-6-luna' })], srv);
    await expect(r.complete(ask)).resolves.toMatchObject({ model: 'gpt-6-luna' });
    expect(r.stats()[0]!.adaptations).toEqual([]);
  });

  it('adaptations are retries within one request: they never trip the circuit breaker', async () => {
    const srv = server((c) => {
      if ('max_tokens' in c.body) return fail(400, openai(maxTokens));
      if ('temperature' in c.body) return fail(400, openai(temperature));
      return ok('fine');
    });
    const r = router([provider('custom', OPENAI)], srv);
    for (let i = 0; i < 3; i++) await r.complete(ask);
    expect(srv.calls).toHaveLength(5); // 3 for the first request, one each for the rest
    expect(r.stats()[0]).toMatchObject({ available: true, ok: 3, errors: 2 });
  });
});

describe('error messages', () => {
  it.each([
    ['OpenAI', { error: { message: 'Incorrect API key provided: sk-abc***', type: 'invalid_request_error', code: 'invalid_api_key' } }, 'Incorrect API key provided: sk-abc***'],
    ['Gemini (array)', [{ error: { code: 503, message: 'The model is overloaded. Please try again later.', status: 'UNAVAILABLE' } }], 'The model is overloaded. Please try again later.'],
    ['Cloudflare (errors[])', { result: null, success: false, errors: [{ code: 3007, message: 'Request timeout' }], messages: [] }, 'Request timeout'],
    ['OpenRouter (metadata.raw)', { error: { code: 502, message: 'Provider returned error', metadata: { raw: 'upstream said no' } } }, 'Provider returned error upstream said no'],
    ['FastAPI (detail string)', { detail: 'Model is loading' }, 'Model is loading'],
  ])('%s errors are reported by their message, not as raw JSON', async (_name, body, shown) => {
    const srv = server(() => fail(503, body));
    const r = router([provider('custom')], srv);
    await expect(r.complete(ask)).rejects.toThrow(`HTTP 503 from custom: ${shown}`);
  });

  it('keeps plain-text bodies and cuts long ones', async () => {
    const srv = server(() => fail(500, `${'x'.repeat(500)}`));
    const r = router([provider('custom')], srv);
    await expect(r.complete(ask)).rejects.toThrow(`HTTP 500 from custom: ${'x'.repeat(200)}`);
    expect(r.stats()[0]!.lastError!.length).toBeLessThanOrEqual(200);
  });
});
