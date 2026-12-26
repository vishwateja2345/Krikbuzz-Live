/*
 * SEC review - transport and configuration: security headers, CORS, cache headers on user data, static file serving,
 * error leakage, deployment manifests, CI permissions.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startApp, type Running } from './harness';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (file: string): string => readFileSync(join(root, file), 'utf8');

let app: Running;
let token: string;
let publicDir: string;

beforeAll(async () => {
  publicDir = mkdtempSync(join(tmpdir(), 'kb-sec-public-'));
  mkdirSync(join(publicDir, 'assets'));
  mkdirSync(join(publicDir, '.git'));
  writeFileSync(join(publicDir, 'index.html'), '<!doctype html><title>t</title>');
  writeFileSync(join(publicDir, 'assets', 'app.js'), 'console.log(1)');
  writeFileSync(join(publicDir, '.env'), 'JWT_SECRET=do-not-serve');
  writeFileSync(join(publicDir, '.git', 'config'), '[core]');
  writeFileSync(join(dirname(publicDir), 'kb-sec-outside.txt'), 'outside-the-root');
  app = await startApp({ env: { PUBLIC_DIR: publicDir } });
  token = (await app.signup()).token;
});
afterAll(async () => {
  await app.close();
  rmSync(publicDir, { recursive: true, force: true });
  rmSync(join(dirname(publicDir), 'kb-sec-outside.txt'), { force: true });
});

describe('SEC-TRANSPORT regressions', () => {
  it('Regression [L]: dotfiles under PUBLIC_DIR (.env, .git/config) are never served', async () => {
    const served: string[] = [];
    for (const p of ['/.env', '/.git/config']) {
      const r = await app.call('GET', p);
      if (/do-not-serve|\[core\]/.test(r.text)) served.push(p);
    }
    expect(served).toEqual([]);
  });
});

describe('SEC-TRANSPORT solid', () => {
  it('SOLID: CSP forbids inline/remote script, plugins, framing and base-tag injection; other hardening headers are present', async () => {
    const r = await app.call('GET', '/api/health');
    const csp = r.headers.get('content-security-policy') ?? '';
    const dir = (name: string) => csp.split(';').find((d) => d.trim().startsWith(`${name} `))?.trim() ?? '';
    expect(dir('script-src')).toBe("script-src 'self'");
    expect(dir('object-src')).toBe("object-src 'none'");
    expect(dir('frame-ancestors')).toBe("frame-ancestors 'none'");
    expect(dir('base-uri')).toBe("base-uri 'self'");
    expect(dir('default-src')).toBe("default-src 'self'");
    expect(r.headers.get('x-content-type-options')).toBe('nosniff');
    expect(r.headers.get('referrer-policy')).toBe('no-referrer');
    expect(r.headers.get('strict-transport-security')).toMatch(/max-age=\d{7,}/);
    expect(r.headers.get('cross-origin-opener-policy')).toBe('same-origin');
    expect(r.headers.get('x-powered-by')).toBeNull();
  });

  it('SOLID: the SPA is served from the static root, SPA routes fall back to index.html and traversal never leaves the root', async () => {
    expect((await app.call('GET', '/assets/app.js')).status).toBe(200);
    expect((await app.call('GET', '/some/spa/route')).text).toContain('<title>t</title>');
    for (const p of ['/../kb-sec-outside.txt', '/%2e%2e/kb-sec-outside.txt', '/assets/..%2f..%2fkb-sec-outside.txt', '/..%5ckb-sec-outside.txt', '/%2e%2e%2fkb-sec-outside.txt', '/assets/%2e%2e/%2e%2e/kb-sec-outside.txt', '/assets/app.js%00.png']) {
      const r = await app.call('GET', p);
      expect(r.text, p).not.toContain('outside-the-root');
    }
    expect((await app.call('GET', '/api/does-not-exist')).status).toBe(404);
    expect((await app.call('GET', '/missing.png')).status).toBe(404);
  });

  it('SOLID: responses that carry user data are Cache-Control: no-store', async () => {
    await app.call('POST', '/api/matches/demo/predictions', { token, body: { innings: 1, over: 2, bucket: '6-10' } });
    const login = await app.call('POST', '/api/auth/login', { body: { email: 'nobody@example.com', password: 'x' } });
    expect(login.status).toBe(401);
    const own = [
      await app.call('GET', '/api/auth/me', { token }),
      await app.call('GET', '/api/matches/demo/predictions/mine', { token }),
      await app.call('GET', '/api/matches/demo/predictions/open', { token }),
      await app.call('GET', '/api/matches/demo/leaderboard', { token }),
      await app.call('POST', '/api/auth/signup', { body: { email: 'cache@example.com', password: 'correct horse battery', name: 'c' } }),
      await app.call('POST', '/api/auth/login', { body: { email: 'cache@example.com', password: 'correct horse battery' } }),
      await app.call('POST', '/api/matches/demo/ask', { token, body: { question: 'score?' } }),
    ];
    for (const r of own) expect(r.headers.get('cache-control'), `${r.status}`).toBe('no-store');
  });

  it('SOLID: CORS has no credentials mode (tokens travel in the Authorization header, there are no cookies) and no cookies are ever set', async () => {
    const pre = await fetch(`${app.base}/api/auth/me`, { method: 'OPTIONS', headers: { origin: 'https://evil.example', 'access-control-request-method': 'GET', 'access-control-request-headers': 'authorization' } });
    expect(pre.headers.get('access-control-allow-credentials')).toBeNull();
    const login = await app.call('POST', '/api/auth/login', { body: { email: 'nobody@example.com', password: 'x' } });
    expect(login.headers.get('set-cookie')).toBeNull();
  });

  it('SOLID: errors never leak stack traces, SQL or file paths', async () => {
    const texts: string[] = [];
    texts.push((await app.call('POST', '/api/auth/login', { rawBody: '{"email":', headers: { 'content-type': 'application/json' } })).text);
    texts.push((await app.call('GET', '/api/matches/demo/chat?before=2147483648')).text);
    texts.push((await app.call('GET', '/api/matches/demo/chat?before=abc')).text);
    texts.push((await app.call('PUT', '/api/matches/demo/snapshot')).text);
    texts.push((await app.call('POST', '/api/matches/demo/ask', { token, body: { question: 12345 } })).text);
    for (const t of texts) expect(t).not.toMatch(/\bat \S+\.(?:ts|js):\d+|node_modules|\/Users\/|select |insert |pg_|syntax error|invalid input syntax|PGlite|stack/i);
  });
});

describe('SEC-DEPLOY solid', () => {
  it('SOLID: the image runs as a non-root user, installs production dependencies only and ships no env files or secrets', () => {
    const docker = read('Dockerfile');
    expect(docker).toMatch(/^USER node$/m);
    expect(docker).toMatch(/npm ci --omit=dev/);
    expect(read('.dockerignore')).toMatch(/^\.env$/m);
    expect(read('.gitignore')).toMatch(/^\.env$/m);
    expect(docker).not.toMatch(/(?:KEY|SECRET|PASSWORD|TOKEN)\s*=\s*\S{8,}/);
  });

  it('SOLID: CI workflows are least-privilege (read-only token, no secrets exposed to pull requests, no script injection)', () => {
    const ci = read('.github/workflows/ci.yml');
    expect(ci).toMatch(/^permissions:\s*\n\s+contents: read/m);
    expect(ci).not.toMatch(/pull_request_target/);
    expect(ci).not.toMatch(/secrets\./);
    const keep = read('.github/workflows/keepalive.yml');
    expect(keep).toMatch(/^permissions: \{\}/m);
    expect(keep).not.toMatch(/run:[^\n]*\$\{\{/); // untrusted values reach the shell only through env:
  });

  it('SOLID: .env.example holds no real credentials', () => {
    for (const line of read('.env.example').split('\n')) {
      const m = /^(?:[A-Z0-9_]*(?:KEY|SECRET|PASSWORD|TOKEN))=(.+)$/.exec(line.trim());
      expect(m, line).toBeNull();
    }
  });
});

describe('SEC-DEPLOY regressions', () => {
  it('Regression [M]: the compose file must not publish an admin account with a known password on every network interface', () => {
    const compose = read('docker-compose.yml');
    const knownPassword = /ADMIN_PASSWORD:\s*\$\{ADMIN_PASSWORD:-admin12345\}/.test(compose);
    const proxyPort = /^\s+-\s*"([^"]*:)?\$\{PROXY_PORT:-\d+\}:\d+"/m.exec(compose);
    const loopbackOnly = /127\.0\.0\.1:\$\{PROXY_PORT/.test(compose);
    expect(knownPassword && !!proxyPort && !loopbackOnly, 'ADMIN_PASSWORD defaults to admin12345 and the proxy listens on 0.0.0.0').toBe(false);
  });
});
