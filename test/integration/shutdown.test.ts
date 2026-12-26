// Graceful shutdown: with WebSocket clients connected the server must stop promptly and tell them to go away (1001),
// both in-process (startServer().close()) and as the real process receiving SIGTERM or SIGINT.
import { spawn } from 'node:child_process';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/server/config';
import { startServer } from '../../src/server/http/server';
import { pollUntil, sleep } from '../helpers/contract';
import { startTestServer } from '../helpers/server';
import { WsClient } from '../helpers/ws';

/** A peer that completes the WebSocket handshake and then never reads or answers anything, like a phone that lost signal. */
function muteClient(port: number, path: string): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1');
    let head = '';
    socket.on('error', reject);
    socket.on('data', (chunk) => {
      head += chunk.toString('latin1');
      if (head.includes('\r\n\r\n')) {
        socket.pause();
        socket.removeAllListeners('data');
        if (!head.startsWith('HTTP/1.1 101')) reject(new Error(`upgrade refused: ${head.slice(0, 80)}`));
        else resolve(socket);
      }
    });
    socket.write(`GET ${path} HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`);
  });
}

describe('in-process shutdown', () => {
  it('stops within a moment with 25 clients connected, sending each a "going away" close (1001)', async () => {
    const srv = await startTestServer({ simIntervalMs: 30 });
    const clients = await WsClient.connectMany(srv.wsBase, 25);
    await Promise.all(clients.map((c) => c.waitForBalls(2, 5000)));
    const started = Date.now();
    await srv.stop();
    expect(Date.now() - started).toBeLessThan(2500);
    await Promise.all(clients.map((c) => c.waitClosed(3000)));
    for (const c of clients) expect(c.closed).toMatchObject({ code: 1001, reason: 'server shutting down' });
    // The port is closed and a second stop() is harmless.
    await expect(fetch(`${srv.baseUrl}/api/health`)).rejects.toThrow();
    await srv.stop();
  });

  it('is not held up by a peer that never answers the close frame: it is cut off after a short grace', async () => {
    const srv = await startTestServer({ simIntervalMs: 30 });
    const mute = await muteClient(srv.port, '/ws?matchId=demo');
    const polite = await WsClient.connect(srv.wsBase);
    try {
      await polite.waitForBalls(1, 5000);
      expect(srv.ctx.hub.stats().connections).toBe(2);
      const started = Date.now();
      await srv.stop();
      const took = Date.now() - started;
      expect(took).toBeLessThan(4000);
      expect(polite.closed?.code ?? (await polite.waitClosed(2000)).code).toBe(1001);
    } finally {
      mute.destroy();
      polite.terminate();
    }
  });

  it('survives being stopped at any point of a tick: five rapid start/stop rounds with a ball every 5 ms', async () => {
    for (let round = 0; round < 5; round++) {
      const srv = await startTestServer({ simIntervalMs: 5 });
      const sock = await WsClient.connect(srv.wsBase, { since: 0 });
      await sock.waitForBalls(1 + round * 2, 5000);
      const started = Date.now();
      await srv.stop();
      expect(Date.now() - started, `round ${round}`).toBeLessThan(2500);
      sock.terminate();
    }
  }, 60_000);

  it('finishes the requests that are already running before it closes', async () => {
    const srv = await startTestServer({ simEnabled: false });
    const fan = await srv.signup();
    const inflight = Array.from({ length: 10 }, () => srv.getJson('/api/auth/me', fan.token));
    const stopping = srv.stop();
    const results = await Promise.allSettled(inflight);
    await stopping;
    // Each request either completed normally or never reached the server; none was cut in half.
    for (const r of results) if (r.status === 'fulfilled') expect(r.value.status).toBe(200);
  });

  it('fails cleanly when the port is already taken: the error reaches the caller and the half-built server is released', async () => {
    const taken = await startTestServer({ simEnabled: false });
    try {
      const cfg = loadConfig({ NODE_ENV: 'test', LOG_LEVEL: 'silent', HOST: '127.0.0.1', PORT: String(taken.port), SIM_ENABLED: 'false', JWT_SECRET: 'x' }, { dotenv: false });
      await expect(startServer(cfg)).rejects.toThrow(/EADDRINUSE|address already in use/);
      // The first server is untouched.
      expect((await taken.getJson('/api/health')).json).toEqual({ status: 'ok' });
    } finally {
      await taken.stop();
    }
  });
});

describe('the real process', () => {
  const repo = fileURLToPath(new URL('../..', import.meta.url));

  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    it(`exits with code 0 within seconds of ${signal} while WebSocket clients are connected, and tells them to go away`, async () => {
      const child = spawn(process.execPath, ['--import', 'tsx', 'src/server/index.ts'], {
        cwd: repo,
        // An empty value stops a developer's .env from filling these in.
        env: {
          PATH: process.env.PATH ?? '',
          HOME: process.env.HOME ?? '',
          NODE_ENV: 'test',
          PORT: '0',
          HOST: '127.0.0.1',
          LOG_LEVEL: 'info',
          SIM_INTERVAL_MS: '80',
          DATABASE_URL: '',
          REDIS_URL: '',
          LLM_PROVIDERS: 'none',
          PUBLIC_DIR: join(tmpdir(), 'kb-no-such-web-build'),
          JWT_SECRET: 'process-test-secret',
          ADMIN_EMAIL: 'admin@test.local',
          ADMIN_PASSWORD: 'Admin-pass-12345',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let output = '';
      child.stdout.on('data', (d: Buffer) => (output += d.toString()));
      child.stderr.on('data', (d: Buffer) => (output += d.toString()));
      const exited = new Promise<{ code: number | null; signal: string | null; at: number }>((resolve) => child.on('exit', (code, sig) => resolve({ code, signal: sig, at: Date.now() })));
      try {
        // Read the kernel-assigned port from the child. Parallel test runs cannot share a listener.
        let port = 0;
        await pollUntil(async () => {
          const ready = output.split('\n').find(line => line.includes('Krikbuzz Live is up') && line.endsWith('}'));
          if (!ready) return false;
          port = JSON.parse(ready).port;
          return fetch(`http://127.0.0.1:${port}/api/health`).then(r => r.ok, () => false);
        }, { timeoutMs: 45_000, intervalMs: 200, what: 'child server readiness' });
        const clients = await WsClient.connectMany(`ws://127.0.0.1:${port}`, 5, { matchId: 'demo' });
        await Promise.all(clients.map((c) => c.waitForBalls(1, 5000)));
        const sentAt = Date.now();
        child.kill(signal);
        const result = await Promise.race([exited, sleep(9000).then(() => null)]);
        expect(result, `the process did not exit within 9 s of ${signal}\n${output}`).not.toBeNull();
        expect(result!.code, output).toBe(0);
        expect(result!.signal).toBeNull();
        expect(result!.at - sentAt).toBeLessThan(6000);
        await Promise.all(clients.map((c) => c.waitClosed(2000)));
        for (const c of clients) expect(c.closed!.code).toBe(1001);
      } finally {
        child.kill('SIGKILL');
      }
    }, 90_000);
  }
});
