import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SignJWT } from 'jose';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/server/config';
import { startApp, type Running } from './harness';

const apps: Running[] = [];
const boot = async (opts: Parameters<typeof startApp>[0] = {}): Promise<Running> => {
  const app = await startApp(opts);
  apps.push(app);
  return app;
};
afterEach(async () => {
  await Promise.all(apps.splice(0).map((a) => a.close().catch(() => undefined)));
});

const SECRET = 'unit-test-secret-unit-test-secret-0123456789';
const key = new TextEncoder().encode(SECRET);
const mint = (sub: string, o: { claims?: Record<string, unknown>; iss?: string; aud?: string; exp?: number } = {}) =>
  new SignJWT(o.claims ?? {})
    .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
    .setSubject(sub)
    .setIssuer(o.iss ?? 'krikbuzz-live')
    .setAudience(o.aud ?? 'krikbuzz-fans')
    .setIssuedAt(Math.floor(Date.now() / 1000) - 3600)
    .setExpirationTime(o.exp ?? Math.floor(Date.now() / 1000) + 3600)
    .sign(key);

describe('SEC-AUTH solid', () => {
  it('SOLID: a role/isAdmin field in the signup body is ignored', async () => {
    const app = await boot();
    const r = await app.call('POST', '/api/auth/signup', { body: { email: 'inj@example.com', password: 'correct horse battery', name: 'Inj', role: 'admin', isAdmin: true } });
    expect(r.status).toBe(201);
    expect(r.json.user.role).toBe('fan');
    expect((await app.call('POST', '/api/matches/demo/simulate', { token: r.json.token, body: {} })).status).toBe(403);
  });

  it('SOLID: forged, alg=none, wrong issuer/audience and expired tokens are rejected; the role claim is not trusted', async () => {
    const app = await boot({ env: { JWT_SECRET: SECRET } });
    const fan = await app.signup();
    const noneToken = `${Buffer.from('{"alg":"none","typ":"JWT"}').toString('base64url')}.${Buffer.from(JSON.stringify({ sub: fan.id, role: 'admin', iss: 'krikbuzz-live', aud: 'krikbuzz-fans' })).toString('base64url')}.`;
    const wrongKey = await new SignJWT({ role: 'admin' }).setProtectedHeader({ alg: 'HS256' }).setSubject(fan.id).setIssuer('krikbuzz-live').setAudience('krikbuzz-fans').setExpirationTime('1h').sign(new TextEncoder().encode('another-secret-another-secret-0123456789'));
    const bad = [
      wrongKey,
      noneToken,
      await mint(fan.id, { iss: 'someone-else' }),
      await mint(fan.id, { aud: 'someone-else' }),
      await mint(fan.id, { exp: Math.floor(Date.now() / 1000) - 60 }),
      'not.a.jwt',
      `${fan.token.slice(0, -2)}xx`,
    ];
    for (const token of bad) expect((await app.call('GET', '/api/auth/me', { token })).status, token.slice(0, 20)).toBe(401);
    // A genuine, correctly signed token that merely CLAIMS role=admin: the server re-reads the role from the database.
    const claimsAdmin = await mint(fan.id, { claims: { role: 'admin' } });
    expect((await app.call('GET', '/api/auth/me', { token: claimsAdmin })).json.user.role).toBe('fan');
    expect((await app.call('POST', '/api/matches/demo/simulate', { token: claimsAdmin, body: {} })).status).toBe(403);
    expect((await app.call('POST', '/api/matches/demo/simulate', { body: {} })).status).toBe(401);
    // A token for a user id that does not exist (or is not a uuid) is anonymous, never a 500.
    expect((await app.call('GET', '/api/auth/me', { token: await mint('not-a-uuid') })).status).toBe(401);
    expect((await app.call('GET', '/api/auth/me', { token: await mint('00000000-0000-4000-8000-000000000000') })).status).toBe(401);
  });

  it('SOLID: unknown e-mail and wrong password are indistinguishable (status, code and message)', async () => {
    const app = await boot();
    const u = await app.signup();
    const wrong = await app.call('POST', '/api/auth/login', { body: { email: u.email, password: 'definitely-not-it' } });
    const unknown = await app.call('POST', '/api/auth/login', { body: { email: 'nobody-here@example.com', password: 'definitely-not-it' } });
    expect([wrong.status, wrong.json.error, wrong.json.message]).toEqual([unknown.status, unknown.json.error, unknown.json.message]);
    expect(wrong.status).toBe(401);
  });

  it('SOLID: e-mail case and Unicode look-alikes (Kelvin sign) collapse onto one account', async () => {
    const app = await boot();
    await app.signup('mixed.Case@Example.com');
    for (const email of ['MIXED.CASE@EXAMPLE.COM', ' mixed.case@example.com ', 'mixed.case@example.com']) {
      expect((await app.call('POST', '/api/auth/signup', { body: { email, password: 'correct horse battery', name: 'x' } })).status, email).toBe(409);
    }
    await app.signup('kelvin@example.com');
    expect((await app.call('POST', '/api/auth/signup', { body: { email: '\u212Aelvin@example.com', password: 'correct horse battery', name: 'x' } })).status).toBe(409);
  });

  it('SOLID: the generated JWT secret is random (>= 256 bits), stored once and different per database', async () => {
    const a = await boot();
    const b = await boot();
    const read = async (app: Running) => (await app.ctx.db.query<{ value: string }>("select value from app_settings where key = 'jwt_secret'")).rows[0]!.value;
    const [sa, sb] = [await read(a), await read(b)];
    expect(Buffer.from(sa, 'base64url').length).toBeGreaterThanOrEqual(32);
    expect(sa).not.toBe(sb);
    const token = (await a.signup()).token;
    expect((await b.call('GET', '/api/auth/me', { token })).status).toBe(401); // a token from another deployment is useless
  });

  it('SOLID: passwords are salted scrypt hashes and over-long passwords are refused before hashing', async () => {
    const app = await boot();
    await app.signup('hash1@example.com');
    await app.signup('hash2@example.com');
    const rows = (await app.ctx.db.query<{ password_hash: string }>('select password_hash from users order by email')).rows.map((r) => r.password_hash);
    expect(rows[0]).toMatch(/^scrypt\$\d+\$8\$1\$/);
    expect(rows[0]).not.toBe(rows[1]);
    const long = await app.call('POST', '/api/auth/signup', { body: { email: 'long@example.com', password: 'p'.repeat(129), name: 'x' } });
    expect(long.status).toBe(400);
  });
});

describe('SEC-AUTH regressions', () => {
  it('Regression [M]: a config without NODE_ENV must not publish a well-known admin password on all interfaces', () => {
    const cfg = loadConfig({}, { dotenv: false });
    const loopbackOnly = ['127.0.0.1', 'localhost', '::1'].includes(cfg.host);
    expect(!loopbackOnly && cfg.adminPassword === 'admin12345', `host=${cfg.host} admin=${cfg.adminEmail}/${cfg.adminPassword}`).toBe(false);
  });

  it('Regression [M]: ADMIN_EMAIL registered by a stranger before the operator configured it must not become admin', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kb-sec-pg-'));
    try {
      const prod = { NODE_ENV: 'production', JWT_SECRET: SECRET, TRUST_PROXY: 'false' };
      const tweak = (cfg: { pgliteDir: string | undefined }) => {
        cfg.pgliteDir = dir;
      };
      // Boot 1: no ADMIN_* yet (render.yaml leaves ADMIN_PASSWORD to the operator). The stranger registers the published admin address.
      const first = await startApp({ env: prod, tweak, demoMatch: false });
      const token = (await first.signup('admin@krikbuzz.live', 'attacker-chosen-password', 'Mallory')).token;
      await first.close();
      // Boot 2: the operator now sets ADMIN_EMAIL / ADMIN_PASSWORD and restarts.
      const second = await boot({ env: { ...prod, ADMIN_EMAIL: 'admin@krikbuzz.live', ADMIN_PASSWORD: 'operator-secret-123' }, tweak, demoMatch: true });
      const me = await second.call('GET', '/api/auth/me', { token });
      expect(me.json?.user?.role, 'the stranger\'s account was promoted to admin').not.toBe('admin');
      expect((await second.call('POST', '/api/matches/demo/simulate', { token, body: {} })).status).toBe(403);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('Regression [L]: JWT_SECRET shorter than 32 characters is refused at start-up', () => {
    expect(() => loadConfig({ NODE_ENV: 'production', JWT_SECRET: 'short' }, { dotenv: false })).toThrow(/JWT_SECRET/);
  });

  it('Regression [L]: a NUL byte in the login e-mail is a client error, not a 500', async () => {
    const app = await boot();
    const r = await app.call('POST', '/api/auth/login', { body: { email: 'a\u0000b@example.com', password: 'whatever12' } });
    expect(r.status).toBeLessThan(500);
  });
});
