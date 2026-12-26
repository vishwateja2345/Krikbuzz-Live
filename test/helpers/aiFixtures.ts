// Test fixtures for the AI engines: in-memory Postgres, simulated games stored like MatchService.deliver does, routers
// pointed at the fake LLM server, and a recording publish().
import type { Ball, ServerEvent } from '../../src/shared/types';
import { LlmRouter } from '../../src/server/ai/llm';
import type { Publish } from '../../src/server/ai/contracts';
import { templateCommentary } from '../../src/server/ai/templates';
import { loadConfig, type AiProviderConfig, type Config } from '../../src/server/config';
import { createDb, type Db } from '../../src/server/db';
import { migrate } from '../../src/server/db/migrations';
import { createLogger, type Logger } from '../../src/server/logger';
import { insertBall } from '../../src/server/services/balls';
import type { DeliveredBall } from '../../src/server/services/matches';
import { newGame, nextDelivery, type ForcedEvent } from '../../src/server/sim/engine';

export const silentLog = (): Logger => createLogger('silent');

export interface ConfigOverrides {
  batch?: number;
  commentary?: boolean;
  providers?: AiProviderConfig[];
  retainGames?: number;
  oversPerInnings?: number;
  simIntervalMs?: number;
}

/** A full Config for tests: no providers unless given, no .env, embedded Postgres in memory. */
export function testConfig(o: ConfigOverrides = {}): Config {
  const base = loadConfig({ NODE_ENV: 'test' }, { dotenv: false });
  return {
    ...base,
    retainGames: o.retainGames ?? base.retainGames,
    sim: { ...base.sim, oversPerInnings: o.oversPerInnings ?? base.sim.oversPerInnings, intervalMs: o.simIntervalMs ?? base.sim.intervalMs },
    ai: { ...base.ai, providers: o.providers ?? [], commentary: o.commentary ?? true, commentaryBatch: o.batch ?? base.ai.commentaryBatch },
  };
}

/** Provider config for the fake server (see startFakeLlm). The generous rpm keeps the token bucket out of the way. */
export function fakeProvider(url: string, over: Partial<AiProviderConfig> = {}): AiProviderConfig {
  return {
    id: 'fake',
    baseUrl: url,
    apiKey: 'test-key',
    models: ['fake-model'],
    rpm: 600,
    maxConcurrent: 4,
    jsonMode: 'json_schema',
    extraBody: {},
    headers: {},
    allowUserText: true,
    ...over,
  };
}

export function makeRouter(url: string | AiProviderConfig[], over: Partial<AiProviderConfig> = {}, log: Logger = silentLog()): LlmRouter {
  return new LlmRouter(typeof url === 'string' ? [fakeProvider(url, over)] : url, log);
}

export async function createTestDb(): Promise<Db> {
  const db = await createDb({ databaseUrl: undefined, databaseSsl: false, dbPoolMax: 1, pgliteDir: undefined });
  await migrate(db);
  return db;
}

export async function ensureMatch(db: Db, matchId: string): Promise<void> {
  await db.query("insert into matches (id, title) values ($1, $2) on conflict (id) do nothing", [matchId, `Test match ${matchId}`]);
}

export interface PlayOptions {
  startSeq?: number;
  oversPerInnings?: number;
  forced?: Record<number, ForcedEvent>;
  /** Stop after this many deliveries (default: play the game to the end). */
  maxBalls?: number;
}

/** Simulated deliveries exactly as MatchService.deliver builds them: template commentary included. */
export function playDelivered(matchId: string, game: number, opts: PlayOptions = {}): DeliveredBall[] {
  let state = newGame(matchId, game, opts.oversPerInnings ?? 20);
  const out: DeliveredBall[] = [];
  let seq = opts.startSeq ?? 1;
  let ts = 1_700_000_000_000;
  while (state.status !== 'completed' && out.length < (opts.maxBalls ?? 1000)) {
    const before = state;
    const step = nextDelivery(before, opts.forced?.[out.length]);
    const ball: Ball = {
      type: 'ball',
      matchId,
      seq,
      ts,
      commentary: templateCommentary({ ...step.delivery, seq }, step.meta),
      commentarySource: 'template',
      ...step.delivery,
    };
    state = step.state;
    out.push({ ball, meta: step.meta, before, after: state, gameEnded: step.delivery.matchEnd, newGame: out.length === 0 });
    seq++;
    ts += 2500;
  }
  return out;
}

export async function insertDelivered(db: Db, delivered: DeliveredBall[]): Promise<void> {
  await db.tx(async (q) => {
    for (const d of delivered) await insertBall(q, d.ball);
  });
}

/** Creates the match row if needed, plays a game and stores its balls. */
export async function seedGame(db: Db, matchId: string, game = 1, opts: PlayOptions = {}): Promise<DeliveredBall[]> {
  await ensureMatch(db, matchId);
  const delivered = playDelivered(matchId, game, opts);
  await insertDelivered(db, delivered);
  return delivered;
}

export function collectPublish(opts: { failWith?: Error } = {}): { publish: Publish; events: Array<{ matchId: string; event: ServerEvent; userId?: string }> } {
  const events: Array<{ matchId: string; event: ServerEvent; userId?: string }> = [];
  const publish: Publish = async (matchId, event, userId) => {
    if (opts.failWith) throw opts.failWith;
    events.push({ matchId, event, userId });
  };
  return { publish, events };
}

export async function waitFor(cond: () => boolean | Promise<boolean>, timeoutMs = 5000, intervalMs = 10): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await cond()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`waitFor timed out after ${timeoutMs} ms`);
}

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** The delivery that ended innings `n` of a played game. */
export function lastOfInnings(delivered: DeliveredBall[], n: number): DeliveredBall {
  const d = delivered.filter((x) => x.ball.innings === n && x.ball.inningsEnd).at(-1);
  if (!d) throw new Error(`no delivery ended innings ${n}`);
  return d;
}
