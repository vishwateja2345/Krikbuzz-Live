// Authentication and authorization: forged, expired and tampered tokens, roles re-read from the database, hostile
// sign-up input, and the brute-force guard on login.
import { SignJWT } from 'jose';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { unique, type Fan } from '../helpers/contract';
import { createManualMatch, startTestServer, type TestServer } from '../helpers/server';
import { WsClient } from '../helpers/ws';

const SECRET = 'integration-secret-that-only-the-server-knows';
const key = (s: string) => new TextEncoder().encode(s);
const b64 = (value: unknown) => Buffer.from(typeof value === 'string' ? value : JSON.stringify(value)).toString('base64url');
const now = () => Math.floor(Date.now() / 1000);

interface ForgeOptions {
  sub: string;
  secret?: string;
  alg?: 'HS256' | 'HS384' | 'HS512';
  iss?: string;
  aud?: string;
  iat?: number;
  exp?: number;
  role?: string;
}

/** A token built exactly like the server's own, so a rejection can only be about the one thing we changed. */
function forge(o: ForgeOptions): Promise<string> {
  return new SignJWT({ role: o.role ?? 'fan', name: 'Forged' })
    .setProtectedHeader({ alg: o.alg ?? 'HS256', typ: 'JWT' })
    .setSubject(o.sub)
    .setIssuer(o.iss ?? 'krikbuzz-live')
    .setAudience(o.aud ?? 'krikbuzz-fans')
    .setIssuedAt(o.iat ?? now())
    .setExpirationTime(o.exp ?? now() + 3600)
    .sign(key(o.secret ?? SECRET));
}

let srv: TestServer;
let fan: Fan;
let adminId: string;
let matchId: string;

beforeAll(async () => {
  srv = await startTestServer({ simEnabled: false, jwtSecret: SECRET });
  fan = await srv.signup();
  adminId = (await srv.ctx.users.findAuthByEmail(srv.adminEmail))!.id;
  matchId = await createManualMatch(srv, 2);
});

afterAll(async () => {
  await srv?.stop();
});

const me = (token: string) => srv.getJson('/api/auth/me', token);
const simulate = (token: string) => srv.postJson(`/api/matches/${matchId}/simulate`, { event: 'dot' }, token);

describe('bearer tokens', () => {
  it('accepts a token the test forged with the real secret (control: the negative cases below change one thing each)', async () => {
    expect((await me(await forge({ sub: fan.user.id }))).status).toBe(200);
  });

  it('rejects an expired token', async () => {
    const expired = await forge({ sub: fan.user.id, iat: now() - 7200, exp: now() - 60 });
    expect((await me(expired)).status).toBe(401);
    const chat = await srv.postJson(`/api/matches/${matchId}/chat`, { text: 'hello from an expired session' }, expired);
    expect(chat.status).toBe(401);
  });

  it('rejects a token signed with another secret, issuer or audience', async () => {
    expect((await me(await forge({ sub: fan.user.id, secret: 'some-other-secret-entirely-different' }))).status).toBe(401);
    expect((await me(await forge({ sub: fan.user.id, iss: 'someone-else' }))).status).toBe(401);
    expect((await me(await forge({ sub: fan.user.id, aud: 'another-audience' }))).status).toBe(401);
  });

  it('rejects an unsigned token ("alg": "none"), however it is spelled', async () => {
    const payload = { sub: adminId, role: 'admin', iss: 'krikbuzz-live', aud: 'krikbuzz-fans', iat: now(), exp: now() + 3600 };
    for (const alg of ['none', 'None', 'NONE', 'nOnE']) {
      const token = `${b64({ alg, typ: 'JWT' })}.${b64(payload)}.`;
      expect((await me(token)).status, alg).toBe(401);
      expect((await simulate(token)).status, alg).toBe(401);
    }
  });

  it('rejects an algorithm other than HS256, even with the right secret', async () => {
    for (const alg of ['HS384', 'HS512'] as const) expect((await me(await forge({ sub: fan.user.id, alg }))).status, alg).toBe(401);
  });

  it('rejects a token whose payload or header was changed after signing', async () => {
    const real = (await srv.login(fan.email, fan.password)).json.token as string;
    const [header, payload, signature] = real.split('.') as [string, string, string];
    const asAdmin = { ...JSON.parse(Buffer.from(payload, 'base64url').toString()), sub: adminId, role: 'admin' };
    expect((await me(`${header}.${b64(asAdmin)}.${signature}`)).status).toBe(401);
    expect((await me(`${b64({ alg: 'HS512', typ: 'JWT' })}.${payload}.${signature}`)).status).toBe(401);
    expect((await me(`${header}.${payload}.${signature.slice(0, -2)}AA`)).status).toBe(401);
    expect((await me(`${header}.${payload}`)).status).toBe(401);
    expect((await me(`${header}.${payload}.${signature}.extra`)).status).toBe(401);
  });

  it('answers 401, never 500, for a valid token whose user does not exist or whose subject is not an id', async () => {
    const subjects = ['00000000-0000-4000-8000-000000000000', "1' OR '1'='1", '../../etc/passwd', '', 'x'.repeat(5000)];
    for (const sub of subjects) {
      const res = await me(await forge({ sub }));
      expect(res.status, sub.slice(0, 20)).toBe(401);
    }
  });

  it('reads the role from the database, not from the token: an "admin" claim does not make a fan an admin', async () => {
    const claimed = await forge({ sub: fan.user.id, role: 'admin' });
    expect((await me(claimed)).json.user.role).toBe('fan');
    expect((await simulate(claimed)).status).toBe(403);
  });

  it('follows a role change at once: the same token gains and loses admin rights without a new login', async () => {
    const who = await srv.signup();
    expect((await simulate(who.token)).status).toBe(403);
    await srv.ctx.db.query("update users set role = 'admin' where id = $1", [who.user.id]);
    srv.ctx.users.invalidate(who.user.id);
    expect((await simulate(who.token)).status).toBe(200);
    expect((await me(who.token)).json.user.role).toBe('admin');
    await srv.ctx.db.query("update users set role = 'fan' where id = $1", [who.user.id]);
    srv.ctx.users.invalidate(who.user.id);
    expect((await simulate(who.token)).status).toBe(403);
  });

  it('stops honouring the token of a user who was deleted', async () => {
    const gone = await srv.signup();
    expect((await me(gone.token)).status).toBe(200);
    await srv.ctx.db.query('delete from users where id = $1', [gone.user.id]);
    srv.ctx.users.invalidate(gone.user.id);
    expect((await me(gone.token)).status).toBe(401);
  });

  it('only takes the token from the Authorization header, in the Bearer scheme', async () => {
    const token = fan.token;
    const send = (headers: Record<string, string>, path = '/api/auth/me') => srv.request('GET', path, { headers });
    expect((await send({ authorization: `Bearer ${token}` })).status).toBe(200);
    expect((await send({ authorization: `bearer ${token}` })).status).toBe(200);
    expect((await send({ authorization: `Bearer    ${token}` })).status).toBe(200);
    expect((await send({ authorization: `Token ${token}` })).status).toBe(401);
    expect((await send({ authorization: token })).status).toBe(401);
    expect((await send({ authorization: 'Bearer' })).status).toBe(401);
    expect((await send({ authorization: `Bearer ${token} extra` })).status).toBe(401);
    expect((await send({}, `/api/auth/me?token=${token}`)).status).toBe(401);
    expect((await send({ cookie: `token=${token}` })).status).toBe(401);
  });

  it('treats a bad WebSocket token as anonymous: the socket opens but no private events ever arrive', async () => {
    const freshMatch = await createManualMatch(srv, 2);
    const bad = await WsClient.connect(srv.wsBase, { matchId: freshMatch, token: 'not-a-token' });
    const forgedForFan = await WsClient.connect(srv.wsBase, { matchId: freshMatch, token: await forge({ sub: fan.user.id, secret: 'wrong-secret-for-the-ws-case' }) });
    try {
      const target = await srv.signup();
      const targetSocket = await WsClient.connect(srv.wsBase, { matchId: freshMatch, token: target.token });
      expect((await srv.postJson(`/api/matches/${freshMatch}/predictions`, { innings: 1, over: 0, bucket: '0-5' }, target.token)).status).toBe(201);
      await srv.postJson(`/api/matches/${freshMatch}/simulate`, { balls: 6, event: 'dot' }, await srv.adminToken());
      await targetSocket.waitForFrame('prediction_result', () => true, 5000);
      await bad.waitForFrame('over', () => true, 5000);
      expect(bad.ofType('prediction_result')).toHaveLength(0);
      expect(forgedForFan.ofType('prediction_result')).toHaveLength(0);
      targetSocket.terminate();
    } finally {
      bad.terminate();
      forgedForFan.terminate();
    }
  });
});

describe('sign-up and login with hostile input', () => {
  const signup = (body: unknown) => srv.request('POST', '/api/auth/signup', { body });

  it('stores only a hash of the password, never the password', async () => {
    const who = await srv.signup();
    const { rows } = await srv.ctx.db.query<{ password_hash: string }>('select password_hash from users where id = $1', [who.user.id]);
    expect(rows[0]!.password_hash).not.toBe(who.password);
    expect(rows[0]!.password_hash).not.toContain(who.password);
    expect(rows[0]!.password_hash.length).toBeGreaterThan(40);
  });

  it('answers 400, never 500, for input of the wrong shape', async () => {
    const good = { email: `shape.${unique()}@example.com`, password: 'Str0ng-pass-123', name: 'Shape' };
    const bodies: unknown[] = [
      [],
      'a string',
      null,
      { ...good, email: { $ne: null } },
      { ...good, email: ['a@b.co'] },
      { ...good, email: `${'a'.repeat(250)}@example.com` },
      { ...good, password: 'x'.repeat(129) },
      { ...good, password: 12345678 },
      { ...good, name: 'n'.repeat(51) },
      { ...good, name: { first: 'x' } },
      { ...good, name: 'with\u0000nul' },
      { ...good, email: `nul${unique()}\u0000@example.com` },
    ];
    for (const body of bodies) {
      const res = await signup(body);
      expect(res.status, JSON.stringify(body)?.slice(0, 60)).toBe(400);
      expect(res.json.error).toEqual(expect.any(String));
    }
  });

  it('keeps unicode names, trims the e-mail and treats its letter case as the same account', async () => {
    const tag = unique();
    const res = await signup({ email: `  Mixed.${tag}@Example.COM  `, password: 'Str0ng-pass-123', name: 'Ravi \u0930\u0935\u093f Kum\u00e1r' });
    expect(res.status).toBe(201);
    expect(res.json.user).toMatchObject({ email: `mixed.${tag}@example.com`, name: 'Ravi \u0930\u0935\u093f Kum\u00e1r', role: 'fan' });
    expect((await srv.login(`MIXED.${tag}@example.com`, 'Str0ng-pass-123')).status).toBe(200);
  });

  it('refuses an abusive display name with 422', async () => {
    const res = await signup({ email: `rude.${unique()}@example.com`, password: 'Str0ng-pass-123', name: 'you idiot loser' });
    expect(res.status).toBe(422);
    expect(res.json.error).toBe('name_blocked');
  });

  it('does not let anyone sign up as the admin account', async () => {
    const res = await signup({ email: srv.adminEmail, password: 'Str0ng-pass-123', name: 'Takeover' });
    expect(res.status).toBe(409);
    expect((await srv.login(srv.adminEmail, 'Str0ng-pass-123')).status).toBe(401);
  });

  it('answers a malformed JSON body with a JSON 400 and a wrong content type with a JSON 415', async () => {
    const broken = await srv.request('POST', '/api/auth/login', { rawBody: '{"email": "a@b.co", "password": ' });
    expect(broken.status).toBe(400);
    expect(broken.headers.get('content-type')).toContain('application/json');
    const xml = await srv.request('POST', '/api/auth/login', { rawBody: '<xml/>', headers: { 'content-type': 'application/xml' } });
    expect(xml.status).toBe(415);
    expect(xml.headers.get('content-type')).toContain('application/json');
  });

  it('limits failed logins per account: ten wrong passwords, then even the right one is refused (429) until the window passes', async () => {
    const victim = await srv.signup();
    const other = await srv.signup();
    for (let i = 0; i < 10; i++) expect((await srv.postJson('/api/auth/login', { email: victim.email, password: `wrong-${i}` })).status).toBe(401);
    const locked = await srv.postJson('/api/auth/login', { email: victim.email, password: victim.password });
    expect(locked.status).toBe(429);
    expect(Number(locked.headers.get('retry-after'))).toBeGreaterThan(0);
    // Somebody else's account is untouched, and the lock is by account, not by caller.
    expect((await srv.login(other.email, other.password)).status).toBe(200);
  });

  it('counts only failed logins toward the lock: successful ones hand their attempt back', async () => {
    const who = await srv.signup();
    const login = (password: string) => srv.postJson('/api/auth/login', { email: who.email, password });
    for (let i = 0; i < 9; i++) expect((await login('nope-nope')).status).toBe(401);
    // Ten attempts in all, but only nine failures: the successful one did not use up an attempt.
    expect((await login(who.password)).status).toBe(200);
    expect((await login('nope-nope')).status).toBe(401);
    expect((await login(who.password)).status).toBe(429);
  });
});
