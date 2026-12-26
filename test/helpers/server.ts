// Boots the real app in-process (config -> context -> Fastify -> WebSocket upgrade -> background work) on an ephemeral port.
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import pg from 'pg';
import { loadConfig, type Config } from '../../src/server/config';
import type { AppContext } from '../../src/server/context';
import { startServer } from '../../src/server/http/server';
import type { Ball } from '../../src/shared/types';
import { createApiClient, type ApiClient } from './contract';

/** A schema of its own inside a real PostgreSQL, so parallel suites never see each other's rows. */
export interface IsolatedDatabase {
  url: string;
  schema: string;
  drop(): Promise<void>;
}

export async function createIsolatedDatabase(baseUrl: string): Promise<IsolatedDatabase> {
  const schema = `kbi_${randomBytes(6).toString('hex')}`;
  const run = async (sql: string): Promise<void> => {
    const client = new pg.Client({ connectionString: baseUrl });
    await client.connect();
    try {
      await client.query(sql);
    } finally {
      await client.end();
    }
  };
  await run(`create schema ${schema}`);
  const scoped = new URL(baseUrl);
  scoped.searchParams.set('options', `-c search_path=${schema}`);
  return { url: scoped.toString(), schema, drop: () => run(`drop schema if exists ${schema} cascade`) };
}

/** A built web client in miniature: an index, a hashed asset, a service worker, a manifest and a larger text file. */
export function makePublicDir(): { dir: string; remove(): void } {
  const dir = mkdtempSync(join(tmpdir(), 'kb-public-'));
  mkdirSync(join(dir, 'assets'));
  writeFileSync(join(dir, 'index.html'), '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Krikbuzz Live</title></head><body><div id="root"></div><script type="module" src="/assets/index-abc123.js"></script></body></html>');
  writeFileSync(join(dir, 'assets', 'index-abc123.js'), `console.log("krikbuzz");\n${'// padding so the file is worth compressing\n'.repeat(80)}`);
  writeFileSync(join(dir, 'sw.js'), 'self.addEventListener("fetch", () => {});');
  writeFileSync(join(dir, 'manifest.webmanifest'), JSON.stringify({ name: 'Krikbuzz Live', start_url: '/' }));
  writeFileSync(join(dir, 'robots.txt'), 'User-agent: *\nAllow: /\n');
  return { dir, remove: () => rmSync(dir, { recursive: true, force: true }) };
}

export interface FakeProviderOptions {
  /** Base URL ending in /v1 (FakeLlm.url). */
  url: string;
  apiKey?: string;
  model?: string;
  rpm?: number;
  concurrency?: number;
  jsonMode?: 'json_schema' | 'json_object' | 'none';
}

export interface TestServerOptions {
  /** Time between two simulator balls (SIM_INTERVAL_MS). Default 60. */
  simIntervalMs?: number;
  /** Overs per innings of the demo match (SIM_OVERS). */
  overs?: number;
  /** false: no demo match and no simulator (manual matches only). */
  simEnabled?: boolean;
  instanceId?: string;
  /** Shared Redis for the bus and the rate limiter. */
  redisUrl?: string;
  /** A real PostgreSQL. Default: TEST_DATABASE_URL in a schema of its own, otherwise embedded PGlite in memory. */
  databaseUrl?: string;
  /** Points the OpenAI-compatible provider at a fake LLM. */
  aiProviders?: FakeProviderOptions | null;
  /** Directory the web client is served from (default: a small fixture directory). */
  publicDir?: string;
  /** Balls delivered to the demo match before its simulator starts. */
  prefillBalls?: number;
  /** Raise the sign-up/login limit per IP so suites can create many users (default true). */
  relaxLimits?: boolean;
  jwtSecret?: string;
  /** Any other environment variable; undefined removes one that was set by default. */
  env?: Record<string, string | undefined>;
}

export interface TestServer extends ApiClient {
  port: number;
  cfg: Config;
  ctx: AppContext;
  app: FastifyInstance;
  adminEmail: string;
  adminPassword: string;
  jwtSecret: string;
  publicDir: string;
  /** A fresh admin token (the admin account is created on boot). */
  adminToken(): Promise<string>;
  /** Closes sockets, background work and the database, then removes anything created for the server. */
  stop(): Promise<void>;
}

export async function startTestServer(opts: TestServerOptions = {}): Promise<TestServer> {
  const cleanups: Array<() => Promise<void> | void> = [];
  const adminEmail = 'admin@test.local';
  const adminPassword = 'Admin-pass-12345';
  const jwtSecret = opts.jwtSecret ?? `test-secret-${randomBytes(16).toString('hex')}`;

  let publicDir = opts.publicDir;
  if (!publicDir) {
    const fixture = makePublicDir();
    publicDir = fixture.dir;
    cleanups.push(fixture.remove);
  }

  let databaseUrl = opts.databaseUrl;
  if (!databaseUrl && process.env.TEST_DATABASE_URL) {
    const iso = await createIsolatedDatabase(process.env.TEST_DATABASE_URL);
    databaseUrl = iso.url;
    cleanups.push(iso.drop);
  }

  // Built from scratch: a developer's GEMINI_API_KEY, DATABASE_URL or REDIS_URL must never leak into a test.
  const env: Record<string, string | undefined> = {
    NODE_ENV: 'test',
    LOG_LEVEL: process.env.TEST_LOG_LEVEL ?? 'silent',
    HOST: '127.0.0.1',
    PORT: '0',
    INSTANCE_ID: opts.instanceId ?? `test-${randomBytes(3).toString('hex')}`,
    SIM_ENABLED: opts.simEnabled === false ? 'false' : 'true',
    SIM_INTERVAL_MS: String(opts.simIntervalMs ?? 60),
    JWT_SECRET: jwtSecret,
    ADMIN_EMAIL: adminEmail,
    ADMIN_PASSWORD: adminPassword,
    PUBLIC_DIR: publicDir,
  };
  if (opts.overs !== undefined) env.SIM_OVERS = String(opts.overs);
  if (databaseUrl) {
    env.DATABASE_URL = databaseUrl;
    // Many servers start side by side against one PostgreSQL (max_connections is 100 by default).
    env.DB_POOL_MAX = '5';
  }
  if (opts.redisUrl) env.REDIS_URL = opts.redisUrl;
  if (opts.relaxLimits !== false) env.AUTH_RATE_LIMIT = '100000';
  const ai = opts.aiProviders;
  if (ai) {
    env.OPENAI_COMPAT_BASE_URL = ai.url;
    env.OPENAI_COMPAT_API_KEY = ai.apiKey ?? 'test-key';
    env.OPENAI_COMPAT_MODEL = ai.model ?? 'fake-model';
    env.OPENAI_COMPAT_RPM = String(ai.rpm ?? 600);
    env.OPENAI_COMPAT_CONCURRENCY = String(ai.concurrency ?? 4);
    env.OPENAI_COMPAT_JSON_MODE = ai.jsonMode ?? 'json_schema';
  }
  for (const [k, v] of Object.entries(opts.env ?? {})) {
    if (v === undefined) delete env[k];
    else env[k] = v;
  }
  const cfg = loadConfig(env as NodeJS.ProcessEnv, { dotenv: false });

  const running = await startServer(cfg);
  const { ctx, app, port } = running;
  if (opts.prefillBalls && cfg.sim.enabled) {
    // Not claiming a slot, so the simulator's own cadence is untouched.
    for (let i = 0; i < opts.prefillBalls; i++) await ctx.matches.deliver(cfg.sim.matchId);
  }

  const client = createApiClient(`http://127.0.0.1:${port}`);
  let token: Promise<string> | undefined;
  let stopping: Promise<void> | undefined;

  return {
    ...client,
    port,
    cfg,
    ctx,
    app,
    adminEmail,
    adminPassword,
    jwtSecret,
    publicDir,
    adminToken() {
      token ??= client.login(adminEmail, adminPassword).then((res) => {
        if (res.status !== 200 || res.json?.user?.role !== 'admin') throw new Error(`admin login failed: HTTP ${res.status} ${res.text.slice(0, 160)}`);
        return res.json.token;
      });
      return token;
    },
    stop() {
      stopping ??= (async () => {
        await running.close();
        for (const cleanup of cleanups.reverse()) await cleanup();
      })();
      return stopping;
    },
  };
}

/** A manual match with no ball yet (the admin endpoint can only create a match together with its first ball). */
export async function createManualMatch(srv: Pick<TestServer, 'ctx'>, overs = 2, id = `m-${randomBytes(4).toString('hex')}`): Promise<string> {
  await srv.ctx.matches.ensureMatch(id, { mode: 'manual', overs });
  return id;
}

export interface SimulateBody {
  balls?: number;
  event?: string;
  restart?: boolean;
  overs?: number;
}

/** Delivers balls through the admin endpoint, as an admin would. Returns the delivered balls. */
export async function simulateBalls(srv: TestServer, matchId: string, body: SimulateBody = {}): Promise<Ball[]> {
  const res = await srv.postJson(`/api/matches/${matchId}/simulate`, body, await srv.adminToken());
  if (res.status !== 200) throw new Error(`simulate failed: HTTP ${res.status} ${res.text.slice(0, 200)}`);
  return res.json.balls as Ball[];
}
