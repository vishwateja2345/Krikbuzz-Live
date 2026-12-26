import type { Config } from './config';
import { createDb, type Db } from './db';
import { migrate } from './db/migrations';
import { createLogger, type Logger } from './logger';
import { CommentaryService } from './ai/commentary';
import { SummaryService } from './ai/summary';
import { AskService } from './ai/ask';
import { CatchUpService } from './ai/catchup';
import { LlmRouter } from './ai/llm';
import { ModerationService } from './ai/moderation';
import type { Publish } from './ai/contracts';
import { Hub } from './realtime/hub';
import { createBus, type Bus } from './realtime/bus';
import { ChatService } from './services/chat';
import { MatchService } from './services/matches';
import { OverProcessor } from './services/overs';
import { hashPassword } from './services/passwords';
import { PredictionService } from './services/predictions';
import { PushService } from './services/push';
import { Activity } from './services/activity';
import { metaFromStored } from './ai/storedMeta';
import { createLimiter, type Limiter } from './services/rateLimit';
import { getOrCreateSetting, randomSecret } from './services/settings';
import { TokenService } from './services/tokens';
import { UserRepo } from './services/users';
import { nextOpenOver } from './sim/engine';
import { SimRunner } from './sim/runner';

export interface AppContext {
  cfg: Config;
  log: Logger;
  db: Db;
  bus: Bus;
  hub: Hub;
  limiter: Limiter;
  users: UserRepo;
  tokens: TokenService;
  matches: MatchService;
  predictions: PredictionService;
  overs: OverProcessor;
  chat: ChatService;
  moderation: ModerationService;
  llm: LlmRouter;
  commentary: CommentaryService;
  summary: SummaryService;
  ask: AskService;
  catchup: CatchUpService;
  push: PushService;
  runner: SimRunner;
  /** Records that someone looked at the match; wakes LLM commentary after an idle spell. */
  touch(matchId: string): void;
  startedAt: number;
  /** Starts background work (hub timers, commentary worker, simulator, janitor). */
  startBackground(): Promise<void>;
  close(): Promise<void>;
}

/** Builds every service and wires the ball listeners. Nothing listens on a port here. */
export async function createContext(cfg: Config, log: Logger = createLogger(cfg.logLevel, cfg.instanceId)): Promise<AppContext> {
  const startedAt = Date.now();
  const db = await createDb(cfg);
  await migrate(db);
  log.info({ db: db.kind, redis: Boolean(cfg.redisUrl), instance: cfg.instanceId }, 'database ready');

  const jwtSecret = cfg.jwtSecret ?? (await getOrCreateSetting(db, 'jwt_secret', () => randomSecret(48)));
  const bus = createBus(cfg.redisUrl, log);
  const hub = new Hub(cfg, db, log);
  bus.onMessage((matchId, env) => hub.ingest(matchId, env));
  await bus.start();

  const limiter = createLimiter(cfg.redisUrl, log);
  const users = new UserRepo(db);
  const tokens = new TokenService(jwtSecret, cfg.jwtTtlSeconds);
  const matches = new MatchService(cfg, db, bus, log, (id) => hub.viewers(id));
  const llm = new LlmRouter(cfg.ai.providers, log);
  const moderation = new ModerationService(llm.enabled ? llm : null, cfg.ai.moderationTimeoutMs, log);
  const predictions = new PredictionService(db, matches, log);
  const overs = new OverProcessor(matches, predictions, log);
  const chat = new ChatService(cfg, db, matches, limiter, moderation, log);
  const publish: Publish = (matchId, event, userId) => matches.publish(matchId, event, userId);
  const commentary = new CommentaryService({ cfg, db, llm, log, publish });
  const summary = new SummaryService({ cfg, db, llm, log, publish });
  const ask = new AskService({ cfg, db, llm, log });
  const catchup = new CatchUpService({ cfg, db, llm, log });
  const push = new PushService({ cfg, db, log });
  await push.init();
  const runner = new SimRunner(cfg, matches, log);

  // Free LLM tiers are small: per-ball commentary is only worth spending them on while somebody is watching.
  const activity = new Activity((id) => hub.viewers(id));
  const wakeCommentary = async (matchId: string): Promise<void> => {
    const { balls } = await hub.currentGameBalls(matchId);
    for (const b of balls.filter((x) => x.commentarySource !== 'llm').slice(-12)) {
      commentary.enqueueBall(b, metaFromStored(b, balls.filter((x) => x.innings === b.innings)));
    }
  };

  matches.onBall((d) => {
    // With Redis the instance that delivers a ball is not necessarily the one the fans are connected to.
    if (cfg.redisUrl || activity.isWatched(d.ball.matchId)) commentary.enqueue(d);
    push.onBall(d);
    if (d.ball.inningsEnd) void summary.onInningsEnd(d);
    return overs.onBall(d);
  });

  if (cfg.adminEmail && cfg.adminPassword) {
    const password = cfg.adminPassword;
    if (cfg.env === 'production' && password.length < 8) log.warn('ADMIN_PASSWORD is short and easy to guess: anyone who signs in with it can drive the match.');
    const admin = await users.ensureAdmin(cfg.adminEmail, 'Admin', () => hashPassword(password));
    if (admin.role !== 'admin') log.warn('ADMIN_EMAIL belongs to a fan. Configure a new address for admin access.');
  } else {
    log.warn('No admin account created: set ADMIN_EMAIL and ADMIN_PASSWORD (both) to enable the admin-only routes.');
  }

  let janitor: NodeJS.Timeout | undefined;
  let janitorBusy = false;

  const ctx: AppContext = {
    cfg,
    log,
    db,
    bus,
    hub,
    limiter,
    users,
    tokens,
    matches,
    predictions,
    overs,
    chat,
    moderation,
    llm,
    commentary,
    summary,
    ask,
    catchup,
    push,
    runner,
    startedAt,
    touch(matchId) {
      if (activity.touch(matchId)) wakeCommentary(matchId).catch((err: Error) => log.warn({ err: err.message }, 'could not wake commentary'));
    },
    async startBackground() {
      hub.start();
      commentary.start();
      if (cfg.sim.enabled) {
        await matches.ensureMatch(cfg.sim.matchId, { mode: 'auto', overs: cfg.sim.oversPerInnings });
        await hub.warm(cfg.sim.matchId);
        runner.start(cfg.sim.matchId);
      }
      let ticks = 0;
      janitor = setInterval(async () => {
        if (janitorBusy) return;
        janitorBusy = true;
        try {
          ticks++;
          for (const m of await matches.list()) {
            const row = await matches.getRow(m.id);
            await overs.reconcile(m.id, row?.sim_state ? nextOpenOver(row.sim_state) : null);
            if (ticks % 12 === 0) await chat.prune(m.id);
          }
        } catch (err) {
          log.warn({ err: (err as Error).message }, 'janitor failed');
        } finally {
          janitorBusy = false;
        }
      }, 5000);
      janitor.unref();
    },
    async close() {
      if (janitor) clearInterval(janitor);
      runner.stop();
      await runner.whenIdle();
      await commentary.stop();
      await hub.stop();
      await push.whenIdle();
      await bus.close();
      await limiter.close();
      await db.close();
    },
  };
  return ctx;
}
