import { mkdirSync } from 'node:fs';
import pg from 'pg';
import { PGlite } from '@electric-sql/pglite';
import type { Config } from '../config';
import { lockDataDir } from './dirLock';

export interface QueryResult<T> {
  rows: T[];
  rowCount: number;
}

export interface Queryable {
  query<T = any>(text: string, params?: unknown[]): Promise<QueryResult<T>>;
  /** Runs a script with several statements and no parameters (migrations). */
  exec(sql: string): Promise<void>;
}

export interface Db extends Queryable {
  kind: 'pg' | 'pglite';
  /** Runs `fn` inside a transaction (BEGIN ... COMMIT, ROLLBACK on error). */
  tx<T>(fn: (q: Queryable) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

// int8 / numeric are returned as strings by node-postgres: parse them as numbers (ids and counters stay far below 2^53).
pg.types.setTypeParser(20, (v) => parseInt(v, 10));
pg.types.setTypeParser(1700, (v) => parseFloat(v));

function createPg(cfg: Pick<Config, 'databaseUrl' | 'databaseSsl' | 'dbPoolMax'>): Db {
  const pool = new pg.Pool({
    connectionString: cfg.databaseUrl,
    max: cfg.dbPoolMax,
    ssl: cfg.databaseSsl ? { rejectUnauthorized: false } : undefined,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
  });
  pool.on('error', (err) => {
    // Idle clients can be dropped by the server; the pool replaces them on the next checkout.
    console.error('[db] idle client error', err.message);
  });
  return {
    kind: 'pg',
    async query<T>(text: string, params?: unknown[]) {
      const res = await pool.query(text, params as unknown[]);
      return { rows: res.rows as T[], rowCount: res.rowCount ?? 0 };
    },
    async exec(sql: string) {
      await pool.query(sql);
    },
    async tx<T>(fn: (q: Queryable) => Promise<T>) {
      const client = await pool.connect();
      let broken = false;
      // A connection dropped mid-transaction emits 'error' on the checked-out client (uncaught = crash): destroy it instead.
      const onError = () => {
        broken = true;
      };
      client.on('error', onError);
      try {
        await client.query('BEGIN');
        const result = await fn({
          async query<R>(text: string, params?: unknown[]) {
            const res = await client.query(text, params as unknown[]);
            return { rows: res.rows as R[], rowCount: res.rowCount ?? 0 };
          },
          async exec(sql: string) {
            await client.query(sql);
          },
        });
        await client.query('COMMIT');
        return result;
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {
          broken = true;
        });
        throw err;
      } finally {
        client.removeListener('error', onError);
        client.release(broken ? true : undefined);
      }
    },
    async close() {
      await pool.end();
    },
  };
}

async function createPglite(dir: string | undefined): Promise<Db> {
  if (dir) mkdirSync(dir, { recursive: true });
  const unlock = dir ? lockDataDir(dir) : () => undefined;
  let db: PGlite;
  try {
    db = new PGlite(dir);
    await db.waitReady;
  } catch (err) {
    unlock();
    throw err;
  }
  return {
    kind: 'pglite',
    async query<T>(text: string, params?: unknown[]) {
      const res = await db.query<T>(text, params as unknown[]);
      return { rows: res.rows, rowCount: res.affectedRows ?? res.rows.length };
    },
    async exec(sql: string) {
      await db.exec(sql);
    },
    async tx<T>(fn: (q: Queryable) => Promise<T>) {
      return db.transaction(async (tx) =>
        fn({
          async query<R>(text: string, params?: unknown[]) {
            const res = await tx.query<R>(text, params as unknown[]);
            return { rows: res.rows, rowCount: res.affectedRows ?? res.rows.length };
          },
          async exec(sql: string) {
            await tx.exec(sql);
          },
        }),
      );
    },
    async close() {
      try {
        await db.close();
      } finally {
        unlock();
      }
    },
  };
}

/** PostgreSQL via DATABASE_URL, otherwise an embedded Postgres (PGlite) so the app also runs with zero setup. */
export async function createDb(cfg: Pick<Config, 'databaseUrl' | 'databaseSsl' | 'dbPoolMax' | 'pgliteDir'>): Promise<Db> {
  if (cfg.databaseUrl) return createPg(cfg);
  return createPglite(cfg.pgliteDir);
}
