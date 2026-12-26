import pino from 'pino';
import { describe, expect, it } from 'vitest';
import type { AiProviderConfig } from '../../src/server/config';
import { LlmRouter, LlmUnavailableError, type LlmRequest } from '../../src/server/ai/llm';

const cfg: AiProviderConfig = {
  id: 'groq', baseUrl: 'https://groq.test/v1', apiKey: 'k', models: ['small', 'big'], rpm: 1000, maxConcurrent: 3,
  jsonMode: 'json_object', extraBody: {}, headers: {}, allowUserText: true,
};
const ask: LlmRequest = { task: 'ask', system: 's', user: 'u' };
const commentary: LlmRequest = { ...ask, task: 'commentary' };
const daily = (model: string) =>
  new Response(JSON.stringify({ error: { message: `Rate limit reached for model \`${model}\` in organization \`org_x\` service tier \`on_demand\` on requests per day (RPD): Limit 100, Used 100, Requested 1. Please try again in 14m24s.` } }), { status: 429 });
const ok = (headers?: Record<string, string>) => new Response(JSON.stringify({ choices: [{ message: { content: 'fine' }, finish_reason: 'stop' }] }), { headers });

function setup(reply: (model: string) => Response) {
  const clock = { t: 1_000_000_000 };
  const calls: string[] = [];
  const fetchImpl = (async (_url: unknown, init?: RequestInit) => {
    const { model } = JSON.parse(String(init?.body)) as { model: string };
    calls.push(model);
    return reply(model);
  }) as typeof fetch;
  return { clock, calls, router: new LlmRouter([cfg], pino({ level: 'silent' }), fetchImpl, () => clock.t) };
}

describe('daily limits per model', () => {
  it('answers from the next model at once, and returns to the preferred one later', async () => {
    let spent = true;
    const { router, calls, clock } = setup((m) => (m === 'small' && spent ? daily(m) : ok()));
    expect((await router.complete(ask)).model).toBe('big');
    expect((await router.complete(ask)).model).toBe('big');
    expect(calls).toEqual(['small', 'big', 'big']);
    expect(router.stats()[0]).toMatchObject({ available: true, model: 'big' });
    spent = false;
    clock.t += 10 * 60_000 + 1;
    expect((await router.complete(ask)).model).toBe('small');
  });

  it('pauses the provider once every model is spent', async () => {
    const { router, calls } = setup(daily);
    await expect(router.complete(ask)).rejects.toBeInstanceOf(LlmUnavailableError);
    expect(calls).toEqual(['small', 'big']);
    expect(router.canServe('ask')).toBe(false);
    await expect(router.complete(ask)).rejects.toBeInstanceOf(LlmUnavailableError);
    expect(calls).toHaveLength(2);
  });
});

describe('commentary leaves part of the reported allowance', () => {
  const headers = (remaining: number) => ({ 'x-ratelimit-limit-requests': '100', 'x-ratelimit-remaining-requests': String(remaining), 'x-ratelimit-reset-requests': '10h0m0s' });

  it('moves to the next model, then stops, while questions are still served', async () => {
    const left: Record<string, number> = { small: 42, big: 42 };
    const { router, calls, clock } = setup((m) => ok(headers(--left[m]!)));
    for (let i = 0; i < 4; i++) await router.complete(commentary);
    expect(calls).toEqual(['small', 'small', 'big', 'big']);
    expect(router.canServe('commentary')).toBe(false);
    await expect(router.complete(commentary)).rejects.toBeInstanceOf(LlmUnavailableError);
    expect((await router.complete(ask)).model).toBe('small');
    // Ten hours refill 61 requests, so after an hour there is room again.
    clock.t += 60 * 60_000;
    expect(router.canServe('commentary')).toBe(true);
  });

  it('ignores missing or malformed headers', async () => {
    const { router } = setup(() => ok({ 'x-ratelimit-limit-requests': '100', 'x-ratelimit-remaining-requests': 'soon' }));
    await router.complete(commentary);
    expect(router.canServe('commentary')).toBe(true);
  });
});

describe('per-minute limits per model', () => {
  const reject = (message: string) => new Response(JSON.stringify({ error: { message } }), { status: 429 });
  const minute = (m: string) => reject(`Rate limit reached for model \`${m}\` on output tokens per minute (OTPM): Limit 1000, Used 674, Requested 600. Please try again in 16s.`);
  const tooLarge = (m: string) => reject(`Request too large for model \`${m}\` on output tokens per minute (OTPM): Limit 1000, Requested 2048.`);

  it('rests only the busy model, answers from the next one and comes back after the wait', async () => {
    let busy = true;
    const { router, calls, clock } = setup((m) => (m === 'small' && busy ? minute(m) : ok()));
    expect((await router.complete(ask)).model).toBe('big');
    expect(router.stats()[0]!.available).toBe(true);
    busy = false;
    clock.t += 16_000 + 1000;
    expect((await router.complete(ask)).model).toBe('small');
    expect(calls).toEqual(['small', 'big', 'small']);
  });

  it('pauses the provider for the wait when every model is busy', async () => {
    const { router } = setup(minute);
    await expect(router.complete(ask)).rejects.toBeInstanceOf(LlmUnavailableError);
    expect(router.canServe('ask')).toBe(false);
  });

  it('a commentary batch that can never fit does not stop questions on the same model', async () => {
    let batch = true;
    const { router, calls } = setup((m) => (batch ? tooLarge(m) : ok()));
    await expect(router.complete(commentary)).rejects.toBeInstanceOf(LlmUnavailableError);
    expect(calls).toEqual(['small', 'big']);
    expect(router.canServe('commentary')).toBe(false);
    batch = false;
    expect((await router.complete(ask)).model).toBe('small');
  });
});
