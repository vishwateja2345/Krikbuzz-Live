/*
 * SEC review - authorization: every route's guard (anonymous / fan / admin), object-level access (no IDOR) and
 * personal-data exposure on public endpoints.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { WebSocket } from 'ws';
import { sleep, startApp, type Running } from './harness';

let app: Running;
let fanA: { token: string; id: string; email: string };
let fanB: { token: string; id: string; email: string };
let adminToken: string;

beforeAll(async () => {
  app = await startApp({ env: { ADMIN_EMAIL: 'root@example.com', ADMIN_PASSWORD: 'admin-secret-123', PREDICT_RATE_LIMIT: '1000' } });
  fanA = await app.signup('fan.a@example.com', 'correct horse battery', 'Fan A');
  fanB = await app.signup('fan.b@example.com', 'correct horse battery', 'Fan B');
  adminToken = (await app.call('POST', '/api/auth/login', { body: { email: 'root@example.com', password: 'admin-secret-123' } })).json.token;
});
afterAll(async () => {
  await app.close();
});

describe('SEC-AUTHZ solid', () => {
  it('SOLID: routes that need a login answer 401 to anonymous callers and to garbage tokens', async () => {
    const guarded: Array<[string, string, unknown?]> = [
      ['GET', '/api/auth/me'],
      ['POST', '/api/matches/demo/predictions', { innings: 1, over: 3, bucket: '0-5' }],
      ['GET', '/api/matches/demo/predictions/mine'],
      ['POST', '/api/matches/demo/chat', { text: 'hello everyone, great match' }],
    ];
    for (const [method, path, body] of guarded) {
      expect((await app.call(method, path, { body })).status, `${method} ${path} anonymous`).toBe(401);
      expect((await app.call(method, path, { body, token: 'garbage' })).status, `${method} ${path} garbage token`).toBe(401);
      expect((await app.call(method, path, { body, headers: { authorization: 'Basic Zm9vOmJhcg==' } })).status, `${method} ${path} basic auth`).toBe(401);
    }
  });

  it('SOLID: the simulator is admin-only on the server (401 anonymous, 403 fan, 200 admin), for every body shape', async () => {
    for (const body of [{}, { balls: 1 }, { restart: true }, { event: 'six' }, { balls: 5, event: 'wicket' }]) {
      expect((await app.call('POST', '/api/matches/demo/simulate', { body })).status, JSON.stringify(body)).toBe(401);
      expect((await app.call('POST', '/api/matches/demo/simulate', { body, token: fanA.token })).status, JSON.stringify(body)).toBe(403);
    }
    expect((await app.call('POST', '/api/matches/brand-new-match/simulate', { body: {}, token: fanA.token })).status).toBe(403); // a fan cannot create matches either
    expect((await app.call('GET', '/api/matches/brand-new-match')).status).toBe(404);
    const ok = await app.call('POST', '/api/matches/demo/simulate', { body: { balls: 2 }, token: adminToken });
    expect(ok.status).toBe(200);
    expect(ok.json.balls).toHaveLength(2);
  });

  it('SOLID: public read routes and the optional-auth routes work without a token', async () => {
    for (const path of [
      '/api/health', '/api/ready', '/api/config', '/api/matches', '/api/matches/demo', '/api/matches/demo/snapshot', '/api/matches/demo/balls', '/api/matches/demo/scorecard',
      '/api/matches/demo/summaries', '/api/matches/demo/chat', '/api/matches/demo/leaderboard', '/api/matches/demo/predictions/open', '/api/push/key',
    ]) {
      expect((await app.call('GET', path)).status, path).toBe(200);
    }
    expect((await app.call('POST', '/api/matches/demo/ask', { body: { question: 'score?' } })).status).toBe(200);
    expect((await app.call('GET', '/api/health')).json).toEqual({ status: 'ok' });
  });

  it('SOLID: predictions are scoped to the caller - a user id, e-mail or other selector in the request cannot reach someone else\'s', async () => {
    expect((await app.call('POST', '/api/matches/demo/predictions', { token: fanA.token, body: { innings: 1, over: 2, bucket: '0-5', userId: fanB.id } })).status).toBe(201);
    expect((await app.call('POST', '/api/matches/demo/predictions', { token: fanB.token, body: { innings: 1, over: 2, bucket: '11+' } })).status).toBe(201);
    const mineA = (await app.call('GET', `/api/matches/demo/predictions/mine?userId=${fanB.id}&user=${fanB.id}`, { token: fanA.token })).json.predictions;
    expect(mineA.map((p: { bucket: string }) => p.bucket)).toEqual(['0-5']);
    const openB = (await app.call('GET', '/api/matches/demo/predictions/open', { token: fanB.token })).json.upcoming;
    expect(openB.find((u: { over: number }) => u.over === 2)?.prediction?.bucket).toBe('11+');
    const openAnon = (await app.call('GET', '/api/matches/demo/predictions/open')).json.upcoming;
    expect(openAnon.every((u: { prediction: unknown }) => u.prediction === null)).toBe(true);
    // one prediction per fan per over, however it is replayed
    expect((await app.call('POST', '/api/matches/demo/predictions', { token: fanA.token, body: { innings: 1, over: 2, bucket: '11+' } })).status).toBe(409);
  });

  it('SOLID: no public response exposes e-mail addresses, password hashes or tokens', async () => {
    await app.call('POST', '/api/matches/demo/chat', { token: fanA.token, body: { text: 'what a cracking shot from the captain' } });
    const bodies: string[] = [];
    for (const path of ['/api/matches/demo/chat', '/api/matches/demo/leaderboard', '/api/matches/demo/snapshot', '/api/matches/demo/balls', '/api/matches', '/api/ready', '/api/config', '/api/matches/demo/predictions/open']) {
      bodies.push((await app.call('GET', path)).text);
    }
    const all = bodies.join('\n');
    expect(all).not.toMatch(/fan\.a@example\.com|fan\.b@example\.com|root@example\.com|scrypt\$|eyJhbGciOi/);
    // /me returns the e-mail to its owner only
    expect((await app.call('GET', '/api/auth/me', { token: fanA.token })).json.user.email).toBe('fan.a@example.com');
  });

  it('SOLID: predictions cannot be placed after the over started (server decides, not the client)', async () => {
    const lateApp = await startApp({ demoMatch: true });
    try {
      const fan = await lateApp.signup();
      await lateApp.ctx.matches.deliver('demo', { force: 'dot' }); // first ball of over 0 of innings 1
      const late = await lateApp.call('POST', '/api/matches/demo/predictions', { token: fan.token, body: { innings: 1, over: 0, bucket: '0-5' } });
      expect(late.status).toBe(409);
      expect(late.json.error).toBe('over_locked');
      const past = await lateApp.call('POST', '/api/matches/demo/predictions', { token: fan.token, body: { innings: 1, over: 0, bucket: '6-10', game: 99, matchId: 'x' } });
      expect(past.status).toBe(409);
    } finally {
      await lateApp.close();
    }
  });
});

describe('SEC-AUTHZ regressions', () => {
  it('Regression [M]: the 7-day session JWT must not be a WebSocket URL credential', async () => {
    const lateApp = await startApp();
    try {
      const fan = await lateApp.signup();
      expect((await lateApp.call('POST', '/api/matches/demo/predictions', { token: fan.token, body: { innings: 1, over: 0, bucket: '0-5' } })).status).toBe(201);
      const sock = (await lateApp.ws(`/ws?matchId=demo&token=${encodeURIComponent(fan.token)}`)) as WebSocket;
      const types: string[] = [];
      sock.on('message', (d) => types.push(JSON.parse(d.toString()).type as string));
      for (let i = 0; i < 6; i++) await lateApp.ctx.matches.deliver('demo', { force: 'dot' });
      for (let i = 0; i < 30 && !types.includes('over'); i++) await sleep(50);
      await sleep(200);
      expect(types).toContain('over');
      expect(types, 'the server identified the fan from the session JWT in the URL').not.toContain('prediction_result');
      sock.close();
    } finally {
      await lateApp.close();
    }
  });
});
