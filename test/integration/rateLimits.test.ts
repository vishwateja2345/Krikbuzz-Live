// Rate limits at the HTTP layer: per IP for sign-up and login, per fan for predictions, questions, chat and admin deliveries.
import { afterAll, describe, expect, it } from 'vitest';
import { createManualMatch, startTestServer, type TestServer } from '../helpers/server';
import { sleep, unique } from '../helpers/contract';

const servers: TestServer[] = [];
async function boot(env: Record<string, string>, extra: { relaxLimits?: boolean } = {}): Promise<TestServer> {
  const srv = await startTestServer({ simEnabled: false, relaxLimits: extra.relaxLimits ?? true, env });
  servers.push(srv);
  return srv;
}

afterAll(async () => {
  await Promise.all(servers.map((s) => s.stop()));
});

const credentials = () => ({ email: `rl.${unique()}@example.com`, password: 'Str0ng-pass-123', name: 'Limited' });

describe('sign-up and login: per IP', () => {
  it('allows AUTH_RATE_LIMIT attempts per window across sign-up and login, failures included, then answers 429 with Retry-After', async () => {
    const srv = await boot({ AUTH_RATE_LIMIT: '4', AUTH_RATE_WINDOW_MS: '60000' }, { relaxLimits: false });
    const first = credentials();
    expect((await srv.postJson('/api/auth/signup', first)).status).toBe(201);
    expect((await srv.postJson('/api/auth/signup', credentials())).status).toBe(201);
    expect((await srv.postJson('/api/auth/login', { email: first.email, password: 'wrong-wrong' })).status).toBe(401);
    const accepted = await srv.postJson('/api/auth/login', { email: first.email, password: first.password });
    expect(accepted.status).toBe(200);
    const limited = await srv.postJson('/api/auth/signup', credentials());
    expect(limited.status).toBe(429);
    expect(limited.json).toMatchObject({ error: 'rate_limited', retryAfterSeconds: expect.any(Number) });
    const retryAfter = Number(limited.headers.get('retry-after'));
    expect(retryAfter).toBeGreaterThanOrEqual(1);
    expect(retryAfter).toBeLessThanOrEqual(60);
    expect((await srv.postJson('/api/auth/login', { email: first.email, password: first.password })).status).toBe(429);
    // Reading who you are is not an attempt.
    expect((await srv.getJson('/api/auth/me', accepted.json.token)).status).toBe(200);
  });

  it('lets attempts through again once the window has passed', async () => {
    // Two seconds, so three sign-ups (about 100 ms each) cannot straddle the window even on a busy machine.
    const srv = await boot({ AUTH_RATE_LIMIT: '2', AUTH_RATE_WINDOW_MS: '2000' }, { relaxLimits: false });
    expect((await srv.postJson('/api/auth/signup', credentials())).status).toBe(201);
    expect((await srv.postJson('/api/auth/signup', credentials())).status).toBe(201);
    expect((await srv.postJson('/api/auth/signup', credentials())).status).toBe(429);
    await sleep(2300);
    expect((await srv.postJson('/api/auth/signup', credentials())).status).toBe(201);
  });

  it('cannot be dodged with a spoofed X-Forwarded-For when the server is not behind a proxy', async () => {
    const srv = await boot({ AUTH_RATE_LIMIT: '2', AUTH_RATE_WINDOW_MS: '60000' }, { relaxLimits: false });
    const send = (ip: string) => srv.request('POST', '/api/auth/signup', { body: credentials(), headers: { 'x-forwarded-for': ip } });
    expect((await send('198.51.100.1')).status).toBe(201);
    expect((await send('198.51.100.2')).status).toBe(201);
    expect((await send('198.51.100.3')).status).toBe(429);
  });

  it('counts each client address on its own when TRUST_PROXY is on', async () => {
    const srv = await boot({ AUTH_RATE_LIMIT: '2', AUTH_RATE_WINDOW_MS: '60000', TRUST_PROXY: 'true' }, { relaxLimits: false });
    const send = (ip: string) => srv.request('POST', '/api/auth/signup', { body: credentials(), headers: { 'x-forwarded-for': ip } });
    expect((await send('198.51.100.1')).status).toBe(201);
    expect((await send('198.51.100.1')).status).toBe(201);
    expect((await send('198.51.100.1')).status).toBe(429);
    expect((await send('198.51.100.2')).status).toBe(201);
    expect((await send('10.0.0.1, 198.51.100.1')).status).toBe(429);
  });
});

describe('predictions, questions, chat and deliveries: per fan', () => {
  it('limits predictions per fan, counts only well-formed requests, and does not touch other fans', async () => {
    const srv = await boot({ PREDICT_RATE_LIMIT: '3', PREDICT_RATE_WINDOW_MS: '60000' });
    const id = await createManualMatch(srv, 20);
    const [busy, calm] = await Promise.all([srv.signup(), srv.signup()]);
    const predict = (who: typeof busy, body: unknown) => srv.postJson(`/api/matches/${id}/predictions`, body, who.token);
    for (let i = 0; i < 6; i++) expect((await predict(busy, {})).status, 'malformed bodies are not charged').toBe(400);
    expect((await predict(busy, { innings: 1, over: 0, bucket: '0-5' })).status).toBe(201);
    expect((await predict(busy, { innings: 1, over: 0, bucket: '0-5' })).status).toBe(409);
    expect((await predict(busy, { innings: 1, over: 1, bucket: '99' })).status).toBe(422);
    const limited = await predict(busy, { innings: 1, over: 2, bucket: '0-5' });
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
    expect((await predict(calm, { innings: 1, over: 2, bucket: '6-10' })).status).toBe(201);
  });

  it('limits questions per fan and per address for anonymous callers', async () => {
    const srv = await boot({ ASK_RATE_LIMIT: '2', ASK_RATE_WINDOW_MS: '60000' });
    const id = await createManualMatch(srv, 2);
    const ask = (token?: string) => srv.postJson(`/api/matches/${id}/ask`, { question: 'what is the score?' }, token);
    const [one, two] = await Promise.all([srv.signup(), srv.signup()]);
    expect((await ask(one.token)).status).toBe(200);
    expect((await ask(one.token)).status).toBe(200);
    const limited = await ask(one.token);
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
    expect((await ask(two.token)).status).toBe(200);
    expect((await ask()).status).toBe(200);
    expect((await ask()).status).toBe(200);
    expect((await ask()).status).toBe(429);
  });

  it('bounds even blocked chat attempts: a flood of abuse gets 429 instead of 422 after four times the allowance', async () => {
    const srv = await boot({});
    const id = await createManualMatch(srv, 2);
    const who = await srv.signup();
    const statuses: number[] = [];
    for (let i = 0; i < 22; i++) statuses.push((await srv.postJson(`/api/matches/${id}/chat`, { text: 'you absolute idiot, go and die, worthless loser' }, who.token)).status);
    expect(statuses.slice(0, 20).every((s) => s === 422)).toBe(true);
    expect(statuses.slice(20)).toEqual([429, 429]);
  });

  it('limits admin deliveries to 30 per 10 seconds', async () => {
    const srv = await boot({});
    const id = await createManualMatch(srv, 20);
    const token = await srv.adminToken();
    const statuses: number[] = [];
    for (let i = 0; i < 32; i++) statuses.push((await srv.postJson(`/api/matches/${id}/simulate`, { event: 'dot' }, token)).status);
    expect(statuses.filter((s) => s === 200)).toHaveLength(30);
    expect(statuses.slice(30)).toEqual([429, 429]);
  });
});
