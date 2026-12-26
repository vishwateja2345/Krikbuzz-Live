/*
 * SEC review - availability: libuv thread-pool exhaustion by password hashing, WebSocket abuse limits, graceful shutdown.
 */
import { spawn } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import type { WebSocket } from 'ws';
import { WebSocket as WsClient } from 'ws';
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
const median = (xs: number[]): number => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]!;

describe('SEC-DOS', () => {
  it('Regression [M]: a flood of signups must not stall unrelated (gzip-compressed) API calls', async () => {
    // The per-IP limit is lifted on purpose: a botnet, or the X-Forwarded-For spoof, gets past it. What remains is the scrypt
    // cost: every hash occupies one of the 4 libuv threads that zlib and DNS also need.
    const app = await boot({ env: { AUTH_RATE_LIMIT: '1000000' }, demoMatch: false });
    await app.ctx.matches.ensureMatch('demo', { mode: 'manual', overs: 20 });
    for (let i = 0; i < 60; i++) await app.ctx.matches.deliver('demo');
    const read = async (): Promise<number> => {
      const t = performance.now();
      const r = await app.call('GET', '/api/matches/demo/snapshot', { headers: { 'accept-encoding': 'gzip' } });
      expect(r.headers.get('content-encoding')).toBe('gzip');
      return performance.now() - t;
    };
    const baseline: number[] = [];
    for (let i = 0; i < 8; i++) baseline.push(await read());

    let flooding = true;
    let n = 0;
    const workers = Array.from({ length: 40 }, async () => {
      while (flooding) {
        await app.call('POST', '/api/auth/signup', { body: { email: `flood${n++}@example.com`, password: 'correct horse battery', name: 'f' } }).catch(() => undefined);
      }
    });
    await sleep(600);
    const during: number[] = [];
    for (let i = 0; i < 6; i++) during.push(await read());
    flooding = false;
    await Promise.all(workers);

    const budget = Math.max(400, median(baseline) * 8);
    console.info(`[SEC-DOS] signups completed: ${n}; compressed read median idle ${Math.round(median(baseline))} ms, during flood ${Math.round(median(during))} ms`);
    expect(median(during), `median ${Math.round(median(during))} ms during the flood vs ${Math.round(median(baseline))} ms idle`).toBeLessThan(budget);
  }, 60_000);

  it('SOLID (fixed in http/server.ts): SIGTERM with a WebSocket client connected shuts down within 3 s and exits 0', async () => {
    const port = 5461;
    const child = spawn(process.execPath, ['--import', 'tsx', 'src/server/index.ts'], {
      cwd: root,
      env: { ...process.env, NODE_ENV: 'test', HOST: '127.0.0.1', PORT: String(port), LOG_LEVEL: 'silent', SIM_ENABLED: 'true', PUBLIC_DIR: join(root, 'does-not-exist') },
      stdio: 'ignore',
    });
    const state: { exit?: { code: number | null; at: number } } = {};
    const exited = (): { code: number | null; at: number } | undefined => state.exit;
    child.once('exit', (code) => {
      state.exit = { code, at: Date.now() };
    });
    let client: WebSocket | undefined;
    try {
      const deadline = Date.now() + 45_000;
      for (;;) {
        if (state.exit) throw new Error(`server exited early with ${state.exit.code}`);
        if (Date.now() > deadline) throw new Error('server did not start');
        const ok = await fetch(`http://127.0.0.1:${port}/api/matches/demo`).then((r) => r.ok, () => false);
        if (ok) break;
        await sleep(250);
      }
      client = await new Promise<WebSocket>((resolve, reject) => {
        const s = new WsClient(`ws://127.0.0.1:${port}/ws?matchId=demo`);
        s.once('open', () => resolve(s));
        s.once('error', reject);
      });
      client.on('error', () => undefined);
      const sent = Date.now();
      child.kill('SIGTERM');
      while (!exited() && Date.now() - sent < 15_000) await sleep(100);
      expect(exited(), 'process still running 15 s after SIGTERM').toBeDefined();
      const took = (exited()?.at ?? Date.now()) - sent;
      expect({ code: exited()?.code, ms: took }).toMatchObject({ code: 0 });
      expect(took).toBeLessThan(3000);
    } finally {
      client?.terminate();
      if (!state.exit) child.kill('SIGKILL');
    }
  }, 90_000);
});

describe('SEC-WS solid', () => {
  it('SOLID: oversized frames close with 1009, message floods with 1008, garbage frames are ignored', async () => {
    const app = await boot();
    const closeCode = (s: WebSocket) => new Promise<number>((resolve) => s.once('close', (c) => resolve(c)));

    const big = (await app.ws('/ws?matchId=demo')) as WebSocket;
    const bigClosed = closeCode(big);
    big.send('x'.repeat(5000));
    expect(await bigClosed).toBe(1009);

    const flood = (await app.ws('/ws?matchId=demo')) as WebSocket;
    const floodClosed = closeCode(flood);
    for (let i = 0; i < 200; i++) flood.send('ping');
    expect(await floodClosed).toBe(1008);

    const quiet = (await app.ws('/ws?matchId=demo')) as WebSocket;
    quiet.send('{"type":"subscribe","matchId":"other"}');
    quiet.send(Buffer.from([0, 1, 2, 3]));
    await sleep(200);
    expect(quiet.readyState).toBe(1);
    quiet.close();
  });

  it('SOLID: upgrade validation: bad since / matchId / path are refused before any state is allocated', async () => {
    const app = await boot();
    expect(await app.ws('/ws?matchId=demo&since=abc')).toBe(400);
    expect(await app.ws('/ws?matchId=demo&since=99999999999')).toBe(400);
    expect(await app.ws('/ws?matchId=NOPE!')).toBe(404);
    expect(await app.ws('/ws?matchId=does-not-exist')).toBe(404);
    expect(await app.ws('/not-ws')).toBe(404);
    const ok = await app.ws('/ws?matchId=demo&token=garbage.token.value');
    expect(typeof ok).not.toBe('number'); // an invalid token is just an anonymous viewer
    if (typeof ok !== 'number') ok.close();
  });

  it('SOLID: prediction_result frames reach only the fan they belong to (identified by the bearer subprotocol)', async () => {
    const app = await boot();
    const a = await app.signup();
    const b = await app.signup();
    expect((await app.call('POST', '/api/matches/demo/predictions', { token: a.token, body: { innings: 1, over: 0, bucket: '0-5' } })).status).toBe(201);
    // Each fan connects every supported way; whichever identification channel the server honours must deliver to that fan only.
    const open = async (token: string | null, how: 'url' | 'protocol'): Promise<WebSocket> => {
      const s = token && how === 'url' ? await app.ws(`/ws?matchId=demo&token=${encodeURIComponent(token)}`) : await app.ws('/ws?matchId=demo', {}, token ? ['krikbuzz.v1', `bearer.${token}`] : ['krikbuzz.v1']);
      if (typeof s === 'number') throw new Error(`upgrade refused: ${s}`);
      return s;
    };
    const sockets = { aUrl: await open(a.token, 'url'), aProto: await open(a.token, 'protocol'), bUrl: await open(b.token, 'url'), bProto: await open(b.token, 'protocol'), anon: await open(null, 'protocol') };
    const seen: Record<string, string[]> = { aUrl: [], aProto: [], bUrl: [], bProto: [], anon: [] };
    for (const [name, s] of Object.entries(sockets)) s.on('message', (d) => seen[name]!.push(JSON.parse(d.toString()).type as string));
    await sleep(150);
    for (let i = 0; i < 6; i++) await app.ctx.matches.deliver('demo', { force: 'dot' });
    for (let i = 0; i < 40 && !seen.aUrl!.includes('prediction_result') && !seen.aProto!.includes('prediction_result'); i++) await sleep(50);
    await sleep(200);
    expect(seen.aUrl!.includes('prediction_result') || seen.aProto!.includes('prediction_result'), 'the predicting fan gets their own result').toBe(true);
    for (const other of ['bUrl', 'bProto', 'anon']) expect(seen[other], other).not.toContain('prediction_result');
    expect(seen.bUrl).toContain('over'); // public frames still reach everybody
    for (const s of Object.values(sockets)) s.close();
  });
});
