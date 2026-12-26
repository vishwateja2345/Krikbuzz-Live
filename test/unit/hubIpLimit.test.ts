import { EventEmitter } from 'node:events';
import type { WebSocket } from 'ws';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { Db } from '../../src/server/db';
import { Hub } from '../../src/server/realtime/hub';
import { createTestDb, seedMatch, silentLog, testConfig, uniqueMatchId } from '../helpers/db';

class Sock extends EventEmitter {
  readyState = 1;
  bufferedAmount = 0;
  code: number | undefined;
  send(): void {}
  ping(): void {}
  close(code: number): void {
    this.code = code;
    this.readyState = 3;
    this.emit('close', code);
  }
}

let db: Db;
beforeAll(async () => {
  db = await createTestDb();
});
afterAll(async () => {
  await db?.close();
});

it('holds the per-address cap when a burst arrives while the match is still loading', async () => {
  const matchId = uniqueMatchId('iplimit');
  await seedMatch(db, matchId);
  const cfg = testConfig({});
  const hub = new Hub({ ...cfg, ws: { ...cfg.ws, maxPerIp: 3 } }, db, silentLog);
  const attach = (ws: Sock, ip: string) => hub.attach(ws as unknown as WebSocket, { matchId, since: undefined, userId: null, ip });
  const burst = Array.from({ length: 20 }, () => new Sock());
  const other = new Sock();
  await Promise.all([...burst.map((ws) => attach(ws, '203.0.113.5')), attach(other, '203.0.113.6')]);

  expect(burst.filter((s) => s.readyState === 1)).toHaveLength(3);
  expect(burst.filter((s) => s.code === 1013)).toHaveLength(17);
  expect(hub.connectionsFrom('203.0.113.5')).toBe(3);
  expect(other.readyState).toBe(1);

  // A freed slot can be used again.
  burst.find((s) => s.readyState === 1)!.close(1000);
  const next = new Sock();
  await attach(next, '203.0.113.5');
  expect(next.readyState).toBe(1);
  await hub.stop();
});
