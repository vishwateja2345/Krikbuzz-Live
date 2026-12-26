import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import type { WebSocket } from 'ws';
import { loadConfig } from '../../src/server/config';
import { sleep, startApp, type Running } from './harness';

const apps: Running[] = [];
const boot = async (opts: Parameters<typeof startApp>[0] = {}): Promise<Running> => {
  const app = await startApp(opts);
  apps.push(app);
  return app;
};
afterEach(async () => {
  await Promise.all(apps.splice(0).map((a) => a.close().catch(() => undefined)));
});

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (file: string): string => readFileSync(join(root, file), 'utf8');

/** What a platform proxy delivers when the client sent `X-Forwarded-For: <spoofed>`: the proxy appends the peer it saw. */
const appended = (spoofed: string) => `${spoofed}, 203.0.113.7`;

describe('SEC-IP regressions', () => {
  it('Regression [H]: TRUST_PROXY=1 is a hop count, not "trust every proxy"', () => {
    const cfg = loadConfig({ TRUST_PROXY: '1' }, { dotenv: false });
    expect(cfg.trustProxy).not.toBe(true);
  });

  it('Regression [H]: rotating the client-written X-Forwarded-For entry does not mint new auth rate-limit buckets (TRUST_PROXY=1)', async () => {
    const app = await boot({ env: { TRUST_PROXY: '1', AUTH_RATE_LIMIT: '5' } });
    const statuses: number[] = [];
    for (let i = 0; i < 12; i++) {
      const r = await app.call('POST', '/api/auth/login', {
        body: { email: `nobody${i}@example.com`, password: 'wrong-password-1' },
        headers: { 'x-forwarded-for': appended(`10.9.${i}.1`) },
      });
      statuses.push(r.status);
    }
    expect(statuses.filter((s) => s === 429).length, `statuses: ${statuses.join(',')}`).toBeGreaterThan(0);
  });

  it('Regression [H]: the same spoofing must not lift the WebSocket per-IP cap (TRUST_PROXY=1, WS_MAX_PER_IP=2)', async () => {
    const app = await boot({ env: { TRUST_PROXY: '1', WS_MAX_PER_IP: '2' } });
    const socks: Array<WebSocket | number> = [];
    for (let i = 0; i < 6; i++) socks.push(await app.ws('/ws?matchId=demo', { 'x-forwarded-for': appended(`10.1.${i}.1`) }));
    const open = socks.filter((s) => typeof s !== 'number').length;
    for (const s of socks) if (typeof s !== 'number') s.close();
    await sleep(100);
    expect(open, 'sockets accepted from one real client address').toBeLessThanOrEqual(2);
  });

  it('Regression [H]: no shipped deployment manifest enables trust-all (TRUST_PROXY=true)', () => {
    const offenders: string[] = [];
    const trustAll = /TRUST_PROXY\s*[=:]\s*["']?true["']?/i;
    for (const [file, text] of [
      ['Dockerfile', read('Dockerfile')],
      ['render.yaml', read('render.yaml')],
      ['fly.toml', read('fly.toml')],
    ] as const) {
      const lines = text.split('\n').filter((l) => !l.trim().startsWith('#'));
      if (lines.some((l) => trustAll.test(l)) || /key:\s*TRUST_PROXY\s*\n\s*value:\s*["']?true/i.test(lines.join('\n'))) offenders.push(file);
    }
    expect(offenders, 'manifests that trust every X-Forwarded-For hop').toEqual([]);
  });
});

describe('SEC-IP solid', () => {
  it('SOLID: with TRUST_PROXY off a spoofed X-Forwarded-For is ignored', async () => {
    const app = await boot({ env: { TRUST_PROXY: 'false', AUTH_RATE_LIMIT: '5' } });
    const statuses: number[] = [];
    for (let i = 0; i < 8; i++) {
      statuses.push((await app.call('POST', '/api/auth/login', { body: { email: `n${i}@example.com`, password: 'wrong-password-1' }, headers: { 'x-forwarded-for': `10.9.${i}.1` } })).status);
    }
    expect(statuses.slice(0, 5)).toEqual([401, 401, 401, 401, 401]);
    expect(statuses.slice(5).every((s) => s === 429)).toBe(true);
  });

  it('SOLID: the per-e-mail failure limiter holds even when the client address rotates', async () => {
    const app = await boot({ env: { TRUST_PROXY: 'true', AUTH_RATE_LIMIT: '1000' } });
    const statuses: number[] = [];
    for (let i = 0; i < 14; i++) {
      statuses.push((await app.call('POST', '/api/auth/login', { body: { email: 'victim@example.com', password: `guess-number-${i}` }, headers: { 'x-forwarded-for': appended(`10.7.${i}.1`) } })).status);
    }
    expect(statuses.slice(0, 10).every((s) => s === 401)).toBe(true);
    expect(statuses.slice(10).every((s) => s === 429)).toBe(true);
  });
});
