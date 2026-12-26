import { createServer, type Server } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../../src/server/config';
import { createLogger } from '../../src/server/logger';
import { RedisBus } from '../../src/server/realtime/bus';
import type { MatchService } from '../../src/server/services/matches';
import { SimRunner } from '../../src/server/sim/runner';

const log = createLogger('silent', 'test');
const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c();
});

/** Just enough Redis for a subscriber and a publisher to become ready. */
function fakeRedis(port: number): Promise<Server> {
  return new Promise((resolve, reject) => {
    const server = createServer((sock) => {
      sock.on('error', () => {});
      sock.on('data', (buf) => {
        for (const cmd of buf.toString().toLowerCase().match(/\r\n(info|psubscribe|quit|client)\r\n/g) ?? []) {
          if (cmd.includes('info')) sock.write('$17\r\nredis_version:7.0\r\n');
          else if (cmd.includes('psubscribe')) sock.write('*3\r\n$10\r\npsubscribe\r\n$7\r\nkb:ev:*\r\n:1\r\n');
          else if (cmd.includes('quit')) sock.end('+OK\r\n');
          else sock.write('+OK\r\n');
        }
      });
    });
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve(server));
  });
}

describe('RedisBus when Redis is down at start-up', () => {
  it('starts anyway, serves its own fans, and subscribes when Redis appears', async () => {
    const probe = await fakeRedis(0);
    const { port } = probe.address() as { port: number };
    await new Promise((r) => probe.close(r));

    const bus = new RedisBus(`redis://127.0.0.1:${port}`, log);
    cleanups.push(() => bus.close());
    const seen = vi.fn();
    bus.onMessage(seen);
    await bus.start();
    expect(bus.healthy()).toBe(false);
    const env = { k: 'presence', f: { type: 'presence' } } as never;
    await bus.publish('demo', env);
    expect(seen).toHaveBeenCalledWith('demo', env);

    const server = await fakeRedis(port);
    cleanups.push(() => new Promise((r) => server.close(r)));
    await vi.waitFor(() => expect(bus.healthy()).toBe(true), { timeout: 6000, interval: 50 });
  }, 15_000);
});

describe('SimRunner shutdown', () => {
  it('whenIdle waits for the ball being written, and none follows', async () => {
    let finish!: () => void;
    const deliver = vi.fn(() => new Promise<null>((r) => (finish = () => r(null))));
    const runner = new SimRunner({ sim: { intervalMs: 5 } } as Config, { deliver } as unknown as MatchService, log);
    runner.start('demo');
    await vi.waitFor(() => expect(deliver).toHaveBeenCalledTimes(1));
    runner.stop();
    let idle = false;
    const done = runner.whenIdle().then(() => (idle = true));
    await new Promise((r) => setTimeout(r, 20));
    expect(idle).toBe(false);
    finish();
    await done;
    await new Promise((r) => setTimeout(r, 30));
    expect(deliver).toHaveBeenCalledTimes(1);
  });
});
