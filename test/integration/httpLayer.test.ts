// The HTTP layer: security headers and CSP, the web client's static files and SPA fallback, JSON 404s, gzip, CORS and body limits.
import { existsSync, readdirSync } from 'node:fs';
import http from 'node:http';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createManualMatch, simulateBalls, startTestServer, type TestServer } from '../helpers/server';

interface Raw {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
  text: string;
}

/** A request that is sent exactly as written: no path normalisation, no automatic decompression. */
function raw(srv: Pick<TestServer, 'port'>, path: string, o: { method?: string; headers?: Record<string, string>; body?: string | Buffer } = {}): Promise<Raw> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: srv.port, path, method: o.method ?? 'GET', headers: o.headers, agent: false }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => {
        const body = Buffer.concat(chunks);
        resolve({ status: res.statusCode ?? 0, headers: res.headers, body, text: body.toString('utf8') });
      });
    });
    req.on('error', reject);
    req.end(o.body);
  });
}

let srv: TestServer;

beforeAll(async () => {
  srv = await startTestServer({ simEnabled: false });
});

afterAll(async () => {
  await srv?.stop();
});

describe('security headers', () => {
  it('sends hardening headers on API answers and takes away x-powered-by', async () => {
    const res = await raw(srv, '/api/health');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['x-frame-options']).toBeTruthy();
    expect(res.headers['referrer-policy']).toBe('no-referrer');
    expect(res.headers['strict-transport-security']).toContain('max-age=');
    expect(res.headers['x-powered-by']).toBeUndefined();
    expect(res.headers['cross-origin-resource-policy']).toBe('cross-origin');
  });

  it('serves a strict content security policy with the page and the SPA fallback', async () => {
    for (const path of ['/', '/match/demo', '/api/health']) {
      const csp = (await raw(srv, path)).headers['content-security-policy'] as string;
      expect(csp, path).toBeTruthy();
      const directive = (name: string) => csp.split(';').map((d) => d.trim()).find((d) => d.startsWith(`${name} `));
      expect(directive('default-src')).toBe("default-src 'self'");
      expect(directive('script-src')).toBe("script-src 'self'");
      expect(directive('object-src')).toBe("object-src 'none'");
      expect(directive('frame-ancestors')).toBe("frame-ancestors 'none'");
      expect(directive('base-uri')).toBe("base-uri 'self'");
      expect(directive('form-action')).toBe("form-action 'self'");
      expect(directive('connect-src')).toContain('wss:');
      expect(csp).not.toContain('unsafe-eval');
      expect(directive('script-src')).not.toContain('unsafe-inline');
    }
  });

  it('keeps every API answer out of caches', async () => {
    const id = await createManualMatch(srv, 2);
    for (const path of ['/api/matches', `/api/matches/${id}`, `/api/matches/${id}/balls`, `/api/matches/${id}/snapshot`, `/api/matches/${id}/leaderboard`, '/api/config']) {
      const res = await raw(srv, path);
      expect(res.status, path).toBe(200);
      if (path !== '/api/config') expect(res.headers['cache-control'], path).toBe('no-store');
    }
  });
});

describe('the web client', () => {
  it('serves index.html at / and for every client-side route, never cached', async () => {
    for (const path of ['/', '/index.html', '/match/demo', '/some/deep/link?x=1', '/leaderboard']) {
      const res = await raw(srv, path);
      expect(res.status, path).toBe(200);
      expect(res.headers['content-type'], path).toContain('text/html');
      expect(res.headers['cache-control'], path).toBe('no-cache');
      expect(res.text, path).toContain('<div id="root">');
    }
    const head = await raw(srv, '/match/demo', { method: 'HEAD' });
    expect(head.status).toBe(200);
    expect(head.body.length).toBe(0);
  });

  it('caches hashed assets forever, the service worker and manifest never, everything else for a day', async () => {
    expect((await raw(srv, '/assets/index-abc123.js')).headers['cache-control']).toBe('public, max-age=31536000, immutable');
    for (const path of ['/sw.js', '/manifest.webmanifest', '/index.html']) expect((await raw(srv, path)).headers['cache-control'], path).toBe('no-cache');
    expect((await raw(srv, '/robots.txt')).headers['cache-control']).toBe('public, max-age=86400');
  });

  it('serves scripts with a script content type and honours conditional requests', async () => {
    const first = await raw(srv, '/assets/index-abc123.js');
    expect(first.headers['content-type']).toMatch(/javascript/);
    const etag = first.headers.etag as string;
    expect(etag).toBeTruthy();
    const again = await raw(srv, '/assets/index-abc123.js', { headers: { 'if-none-match': etag } });
    expect(again.status).toBe(304);
    expect(again.body.length).toBe(0);
  });

  it('answers a missing asset with a JSON 404, not the page (a worker would cache HTML as a script)', async () => {
    for (const path of ['/assets/missing-123.js', '/nope.css', '/images/logo.png', '/favicon.ico']) {
      const res = await raw(srv, path);
      expect(res.status, path).toBe(404);
      expect(res.headers['content-type'], path).toContain('application/json');
      expect(JSON.parse(res.text)).toMatchObject({ error: 'not_found' });
    }
  });

  it('does not serve files from outside the public directory', async () => {
    for (const path of ['/../package.json', '/%2e%2e/package.json', '/assets/%2e%2e/%2e%2e/package.json', '/..%2fpackage.json', '/assets/../../package.json', '/%00', '/assets/%00.js']) {
      const res = await raw(srv, path);
      expect(res.text, path).not.toContain('krikbuzz-live');
      expect([200, 400, 403, 404], path).toContain(res.status);
      if (res.status === 200) expect(res.text).toContain('<div id="root">');
    }
  });
});

describe('unknown routes and methods answer JSON', () => {
  it('answers 404 with {error:"not_found"} for unknown API paths, any method and the bare /ws path', async () => {
    for (const [method, path] of [['GET', '/api/unknown'], ['POST', '/api/unknown'], ['GET', '/api/'], ['GET', '/api/matches/demo/nothing'], ['PUT', '/api/matches'], ['DELETE', '/api/health'], ['GET', '/ws'], ['POST', '/anything']] as const) {
      const res = await raw(srv, path, { method });
      expect(res.status, `${method} ${path}`).toBe(404);
      expect(res.headers['content-type'], `${method} ${path}`).toContain('application/json');
      expect(JSON.parse(res.text)).toMatchObject({ error: 'not_found', message: expect.stringContaining(path) });
    }
  });

  it('answers a match id that cannot exist with 404 match_not_found, not a server error', async () => {
    for (const id of ['UPPER', 'has%20space', 'x'.repeat(101), '%E2%9C%93', '..', 'a;b']) {
      const res = await raw(srv, `/api/matches/${id}/balls`);
      expect(res.status, id).toBe(404);
      // An id over the router's parameter limit never reaches the match handler.
      expect(['match_not_found', 'not_found'], id).toContain(JSON.parse(res.text).error);
    }
  });

  it('limits a request body to 32 KB with a JSON 413', async () => {
    const big = JSON.stringify({ email: 'a@b.co', password: 'x'.repeat(40_000) });
    const res = await raw(srv, '/api/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: big });
    expect(res.status).toBe(413);
    expect(res.headers['content-type']).toContain('application/json');
  });
});

describe('compression', () => {
  let matchId: string;

  beforeAll(async () => {
    matchId = await createManualMatch(srv, 20);
    await simulateBalls(srv, matchId, { balls: 60 });
  });

  it('gzips a large JSON answer and the payload is the same once decompressed', async () => {
    const path = `/api/matches/${matchId}/balls?since=0`;
    const plain = await raw(srv, path, { headers: { 'accept-encoding': 'identity' } });
    const gz = await raw(srv, path, { headers: { 'accept-encoding': 'gzip' } });
    expect(plain.headers['content-encoding']).toBeUndefined();
    expect(plain.body.length).toBeGreaterThan(20_000);
    expect(gz.headers['content-encoding']).toBe('gzip');
    expect(String(gz.headers.vary).toLowerCase()).toContain('accept-encoding');
    expect(gz.body.length).toBeLessThan(plain.body.length / 4);
    expect(JSON.parse(gunzipSync(gz.body).toString())).toEqual(JSON.parse(plain.text));
  });

  it('gzips the snapshot and the web client\'s scripts, but not small answers or clients that did not ask', async () => {
    const snapshot = await raw(srv, `/api/matches/${matchId}/snapshot`, { headers: { 'accept-encoding': 'gzip, deflate' } });
    expect(snapshot.headers['content-encoding']).toMatch(/gzip|deflate/);
    const script = await raw(srv, '/assets/index-abc123.js', { headers: { 'accept-encoding': 'gzip' } });
    expect(script.headers['content-encoding']).toBe('gzip');
    const health = await raw(srv, '/api/health', { headers: { 'accept-encoding': 'gzip' } });
    expect(health.headers['content-encoding']).toBeUndefined();
    expect(JSON.parse(health.text)).toEqual({ status: 'ok' });
    const unaware = await raw(srv, `/api/matches/${matchId}/balls?since=0`, { headers: {} });
    expect(unaware.headers['content-encoding']).toBeUndefined();
  });

  it('serves the same JSON whether the client accepts gzip or not (fetch decompresses by itself)', async () => {
    const viaFetch = await srv.getJson(`/api/matches/${matchId}/balls?since=0`);
    expect(viaFetch.status).toBe(200);
    expect(viaFetch.json.balls).toHaveLength(60);
  });
});

describe('CORS', () => {
  it('answers a preflight for the chat call, and exposes Retry-After to browsers', async () => {
    const res = await raw(srv, '/api/matches/demo/chat', {
      method: 'OPTIONS',
      headers: { origin: 'https://fans.example.org', 'access-control-request-method': 'POST', 'access-control-request-headers': 'content-type,authorization' },
    });
    expect(res.status).toBe(204);
    expect(res.headers['access-control-allow-origin']).toBe('https://fans.example.org');
    expect(String(res.headers['access-control-allow-headers']).toLowerCase()).toContain('authorization');
    expect(String(res.headers['access-control-allow-headers']).toLowerCase()).toContain('content-type');
    expect(res.headers['access-control-max-age']).toBe('86400');
    const get = await raw(srv, '/api/matches', { headers: { origin: 'https://fans.example.org' } });
    expect(String(get.headers['access-control-expose-headers']).toLowerCase()).toContain('retry-after');
  });

  it('only allows the configured origins when CORS_ORIGINS is set', async () => {
    const strict = await startTestServer({ simEnabled: false, env: { CORS_ORIGINS: 'https://app.example' } });
    try {
      const allowed = await raw(strict, '/api/matches', { headers: { origin: 'https://app.example' } });
      expect(allowed.headers['access-control-allow-origin']).toBe('https://app.example');
      const other = await raw(strict, '/api/matches', { headers: { origin: 'https://evil.example' } });
      expect(other.status).toBe(200);
      expect(other.headers['access-control-allow-origin']).toBeUndefined();
    } finally {
      await strict.stop();
    }
  });
});

describe('operational endpoints', () => {
  it('reports readiness without leaking secrets', async () => {
    const res = await srv.getJson('/api/ready');
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({
      status: 'ok',
      instance: srv.cfg.instanceId,
      db: { kind: process.env.TEST_DATABASE_URL ? 'pg' : 'pglite', ok: true },
      bus: { kind: 'local', healthy: true },
      limiter: 'memory',
      connections: { connections: expect.any(Number) },
      ai: { providers: [] },
    });
    expect(res.text).not.toContain(srv.jwtSecret);
    expect(res.text).not.toContain(srv.adminPassword);
    expect(res.json.push).not.toHaveProperty('lastError');
  });

  it('answers 503 from /api/ready when the database is down, while /api/health stays a liveness check', async () => {
    const db = srv.ctx.db;
    const original = db.query;
    db.query = (async () => {
      throw new Error('connection refused');
    }) as typeof original;
    try {
      const res = await srv.getJson('/api/ready');
      expect(res.status).toBe(503);
      expect(res.json).toMatchObject({ status: 'degraded', db: { ok: false } });
      expect(res.text).not.toContain('connection refused');
      expect((await srv.getJson('/api/health')).json).toEqual({ status: 'ok' });
    } finally {
      db.query = original;
    }
  });

  it('answers 503 with Retry-After while the database cannot be reached, and 500 for any other fault', async () => {
    const db = srv.ctx.db;
    const { query, tx } = db;
    const failWith = (err: Error) => {
      db.query = db.tx = (async () => {
        throw err;
      }) as never;
    };
    try {
      failWith(Object.assign(new Error('getaddrinfo ENOTFOUND postgres'), { code: 'ENOTFOUND' }));
      const down = await srv.getJson('/api/matches/demo/predictions/leaderboard?limit=77');
      const list = await srv.getJson('/api/matches');
      for (const res of [down, list].filter((r) => r.status !== 404)) {
        expect(res.status).toBe(503);
        expect(res.json.error).toBe('temporarily_unavailable');
        expect(res.headers.get('retry-after')).toBe('5');
        expect(res.text).not.toContain('postgres');
      }
      failWith(new Error('column "x" does not exist'));
      const wrong = await srv.getJson('/api/matches');
      expect(wrong.status).toBe(500);
      expect(wrong.text).not.toContain('column');
    } finally {
      db.query = query;
      db.tx = tx;
    }
  });

  it('publishes the client configuration, including the chat limit', async () => {
    const res = await srv.getJson('/api/config');
    expect(res.json).toMatchObject({ matchId: 'demo', features: { ai: false, push: true, redis: false }, limits: { chat: { limit: 5, windowMs: 10_000 } }, version: expect.any(String) });
    // Push is on out of the box (the server makes its own VAPID key); the same public key is what /api/push/key returns.
    expect(res.json.vapidPublicKey).toEqual(expect.any(String));
    expect((await srv.getJson('/api/push/key')).json).toEqual({ enabled: true, publicKey: res.json.vapidPublicKey });
    expect(res.text).not.toContain(srv.jwtSecret);
  });
});

// The same checks against the real production build, when `npm run build:web` has been run.
const BUILD = fileURLToPath(new URL('../../dist/web', import.meta.url));

describe.skipIf(!existsSync(join(BUILD, 'index.html')))('the built web client (dist/web)', () => {
  let built: TestServer;

  beforeAll(async () => {
    built = await startTestServer({ simEnabled: false, publicDir: BUILD });
  });

  afterAll(async () => {
    await built?.stop();
  });

  it('loads under the content security policy: no inline script, no inline handlers, everything it references is served', async () => {
    const page = await raw(built, '/');
    expect(page.status).toBe(200);
    expect(page.text, 'an inline <script> would be blocked by script-src \'self\'').not.toMatch(/<script(?![^>]*\ssrc=)[^>]*>\s*\S/i);
    expect(page.text).not.toMatch(/\son(?:click|load|error)=/i);
    const refs = [...page.text.matchAll(/(?:src|href)="(\/[^"/][^"]*)"/g)].map((m) => m[1]!);
    expect(refs.length).toBeGreaterThanOrEqual(3);
    for (const ref of refs) {
      const res = await raw(built, ref);
      expect(res.status, ref).toBe(200);
      expect(res.headers['content-type'], ref).not.toContain('text/html');
      if (ref.startsWith('/assets/')) expect(res.headers['cache-control'], ref).toBe('public, max-age=31536000, immutable');
    }
  });

  it('serves every hashed asset with a long-lived cache and the right content type', async () => {
    const files = readdirSync(join(BUILD, 'assets'));
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      const res = await raw(built, `/assets/${file}`);
      expect(res.status, file).toBe(200);
      expect(res.headers['cache-control'], file).toBe('public, max-age=31536000, immutable');
      if (file.endsWith('.js')) expect(res.headers['content-type'], file).toMatch(/javascript/);
      if (file.endsWith('.css')) expect(res.headers['content-type'], file).toContain('text/css');
    }
  });

  it('serves the service worker and the manifest uncached, and every icon the manifest names', async () => {
    const worker = await raw(built, '/sw.js');
    expect(worker.status).toBe(200);
    expect(worker.headers['content-type']).toMatch(/javascript/);
    expect(worker.headers['cache-control']).toBe('no-cache');
    const manifestRes = await raw(built, '/manifest.webmanifest');
    expect(manifestRes.status).toBe(200);
    expect(manifestRes.headers['cache-control']).toBe('no-cache');
    expect(manifestRes.headers['content-type']).toMatch(/json/);
    const manifest = JSON.parse(manifestRes.text) as { name: string; start_url: string; icons: Array<{ src: string; type?: string }> };
    expect(manifest.name).toEqual(expect.any(String));
    expect(manifest.icons.length).toBeGreaterThan(0);
    for (const icon of manifest.icons) {
      const res = await raw(built, icon.src.startsWith('/') ? icon.src : `/${icon.src}`);
      expect(res.status, icon.src).toBe(200);
      expect(res.headers['content-type'], icon.src).toMatch(/^image\//);
    }
  });

  it('serves the same page for a client-side route and answers a missing script with a JSON 404', async () => {
    const root = await raw(built, '/');
    const route = await raw(built, '/match/demo');
    expect(route.status).toBe(200);
    expect(route.text).toBe(root.text);
    const missing = await raw(built, '/assets/index-doesnotexist.js');
    expect(missing.status).toBe(404);
    expect(missing.headers['content-type']).toContain('application/json');
  });
});
