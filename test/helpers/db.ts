import { randomBytes, randomUUID } from 'node:crypto';
import pino from 'pino';
import { loadConfig, type Config } from '../../src/server/config';
import { createDb, type Db } from '../../src/server/db';
import { migrate } from '../../src/server/db/migrations';
import type { Logger } from '../../src/server/logger';
import { LocalBus, type BusEnvelope } from '../../src/server/realtime/bus';
import { MatchService } from '../../src/server/services/matches';
import { UserRepo, type User } from '../../src/server/services/users';

export const silentLog: Logger = pino({ level: 'silent' });

type DeepPartial<T> = { [K in keyof T]?: T[K] extends readonly unknown[] ? T[K] : T[K] extends object ? Partial<T[K]> : T[K] };

/** A Config as loadConfig() builds it in NODE_ENV=test, with per-test overrides (sections are merged one level deep). */
export function testConfig(over: DeepPartial<Config> = {}): Config {
  const base = loadConfig({ NODE_ENV: 'test' }, { dotenv: false });
  return {
    ...base,
    ...over,
    sim: { ...base.sim, ...over.sim },
    ws: { ...base.ws, ...over.ws },
    limits: { ...base.limits, ...over.limits },
    ai: { ...base.ai, ...over.ai },
    vapid: { ...base.vapid, ...over.vapid },
  } as Config;
}

/**
 * A migrated, empty database. In memory (PGlite) by default; when TEST_DATABASE_URL is set the same tests run against a
 * real PostgreSQL inside a throwaway schema (dropped again by close()), with a real connection pool for true concurrency.
 */
export async function createTestDb(opts: { poolMax?: number; migrate?: boolean } = {}): Promise<Db> {
  const url = process.env.TEST_DATABASE_URL;
  const migrated = opts.migrate !== false;
  if (!url) {
    const db = await createDb({ databaseUrl: undefined, databaseSsl: false, dbPoolMax: 1, pgliteDir: undefined });
    if (migrated) await migrate(db);
    return db;
  }
  const schema = `kbt_${randomBytes(6).toString('hex')}`;
  const admin = await createDb({ databaseUrl: url, databaseSsl: false, dbPoolMax: 1, pgliteDir: undefined });
  await admin.exec(`create schema ${schema}`);
  const scoped = new URL(url);
  scoped.searchParams.set('options', `-c search_path=${schema}`);
  const db = await createDb({ databaseUrl: scoped.toString(), databaseSsl: false, dbPoolMax: opts.poolMax ?? 8, pgliteDir: undefined });
  if (migrated) await migrate(db);
  const close = db.close.bind(db);
  db.close = async () => {
    await close();
    await admin.exec(`drop schema ${schema} cascade`);
    await admin.close();
  };
  return db;
}

export interface SeededMatch {
  matchId: string;
  matches: MatchService;
  bus: LocalBus;
  cfg: Config;
  log: Logger;
  /** Every event the bus delivered, in order. */
  events: Array<{ matchId: string; env: BusEnvelope }>;
}

let counter = 0;
export const uniqueMatchId = (prefix = 'm'): string => `${prefix}${Date.now().toString(36)}${(counter++).toString(36)}`;

/** Creates a match (and its first game) through MatchService.ensureMatch. The id 'demo' is the always-live auto match. */
export async function seedMatch(
  db: Db,
  matchId = 'demo',
  opts: { mode?: 'auto' | 'manual'; overs?: number; cfg?: DeepPartial<Config>; viewersOf?: (matchId: string) => number } = {},
): Promise<SeededMatch> {
  const cfg = testConfig(opts.cfg);
  const bus = new LocalBus();
  const events: SeededMatch['events'] = [];
  bus.onMessage((id, env) => events.push({ matchId: id, env }));
  const matches = new MatchService(cfg, db, bus, silentLog, opts.viewersOf);
  await matches.ensureMatch(matchId, { mode: opts.mode ?? (matchId === cfg.sim.matchId ? 'auto' : 'manual'), overs: opts.overs });
  return { matchId, matches, bus, cfg, log: silentLog, events };
}

/** Inserts a fan with a unique e-mail (the password hash is a placeholder: use passwords.hashPassword when a login is needed). */
export async function makeUser(db: Db, name = 'Fan', role: 'fan' | 'admin' = 'fan'): Promise<User> {
  const users = new UserRepo(db, 0);
  const u = await users.create({ email: `${randomUUID()}@test.local`, name, passwordHash: 'x', role });
  if (!u) throw new Error('user not created');
  return u;
}

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
