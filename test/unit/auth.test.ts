import { randomUUID, scryptSync } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SignJWT } from 'jose';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../../src/server/config';
import type { Db } from '../../src/server/db';
import { burnPasswordCheck, hashPassword, verifyPassword } from '../../src/server/services/passwords';
import { getOrCreateSetting, randomSecret } from '../../src/server/services/settings';
import { TokenService } from '../../src/server/services/tokens';
import { UserRepo, toUserDTO } from '../../src/server/services/users';
import { createTestDb, sleep } from '../helpers/db';

let db: Db;
beforeAll(async () => {
  db = await createTestDb();
});
afterAll(async () => {
  await db.close();
});

describe('passwords (scrypt)', () => {
  it('stores scrypt$N$r$p$salt$hash with a fresh random salt each time', async () => {
    const a = await hashPassword('correct horse battery');
    const b = await hashPassword('correct horse battery');
    const [scheme, n, r, p, salt, hash] = a.split('$');
    expect(scheme).toBe('scrypt');
    expect([n, r, p]).toEqual(['16384', '8', '1']);
    expect(Buffer.from(salt!, 'base64')).toHaveLength(16);
    expect(Buffer.from(hash!, 'base64')).toHaveLength(64);
    expect(a).not.toBe(b);
    expect(a).not.toContain('correct horse');
  });

  it('verifies the right password and nothing else', async () => {
    const stored = await hashPassword('Tr0ub4dor&3');
    expect(await verifyPassword('Tr0ub4dor&3', stored)).toBe(true);
    for (const wrong of ['', 'tr0ub4dor&3', 'Tr0ub4dor&3 ', ' Tr0ub4dor&3', 'Tr0ub4dor&', 'Tr0ub4dor&33', 'x'.repeat(10_000)]) {
      expect(await verifyPassword(wrong, stored), JSON.stringify(wrong.slice(0, 20))).toBe(false);
    }
  });

  it('treats canonically equivalent passwords alike (NFKC), so a keyboard or paste difference does not lock fans out', async () => {
    const stored = await hashPassword('pass1234');
    expect(await verifyPassword('ｐａｓｓ１２３４', stored)).toBe(true);
    const accents = await hashPassword('caf\u00e9-bar');
    expect(await verifyPassword('cafe\u0301-bar', accents)).toBe(true);
  });

  it('still verifies hashes written with other scrypt parameters or key length (parameters travel with the hash)', async () => {
    const salt = Buffer.from('0123456789abcdef');
    const key = scryptSync('old password', salt, 32, { N: 1024, r: 8, p: 1 });
    const stored = `scrypt$1024$8$1$${salt.toString('base64')}$${key.toString('base64')}`;
    expect(await verifyPassword('old password', stored)).toBe(true);
    expect(await verifyPassword('new password', stored)).toBe(false);
  });

  it('answers false, never throws or accepts, for corrupted or foreign stored values', async () => {
    const good = await hashPassword('secret-1');
    const [, , , , salt, hash] = good.split('$');
    const bad = [
      '',
      'plain-text',
      '$2b$10$abcdefghijklmnopqrstuuabcdefghijklmnopqrstuvwxyz0123',
      'scrypt$16384$8$1$salt',
      `${good}$extra`,
      `scrypt$abc$8$1$${salt}$${hash}`,
      `scrypt$16384$x$1$${salt}$${hash}`,
      `scrypt$3$8$1$${salt}$${hash}`, // N is not a power of two
      `scrypt$99999999999$8$1$${salt}$${hash}`, // would need absurd memory
      `scrypt$16384$99999$99999$${salt}$${hash}`,
      `scrypt$-4$8$1$${salt}$${hash}`,
      `scrypt$16384$8$1$${salt}$`, // empty hash must never match an empty derived key
      `scrypt$16384$8$1$$`,
      `scrypt$16384$8$1$${salt}$${Buffer.from('short').toString('base64')}`,
      `scrypt$16384$8$1$${salt}$%%%not-base64%%%`,
      `SCRYPT$16384$8$1$${salt}$${hash}`,
    ];
    const results = await Promise.all(bad.map((stored) => verifyPassword('secret-1', stored).then((ok) => [stored.slice(0, 60), ok] as const, (e: Error) => [stored.slice(0, 60), `threw ${e.message}`] as const)));
    expect(results.filter(([, ok]) => ok !== false)).toEqual([]);
    await expect(verifyPassword('', `scrypt$16384$8$1$${salt}$`)).resolves.toBe(false);
  });

  it('burnPasswordCheck spends a full verification so unknown e-mails cost the same as wrong passwords', async () => {
    const t0 = performance.now();
    await burnPasswordCheck('whatever'); // the first call also creates the dummy hash
    const t1 = performance.now();
    await burnPasswordCheck('whatever');
    const burn = performance.now() - t1;
    const stored = await hashPassword('x');
    const t2 = performance.now();
    await verifyPassword('wrong', stored);
    const verify = performance.now() - t2;
    expect(t1 - t0).toBeGreaterThan(5);
    expect(burn).toBeGreaterThan(verify / 8);
    expect(burn).toBeLessThan(verify * 8 + 100);
  });
});

describe('tokens (HS256 JWT)', () => {
  const SECRET = 'a-secret-that-is-comfortably-longer-than-thirty-two-bytes';
  const key = new TextEncoder().encode(SECRET);
  const tokens = new TokenService(SECRET, 3600);
  const user = { id: randomUUID(), role: 'fan' as const, name: 'Asha' };
  const now = () => Math.floor(Date.now() / 1000);
  const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const valid = (over: Record<string, unknown> = {}) => ({ sub: user.id, role: 'fan', iss: 'krikbuzz-live', aud: 'krikbuzz-fans', iat: now(), exp: now() + 600, ...over });
  const mint = (payload: Record<string, unknown>, alg = 'HS256', secret: Uint8Array = key) => {
    let jwt = new SignJWT(payload).setProtectedHeader({ alg, typ: 'JWT' });
    if (typeof payload.sub === 'string') jwt = jwt.setSubject(payload.sub);
    return jwt.sign(secret);
  };

  it('signs and verifies, carrying the id and a role hint', async () => {
    const t = await tokens.sign(user);
    expect(await tokens.verify(t)).toEqual({ sub: user.id, role: 'fan' });
    const admin = await tokens.sign({ ...user, role: 'admin' });
    expect(await tokens.verify(admin)).toEqual({ sub: user.id, role: 'admin' });
    const [h, p] = t.split('.').slice(0, 2).map((x) => JSON.parse(Buffer.from(x, 'base64url').toString()));
    expect(h).toEqual({ alg: 'HS256', typ: 'JWT' });
    expect(p).toMatchObject({ sub: user.id, iss: 'krikbuzz-live', aud: 'krikbuzz-fans', name: 'Asha', role: 'fan' });
    expect(p.exp - p.iat).toBe(3600);
  });

  it('rejects empty, garbled and foreign strings', async () => {
    for (const t of ['', ' ', 'abc', 'a.b', 'a.b.c', '...', 'Bearer x.y.z', 'x'.repeat(100_000), '{"sub":"x"}', 'eyJhbGciOiJIUzI1NiJ9.e30.']) {
      expect(await tokens.verify(t), t.slice(0, 30)).toBeNull();
    }
  });

  it('rejects tokens signed with another secret, and tampered payloads', async () => {
    const other = await mint(valid(), 'HS256', new TextEncoder().encode('a-different-secret-that-is-long-enough-too-0123456789'));
    expect(await tokens.verify(other)).toBeNull();
    const t = await tokens.sign(user);
    const [h, , s] = t.split('.');
    expect(await tokens.verify(`${h}.${b64(valid({ role: 'admin' }))}.${s}`)).toBeNull();
    expect(await tokens.verify(t.slice(0, -2) + (t.endsWith('AA') ? 'BB' : 'AA'))).toBeNull();
  });

  it('rejects expired tokens, tokens not valid yet, and wrong issuer or audience', async () => {
    expect(await tokens.verify(await mint(valid({ exp: now() - 5 })))).toBeNull();
    expect(await tokens.verify(await mint(valid({ nbf: now() + 600 })))).toBeNull();
    expect(await tokens.verify(await mint(valid({ iss: 'someone-else' })))).toBeNull();
    expect(await tokens.verify(await mint(valid({ aud: 'other-app' })))).toBeNull();
    expect(await tokens.verify(await mint(valid({ aud: ['other-app'] })))).toBeNull();
    expect(await tokens.verify(await mint(valid()))).toEqual({ sub: user.id, role: 'fan' }); // control: the same payload is fine
  });

  it('rejects the none algorithm and every algorithm other than HS256', async () => {
    const none = `${b64({ alg: 'none', typ: 'JWT' })}.${b64(valid({ role: 'admin' }))}.`;
    expect(await tokens.verify(none)).toBeNull();
    expect(await tokens.verify(`${none}x`)).toBeNull();
    expect(await tokens.verify(`${b64({ alg: 'None' })}.${b64(valid())}.`)).toBeNull();
    expect(await tokens.verify(await mint(valid(), 'HS384'))).toBeNull();
    expect(await tokens.verify(await mint(valid(), 'HS512'))).toBeNull();
    // a header that claims RS256 while carrying an HMAC signature (key confusion)
    const hs = (await mint(valid())).split('.');
    expect(await tokens.verify(`${b64({ alg: 'RS256', typ: 'JWT' })}.${hs[1]}.${hs[2]}`)).toBeNull();
  });

  it('rejects tokens without a usable subject', async () => {
    expect(await tokens.verify(await mint(valid({ sub: undefined })))).toBeNull();
    expect(await tokens.verify(await mint(valid({ sub: 12345 })))).toBeNull();
    expect(await tokens.verify(await mint(valid({ sub: { $ne: null } })))).toBeNull();
  });

  it('only ever reports "admin" or "fan" as the role hint: anything else is a fan', async () => {
    for (const role of ['superadmin', 'ADMIN', ['admin'], true, 1, null, { admin: true }, undefined]) {
      const t = await mint(valid({ role }));
      expect(await tokens.verify(t), JSON.stringify(role)).toEqual({ sub: user.id, role: 'fan' });
    }
    expect(await tokens.verify(await mint(valid({ role: 'admin' })))).toEqual({ sub: user.id, role: 'admin' });
  });

  it('keeps the database as the source of truth for the role: demoting a user takes effect despite an admin token', async () => {
    const repo = new UserRepo(db, 10_000);
    const u = (await repo.create({ email: `${randomUUID()}@t.local`, name: 'Boss', passwordHash: 'x', role: 'admin' }))!;
    const t = await tokens.sign({ id: u.id, role: 'admin', name: u.name });
    expect((await tokens.verify(t))!.role).toBe('admin');
    expect((await repo.findById(u.id))!.role).toBe('admin');
    await db.query("update users set role = 'fan' where id = $1", [u.id]);
    repo.invalidate(u.id);
    expect((await tokens.verify(t))!.role).toBe('admin'); // the token still says so ...
    expect((await repo.findById(u.id))!.role).toBe('fan'); // ... but the server re-reads the user
  });
});

describe('UserRepo', () => {
  const email = () => `${randomUUID()}@Example.COM`;

  it('creates users, finds them by e-mail without regard to case, and never returns the hash from create/findById', async () => {
    const repo = new UserRepo(db);
    const e = email();
    const u = (await repo.create({ email: e, name: 'Meera', passwordHash: 'hash-1' }))!;
    expect(u).toMatchObject({ email: e, name: 'Meera', role: 'fan' });
    expect(u.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(u.createdAt).toBeInstanceOf(Date);
    expect(u).not.toHaveProperty('passwordHash');
    const auth = (await repo.findAuthByEmail(e.toLowerCase()))!;
    expect(auth).toMatchObject({ id: u.id, passwordHash: 'hash-1' });
    expect((await repo.findAuthByEmail(e.toUpperCase()))!.id).toBe(u.id);
    expect(await repo.findAuthByEmail('nobody@example.com')).toBeNull();
    expect(await repo.findById(u.id)).not.toHaveProperty('passwordHash');
    expect(toUserDTO(u)).toEqual({ id: u.id, email: e, name: 'Meera', role: 'fan', createdAt: u.createdAt.toISOString() });
  });

  it('answers null for a taken e-mail, whatever its case, and keeps the first account intact', async () => {
    const repo = new UserRepo(db);
    const e = email();
    const first = (await repo.create({ email: e, name: 'First', passwordHash: 'h1' }))!;
    expect(await repo.create({ email: e.toLowerCase(), name: 'Second', passwordHash: 'h2' })).toBeNull();
    expect(await repo.create({ email: e.toUpperCase(), name: 'Third', passwordHash: 'h3', role: 'admin' })).toBeNull();
    const auth = (await repo.findAuthByEmail(e))!;
    expect(auth).toMatchObject({ id: first.id, name: 'First', passwordHash: 'h1', role: 'fan' });
  });

  it('lets exactly one of several simultaneous sign-ups with the same e-mail win', async () => {
    const repo = new UserRepo(db);
    const base = randomUUID();
    const variants = [`${base}@x.io`, `${base.toUpperCase()}@X.IO`, `${base}@X.io`, `${base.toUpperCase()}@x.io`];
    const results = await Promise.all(Array.from({ length: 12 }, (_, i) => repo.create({ email: variants[i % 4]!, name: `Racer ${i}`, passwordHash: `h${i}` })));
    expect(results.filter((r) => r !== null)).toHaveLength(1);
    const { rows } = await db.query<{ n: number }>('select count(*)::int as n from users where lower(email) = lower($1)', [variants[0]]);
    expect(rows[0]!.n).toBe(1);
  });

  it('caches findById for cacheMs, forgets on invalidate(), and does not cache misses', async () => {
    const repo = new UserRepo(db, 10_000);
    const u = (await repo.create({ email: email(), name: 'Before', passwordHash: 'x' }))!;
    expect((await repo.findById(u.id))!.name).toBe('Before');
    await db.query("update users set name = 'After' where id = $1", [u.id]);
    expect((await repo.findById(u.id))!.name).toBe('Before'); // served from the cache
    repo.invalidate(u.id);
    expect((await repo.findById(u.id))!.name).toBe('After');
    expect(await repo.findById(randomUUID())).toBeNull();

    const short = new UserRepo(db, 30);
    expect((await short.findById(u.id))!.name).toBe('After');
    await db.query("update users set name = 'Later' where id = $1", [u.id]);
    await sleep(60);
    expect((await short.findById(u.id))!.name).toBe('Later');

    const off = new UserRepo(db, 0);
    expect((await off.findById(u.id))!.name).toBe('Later');
    await db.query("update users set name = 'Latest' where id = $1", [u.id]);
    expect((await off.findById(u.id))!.name).toBe('Latest');
  });

  it('answers null (not a database error) for ids that are not UUIDs, e.g. a foreign token subject', async () => {
    const repo = new UserRepo(db);
    for (const id of ['', 'abc', '123', "1' or '1'='1", 'null', '00000000-0000-0000-0000-00000000000g', ' ', 'x'.repeat(5000), randomUUID() + 'z']) {
      await expect(repo.findById(id), id.slice(0, 20)).resolves.toBeNull();
    }
  });

  it('bounds its cache instead of growing with every user ever seen', async () => {
    const repo = new UserRepo(db, 60_000, 5);
    const made = [];
    for (let i = 0; i < 12; i++) made.push((await repo.create({ email: email(), name: `U${i}`, passwordHash: 'x' }))!);
    for (const u of made) await repo.findById(u.id);
    expect((repo as unknown as { cache: Map<string, unknown> }).cache.size).toBeLessThanOrEqual(5);
    // evicted users are simply read again
    expect((await repo.findById(made[0]!.id))!.name).toBe('U0');
  });

  it('refuses NUL characters (Postgres cannot store them) with a 400 instead of a database error', async () => {
    const repo = new UserRepo(db);
    await expect(repo.create({ email: 'a\u0000b@x.io', name: 'Fine', passwordHash: 'h' })).rejects.toMatchObject({ status: 400, code: 'invalid_input' });
    await expect(repo.create({ email: email(), name: 'bad\u0000name', passwordHash: 'h' })).rejects.toMatchObject({ status: 400, code: 'invalid_input' });
  });

  it('counts users', async () => {
    const repo = new UserRepo(db);
    const before = await repo.count();
    await repo.create({ email: email(), name: 'Counted', passwordHash: 'x' });
    expect(await repo.count()).toBe(before + 1);
  });

  it('ensureAdmin creates the admin once, preserves an existing fan without touching its password, and converges under a race', async () => {
    const repo = new UserRepo(db, 0);
    const hasher = vi.fn(async () => 'admin-hash');
    const e = email();
    const admin = await repo.ensureAdmin(e, 'Admin', hasher);
    expect(admin).toMatchObject({ email: e, name: 'Admin', role: 'admin' });
    expect(hasher).toHaveBeenCalledTimes(1);
    const again = await repo.ensureAdmin(e.toLowerCase(), 'Other name', hasher);
    expect(again.id).toBe(admin.id);
    expect(hasher).toHaveBeenCalledTimes(1);

    const fanMail = email();
    const fan = (await repo.create({ email: fanMail, name: 'Fan', passwordHash: 'fans-own-hash' }))!;
    const unchanged = await repo.ensureAdmin(fanMail, 'Ignored', hasher);
    expect(unchanged).toMatchObject({ id: fan.id, role: 'fan', name: 'Fan' });
    expect((await repo.findAuthByEmail(fanMail))).toMatchObject({ role: 'fan', passwordHash: 'fans-own-hash' });
    expect(hasher).toHaveBeenCalledTimes(1);

    const raceMail = email();
    const racers = await Promise.all(Array.from({ length: 8 }, () => repo.ensureAdmin(raceMail, 'Admin', async () => 'h')));
    expect(new Set(racers.map((r) => r.id)).size).toBe(1);
    expect(racers.every((r) => r.role === 'admin')).toBe(true);
    const { rows } = await db.query<{ n: number }>('select count(*)::int as n from users where lower(email) = lower($1)', [raceMail]);
    expect(rows[0]!.n).toBe(1);
  });
});

describe('settings', () => {
  it('creates a setting on first use and returns the stored value afterwards without calling the generator', async () => {
    const key = `s-${randomUUID()}`;
    const create = vi.fn(() => 'first');
    expect(await getOrCreateSetting(db, key, create)).toBe('first');
    expect(await getOrCreateSetting(db, key, () => 'second')).toBe('first');
    expect(create).toHaveBeenCalledTimes(1);
    const again = vi.fn(() => 'never');
    expect(await getOrCreateSetting(db, key, again)).toBe('first');
    expect(again).not.toHaveBeenCalled();
  });

  it('converges when many instances race to create the same setting (e.g. the JWT secret)', async () => {
    const key = `race-${randomUUID()}`;
    const values = await Promise.all(Array.from({ length: 16 }, () => getOrCreateSetting(db, key, () => randomSecret())));
    expect(new Set(values).size).toBe(1);
    const { rows } = await db.query<{ value: string }>('select value from app_settings where key = $1', [key]);
    expect(rows).toEqual([{ value: values[0] }]);
  });

  it('generates url-safe secrets of the requested strength', () => {
    expect(randomSecret()).toMatch(/^[A-Za-z0-9_-]{64}$/);
    expect(randomSecret(16)).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(new Set(Array.from({ length: 50 }, () => randomSecret())).size).toBe(50);
  });
});

describe('loadConfig', () => {
  const load = (env: Record<string, string>) => loadConfig({ NODE_ENV: 'test', ...env }, { dotenv: false });

  it('has sensible defaults', () => {
    const c = load({});
    expect(c).toMatchObject({ env: 'test', port: 8080, host: '0.0.0.0', logLevel: 'silent', retainGames: 2, corsOrigins: '*', trustProxy: false, databaseUrl: undefined, databaseSsl: false, pgliteDir: undefined });
    expect(c.sim).toEqual({ enabled: true, matchId: 'demo', intervalMs: 2500, oversPerInnings: 20 });
    expect(c.limits).toMatchObject({ chatLimit: 5, chatWindowMs: 10_000 });
    expect(c.ws).toMatchObject({ pingIntervalMs: 20_000, maxBufferedBytes: 1_000_000, ringSize: 1200, maxReplay: 5000 });
    expect(c.ai.providers).toEqual([]);
    expect(c.adminEmail).toBe('admin@krikbuzz.live');
  });

  it('treats unset, empty and blank variables as "use the default"', () => {
    expect(load({ PORT: '', SIM_INTERVAL_MS: '   ', CHAT_RATE_LIMIT: '\t' }).port).toBe(8080);
    expect(load({ SIM_INTERVAL_MS: '   ' }).sim.intervalMs).toBe(2500);
  });

  it.each([
    ['PORT', 'abc'],
    ['PORT', '80 80'],
    ['PORT', '8080abc'],
    ['PORT', 'Infinity'],
    ['PORT', 'NaN'],
    ['PORT', '-1'],
    ['PORT', '70000'],
    ['PORT', '80.5'],
    ['DB_POOL_MAX', '0'],
    ['DB_POOL_MAX', 'ten'],
    ['JWT_TTL_SECONDS', '0'],
    ['SIM_INTERVAL_MS', '0'],
    ['SIM_INTERVAL_MS', '-100'],
    ['SIM_OVERS', '0'],
    ['SIM_OVERS', '1.5'],
    ['SIM_OVERS', '1000'],
    ['WS_RING_SIZE', '0'],
    ['WS_MAX_REPLAY', '-5'],
    ['CHAT_RATE_LIMIT', '-1'],
    ['CHAT_RATE_LIMIT', '5.5'],
    ['CHAT_RATE_WINDOW_MS', '0'],
    ['RETAIN_GAMES', '1.5'],
    ['AI_MODERATION_TIMEOUT_MS', '0'],
  ])('rejects %s=%s with a readable error naming the variable', (key, value) => {
    expect(() => load({ [key]: value })).toThrowError(new RegExp(`Environment variable ${key} must be`));
    expect(() => load({ [key]: value })).toThrowError(new RegExp(`got "${value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"`));
  });

  it('accepts the edge values that are fine', () => {
    expect(load({ PORT: '0' }).port).toBe(0);
    expect(load({ PORT: '65535' }).port).toBe(65535);
    expect(load({ PORT: '1e3' }).port).toBe(1000);
    expect(load({ SIM_INTERVAL_MS: '1' }).sim.intervalMs).toBe(1);
    expect(load({ CHAT_RATE_LIMIT: '0' }).limits.chatLimit).toBe(0);
    expect(load({ RETAIN_GAMES: '0' }).retainGames).toBe(1); // clamped
    expect(load({ RETAIN_GAMES: '-3' }).retainGames).toBe(1);
    expect(load({ AI_COMMENTARY_BATCH: '0' }).ai.commentaryBatch).toBe(1);
    expect(load({ WS_PING_INTERVAL_MS: ' 250 ' }).ws.pingIntervalMs).toBe(250);
  });

  it('parses booleans strictly: typos are errors, not silent "false"', () => {
    for (const v of ['1', 'true', 'TRUE', 'Yes', 'on']) expect(load({ SIM_ENABLED: v }).sim.enabled, v).toBe(true);
    for (const v of ['0', 'false', 'False', 'no', 'OFF']) expect(load({ SIM_ENABLED: v }).sim.enabled, v).toBe(false);
    for (const v of ['enabled', 'tru', 'y', '2', 'disabled']) {
      expect(() => load({ SIM_ENABLED: v }), v).toThrowError(/Environment variable SIM_ENABLED must be true or false.*got "/);
    }
  });

  it('refuses an unknown NODE_ENV instead of silently using the development defaults (a known admin password)', () => {
    expect(() => loadConfig({ NODE_ENV: 'staging' }, { dotenv: false })).toThrowError(/NODE_ENV must be development, production or test, got "staging"/);
    const prod = loadConfig({ NODE_ENV: 'production' }, { dotenv: false });
    expect(prod).toMatchObject({ env: 'production', adminEmail: undefined, adminPassword: undefined, trustProxy: false, logLevel: 'info' });
    const dev = loadConfig({}, { dotenv: false });
    expect(dev).toMatchObject({ env: 'development', adminEmail: 'admin@krikbuzz.live' });
  });

  it('in production the admin account needs both ADMIN_EMAIL and ADMIN_PASSWORD, or neither', () => {
    const prod = { NODE_ENV: 'production' };
    expect(() => loadConfig({ ...prod, ADMIN_EMAIL: 'boss@example.com' }, { dotenv: false })).toThrowError(/ADMIN_EMAIL and ADMIN_PASSWORD together/);
    expect(() => loadConfig({ ...prod, ADMIN_PASSWORD: 'a-long-password' }, { dotenv: false })).toThrowError(/ADMIN_EMAIL and ADMIN_PASSWORD together/);
    expect(loadConfig({ ...prod, ADMIN_EMAIL: 'boss@example.com', ADMIN_PASSWORD: 'a-long-password' }, { dotenv: false })).toMatchObject({ adminEmail: 'boss@example.com', adminPassword: 'a-long-password' });
  });

  it('refuses a too-short admin password in production', () => {
    const prod = (extra: Record<string, string>) => loadConfig({ NODE_ENV: 'production', ...extra }, { dotenv: false });
    expect(() => prod({ ADMIN_EMAIL: 'a@b.co', ADMIN_PASSWORD: 'short' })).toThrowError(/ADMIN_PASSWORD needs at least 8/);
    expect(prod({ ADMIN_EMAIL: 'a@b.co', ADMIN_PASSWORD: 'long-enough-1' })).toMatchObject({ adminEmail: 'a@b.co' });
  });

  it('derives the database settings from DATABASE_URL', () => {
    expect(load({ DATABASE_URL: 'postgres://u:p@h/db?sslmode=require' })).toMatchObject({ databaseUrl: 'postgres://u:p@h/db?sslmode=require', databaseSsl: true, pgliteDir: undefined });
    expect(load({ DATABASE_URL: 'postgres://u:p@h/db' }).databaseSsl).toBe(false);
    expect(load({ DATABASE_URL: 'postgres://u:p@h/db?sslmode=require', DATABASE_SSL: 'false' }).databaseSsl).toBe(false);
    const dev = loadConfig({ NODE_ENV: 'development' }, { dotenv: false });
    expect(dev.pgliteDir).toMatch(/\.data\/pg$/);
  });

  it('parses CORS origins without empty entries', () => {
    expect(load({ CORS_ORIGINS: '*' }).corsOrigins).toBe('*');
    expect(load({ CORS_ORIGINS: 'https://a.example, https://b.example ,, ' }).corsOrigins).toEqual(['https://a.example', 'https://b.example']);
  });

  describe('LLM providers', () => {
    it('are enabled by their key, in the documented order, with the documented defaults', () => {
      const c = load({ GROQ_API_KEY: 'g', GEMINI_API_KEY: 'k', OPENROUTER_API_KEY: 'o', CLOUDFLARE_API_TOKEN: 't', CLOUDFLARE_ACCOUNT_ID: 'acc', OPENAI_API_KEY: 'sk' });
      expect(c.ai.providers.map((p) => p.id)).toEqual(['gemini', 'groq', 'cloudflare', 'openrouter', 'custom']);
      const gemini = c.ai.providers[0]!;
      expect(gemini).toMatchObject({ rpm: 12, maxConcurrent: 3, jsonMode: 'json_schema', allowUserText: true, apiKey: 'k' });
      expect(gemini.extraBody).toEqual({ reasoning_effort: 'low' });
      expect(c.ai.providers[2]!.baseUrl).toBe('https://api.cloudflare.com/client/v4/accounts/acc/ai/v1');
      expect(c.ai.providers[3]).toMatchObject({ allowUserText: false });
      expect(c.ai.providers[4]).toMatchObject({ baseUrl: 'https://api.openai.com/v1', apiKey: 'sk', models: ['gpt-4o-mini'] });
    });

    it('needs both Cloudflare variables, accepts the GOOGLE_API_KEY alias and a keyless custom endpoint', () => {
      expect(load({ CLOUDFLARE_API_TOKEN: 't' }).ai.providers).toEqual([]);
      expect(load({ GOOGLE_API_KEY: 'k' }).ai.providers.map((p) => p.id)).toEqual(['gemini']);
      const local = load({ OPENAI_COMPAT_BASE_URL: 'http://localhost:11434/v1', OPENAI_COMPAT_MODEL: ' llama3 , , qwen ' }).ai.providers[0]!;
      expect(local).toMatchObject({ id: 'custom', apiKey: 'none', baseUrl: 'http://localhost:11434/v1', models: ['llama3', 'qwen'] });
    });

    it('honours LLM_PROVIDERS for order and selection and ignores unknown ids', () => {
      const env = { GROQ_API_KEY: 'g', GEMINI_API_KEY: 'k', OPENROUTER_API_KEY: 'o' };
      expect(load({ ...env, LLM_PROVIDERS: 'openrouter, groq' }).ai.providers.map((p) => p.id)).toEqual(['openrouter', 'groq']);
      expect(load({ ...env, LLM_PROVIDERS: 'groq,nonsense,gemini' }).ai.providers.map((p) => p.id)).toEqual(['groq', 'gemini']);
      expect(load({ ...env, LLM_PROVIDERS: 'nonsense' }).ai.providers).toEqual([]);
    });

    it('rejects broken provider settings with readable errors', () => {
      expect(() => load({ GEMINI_API_KEY: 'k', GEMINI_EXTRA_BODY: '{oops' })).toThrowError('Environment variable GEMINI_EXTRA_BODY must be valid JSON');
      for (const bad of ['[1,2]', '"text"', '42', 'null']) {
        expect(() => load({ GEMINI_API_KEY: 'k', GEMINI_EXTRA_BODY: bad }), bad).toThrowError('Environment variable GEMINI_EXTRA_BODY must be a JSON object');
      }
      expect(load({ GEMINI_API_KEY: 'k', GEMINI_EXTRA_BODY: '{"temperature": 0.1, "reasoning_effort": "high"}' }).ai.providers[0]!.extraBody).toEqual({ reasoning_effort: 'high', temperature: 0.1 });
      expect(() => load({ GROQ_API_KEY: 'k', GROQ_RPM: 'fast' })).toThrowError(/GROQ_RPM must be a number/);
      expect(() => load({ GROQ_API_KEY: 'k', GROQ_CONCURRENCY: '0' })).toThrowError(/GROQ_CONCURRENCY must be a whole number of at least 1/);
      expect(() => load({ OPENAI_API_KEY: 'k', OPENAI_COMPAT_JSON_MODE: 'xml' })).toThrowError(/OPENAI_COMPAT_JSON_MODE must be one of json_schema, json_object, none/);
      expect(load({ OPENAI_API_KEY: 'k', OPENAI_COMPAT_JSON_MODE: 'none' }).ai.providers[0]!.jsonMode).toBe('none');
      // errors in a provider that is not configured are not our business
      expect(() => load({ GROQ_RPM: 'fast' })).not.toThrow();
    });
  });

  describe('.env file', () => {
    it('is read from the working directory: quotes, comments, "export", CRLF and a BOM are handled; real env wins', () => {
      const dir = mkdtempSync(join(tmpdir(), 'kb-env-'));
      const cwd = process.cwd();
      const keys = ['PORT', 'HOST', 'DB_POOL_MAX', 'PUBLIC_DIR', 'WS_RING_SIZE', 'INSTANCE_ID'];
      const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
      try {
        writeFileSync(join(dir, '.env'), '\uFEFF# a comment\r\nPORT=9123\r\nexport HOST="127.0.0.1"\r\n  DB_POOL_MAX = 7  \r\nPUBLIC_DIR=\'/srv/web\'\r\nINSTANCE_ID=from-file\r\nnot a pair\r\n=novalue\r\nWS_RING_SIZE=300\r\n');
        for (const k of keys) delete process.env[k];
        process.env.WS_RING_SIZE = '77'; // already set: the file must not override it
        process.chdir(dir);
        const c = loadConfig(process.env); // the .env values land in process.env, so it has to be the very same object
        expect(c).toMatchObject({ port: 9123, host: '127.0.0.1', dbPoolMax: 7, publicDir: '/srv/web', instanceId: 'from-file' });
        expect(c.ws.ringSize).toBe(77);
      } finally {
        process.chdir(cwd);
        for (const k of keys) {
          if (saved[k] === undefined) delete process.env[k];
          else process.env[k] = saved[k];
        }
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });
});
