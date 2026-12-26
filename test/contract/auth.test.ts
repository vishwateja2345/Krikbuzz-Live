// Contract checks for health, auth and roles, written from the hackathon brief. They run against the deployed link in
// CONTRACT_BASE_URL (or an absolute BASE_URL; admin checks only with ADMIN_EMAIL + ADMIN_PASSWORD), otherwise against a
// server started in-process.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ADMIN_AVAILABLE, openTarget, unique, type ContractTarget, type Fan } from '../helpers/contract';

let t: ContractTarget;
let fan: Fan;

/** A deployed link limits sign-ups and log-ins per IP: wait out a 429 rather than fail on it. */
const post = (path: string, body: unknown) => t.request('POST', path, { body, retry429: true });

beforeAll(async () => {
  t = await openTarget({ kind: 'cadence' });
});

afterAll(async () => {
  await t?.close();
});

describe('health', () => {
  it('GET /api/health answers 200 with exactly {"status":"ok"}', async () => {
    const res = await t.getJson('/api/health');
    expect(res.status).toBe(200);
    expect(res.json).toEqual({ status: 'ok' });
    expect(res.text).toBe('{"status":"ok"}');
  });
});

describe('sign-up', () => {
  it('creates a fan and returns {token,user} without leaking the password', async () => {
    const email = `contract.${unique()}@example.com`;
    const res = await post('/api/auth/signup', { email, password: 'Str0ng-pass-123', name: 'Contract Fan' });
    expect([200, 201]).toContain(res.status);
    expect(typeof res.json.token).toBe('string');
    expect(res.json.token.split('.')).toHaveLength(3);
    expect(res.json.user).toMatchObject({ email, name: 'Contract Fan', role: 'fan' });
    expect(typeof res.json.user.id).toBe('string');
    expect(res.text.toLowerCase()).not.toContain('password');
    fan = { token: res.json.token, user: res.json.user, email, password: 'Str0ng-pass-123', name: 'Contract Fan' };
  });

  it('answers 409 for an e-mail that is already registered, whatever its letter case', async () => {
    const same = await post('/api/auth/signup', { email: fan.email, password: 'Another-pass-123', name: 'Copycat' });
    expect(same.status).toBe(409);
    const upper = await post('/api/auth/signup', { email: fan.email.toUpperCase(), password: 'Another-pass-123', name: 'Copycat' });
    expect(upper.status).toBe(409);
  });

  it('rejects a weak or missing password and a malformed e-mail with 400 or 422', async () => {
    const attempts = [
      { email: `weak.${unique()}@example.com`, password: 'abc', name: 'Weak' },
      { email: `weak.${unique()}@example.com`, password: '1234567', name: 'Weak' },
      { email: `weak.${unique()}@example.com`, name: 'No password' },
      { email: 'not-an-email', password: 'Str0ng-pass-123', name: 'Bad mail' },
    ];
    for (const body of attempts) {
      const res = await post('/api/auth/signup', body);
      expect([400, 422], JSON.stringify(body)).toContain(res.status);
      expect(res.json.token).toBeUndefined();
    }
  });
});

describe('login and bearer auth', () => {
  it('logs a registered fan in with the same user', async () => {
    const res = await t.login(fan.email, fan.password);
    expect(res.status).toBe(200);
    expect(res.json.user.id).toBe(fan.user.id);
    expect(typeof res.json.token).toBe('string');
    const me = await t.getJson('/api/auth/me', res.json.token);
    expect(me.status).toBe(200);
    expect(me.json.user.id).toBe(fan.user.id);
  });

  it('answers 401 for a wrong password and for an unknown e-mail, without telling them apart', async () => {
    const wrong = await post('/api/auth/login', { email: fan.email, password: `${fan.password}x` });
    const unknown = await post('/api/auth/login', { email: `nobody.${unique()}@example.com`, password: fan.password });
    expect(wrong.status).toBe(401);
    expect(unknown.status).toBe(401);
    expect(unknown.json.error).toBe(wrong.json.error);
    expect(unknown.json.message).toBe(wrong.json.message);
  });

  it('treats a missing, garbage or non-bearer Authorization header as anonymous (401)', async () => {
    expect((await t.getJson('/api/auth/me')).status).toBe(401);
    expect((await t.getJson('/api/auth/me', 'not-a-jwt')).status).toBe(401);
    const basic = await t.request('GET', '/api/auth/me', { headers: { authorization: `Basic ${Buffer.from('a:b').toString('base64')}` } });
    expect(basic.status).toBe(401);
  });
});

describe('roles are enforced on the server', () => {
  it('ignores a "role":"admin" field in the sign-up body', async () => {
    const res = await post('/api/auth/signup', {
      email: `sneaky.${unique()}@example.com`,
      password: 'Str0ng-pass-123',
      name: 'Sneaky',
      role: 'admin',
      isAdmin: true,
    });
    expect([200, 201]).toContain(res.status);
    expect(res.json.user.role).toBe('fan');
    const sim = await t.postJson(`/api/matches/${t.matchId}/simulate`, { balls: 1 }, res.json.token);
    expect(sim.status).toBe(403);
  });

  it('answers 401 to simulate without a token and 403 to a fan', async () => {
    const anon = await t.postJson(`/api/matches/${t.matchId}/simulate`, { balls: 1 });
    expect(anon.status).toBe(401);
    const fanRes = await t.postJson(`/api/matches/${t.matchId}/simulate`, { balls: 1 }, fan.token);
    expect(fanRes.status).toBe(403);
  });

  it.skipIf(!ADMIN_AVAILABLE)('lets an admin simulate (200) and reports the admin role on login', async () => {
    const token = await t.adminToken();
    const me = await t.getJson('/api/auth/me', token);
    expect(me.json.user.role).toBe('admin');
    const res = await t.postJson(`/api/matches/${t.matchId}/simulate`, { balls: 1, event: 'dot' }, token);
    expect(res.status).toBe(200);
    expect(res.json.ok).toBe(true);
    expect(res.json.balls).toHaveLength(1);
  });
});
