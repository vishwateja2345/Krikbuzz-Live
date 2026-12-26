/*
 * SEC review - input validation at the HTTP boundary: values the database cannot store must be a 400, never a 500
 * (an unauthenticated caller can otherwise fill the error log and trip 5xx alerting), and ambiguous coercions must not
 * silently create state.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startApp, type Running } from './harness';

let app: Running;
let token: string;

beforeAll(async () => {
  app = await startApp({ env: { PREDICT_RATE_LIMIT: '1000' } });
  token = (await app.signup()).token;
});
afterAll(async () => {
  await app.close();
});

describe('SEC-INPUT', () => {
  it('Regression [L]: ?before= and ?game= beyond the integer column range are 400, not 500', async () => {
    const statuses: Record<string, number> = {};
    for (const p of [
      '/api/matches/demo/chat?before=2147483648',
      '/api/matches/demo/chat?before=9999999999999',
      '/api/matches/demo/summaries?game=2147483648',
      '/api/matches/demo/summaries?game=99999999999',
    ]) {
      statuses[p] = (await app.call('GET', p)).status;
    }
    expect(Object.entries(statuses).filter(([, s]) => s >= 500), JSON.stringify(statuses)).toEqual([]);
  });

  it('Regression [L]: NUL bytes in JSON bodies are 4xx on every public endpoint', async () => {
    const nul = 'a\u0000b';
    const probes: Array<[string, unknown, string | undefined]> = [
      ['/api/auth/login', { email: `${nul}@example.com`, password: 'whatever12' }, undefined],
      ['/api/auth/signup', { email: 'nul@example.com', password: 'whatever12', name: nul }, undefined],
      ['/api/matches/demo/chat', { text: `hello ${nul} world nice shot` }, token],
      ['/api/matches/demo/ask', { question: `who is the ${nul} top scorer` }, token],
      ['/api/matches/demo/predictions', { innings: 1, over: 1, bucket: `0-5${nul}` }, token],
    ];
    const bad: string[] = [];
    for (const [path, body, t] of probes) {
      const r = await app.call('POST', path, { body, token: t });
      if (r.status >= 500) bad.push(`${path} -> ${r.status}`);
    }
    expect(bad).toEqual([]);
  });

  it('SOLID (fixed during the review): a prediction needs real numbers: null / true / [] are not coerced into over 0 / 1', async () => {
    const created: string[] = [];
    for (const [i, body] of [
      { innings: 1, over: null, bucket: '0-5' },
      { innings: 1, over: true, bucket: '0-5' },
      { innings: 1, over: [], bucket: '0-5' },
      { innings: true, over: 3, bucket: '0-5' },
      { innings: null, over: 3, bucket: '0-5' },
    ].entries()) {
      const r = await app.call('POST', '/api/matches/demo/predictions', { token, body });
      if (r.status === 201) created.push(`#${i} ${JSON.stringify(body)}`);
    }
    // Predictions are final (one per over): a client bug that sends null must not silently burn over 0.
    expect(created).toEqual([]);
  });

  it('SOLID: oversize bodies, gzip bombs and invalid JSON are rejected cheaply', async () => {
    const big = await app.call('POST', '/api/auth/login', { rawBody: JSON.stringify({ email: 'a@b.co', password: 'x'.repeat(40_000) }), headers: { 'content-type': 'application/json' } });
    expect(big.status).toBe(413);
    const { gzipSync } = await import('node:zlib');
    const t = Date.now();
    const bomb = await app.call('POST', '/api/auth/login', { rawBody: gzipSync(Buffer.alloc(20 * 1024 * 1024, 0x61)), headers: { 'content-type': 'application/json', 'content-encoding': 'gzip' } });
    expect(bomb.status).toBe(413);
    expect(Date.now() - t).toBeLessThan(1500);
    const bad = await app.call('POST', '/api/auth/login', { rawBody: '{"email":', headers: { 'content-type': 'application/json' } });
    expect(bad.status).toBe(400);
    const proto = await app.call('POST', '/api/auth/login', { rawBody: '{"__proto__":{"role":"admin"},"email":"a@b.co","password":"x"}', headers: { 'content-type': 'application/json' } });
    expect(proto.status).toBe(400);
  });

  it('SOLID: path/query parameters are validated (match id charset, since/limit bounds, repeated parameters)', async () => {
    for (const p of ['/api/matches/DEMO/snapshot', '/api/matches/de%00mo/snapshot', '/api/matches/..%2fdemo/snapshot', `/api/matches/${'a'.repeat(65)}/snapshot`]) {
      expect((await app.call('GET', p)).status, p).toBe(404);
    }
    for (const p of ['/api/matches/demo/balls?since=-1', '/api/matches/demo/balls?since=2000000001', '/api/matches/demo/balls?limit=5001', '/api/matches/demo/balls?limit=1&limit=2', '/api/matches/demo/leaderboard?limit=99999999999']) {
      expect((await app.call('GET', p)).status, p).toBe(400);
    }
  });

  it('SOLID: every SQL statement is parameterised: injection strings are inert', async () => {
    for (const evil of ["demo' OR '1'='1", 'demo"; drop table users; --', "1; select pg_sleep(5)"]) {
      expect((await app.call('GET', `/api/matches/${encodeURIComponent(evil)}/snapshot`)).status).toBe(404);
    }
    const r = await app.call('POST', '/api/auth/login', { body: { email: "x' OR '1'='1@example.com", password: "' OR '1'='1" } });
    expect(r.status).toBe(401);
    expect((await app.call('POST', '/api/matches/demo/chat', { token, body: { text: "Robert'); DROP TABLE chat_messages;-- what a shot" } })).status).toBe(201);
    expect((await app.call('GET', '/api/matches/demo/chat')).json.messages.length).toBeGreaterThan(0);
  });
});
