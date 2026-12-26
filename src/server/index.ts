import { loadConfig } from './config';
import { createContext } from './context';
import { buildApp } from './http/app';
import { attachWebSocket } from './http/ws';
import { createLogger } from './logger';

async function main(): Promise<void> {
  const cfg = loadConfig();
  const log = createLogger(cfg.logLevel, cfg.instanceId);
  const ctx = await createContext(cfg, log);
  const app = await buildApp(ctx);
  attachWebSocket(app.server, ctx);
  await app.listen({ port: cfg.port, host: cfg.host });
  await ctx.startBackground();
  log.info({ port: cfg.port, env: cfg.env, demoMatch: cfg.sim.enabled ? cfg.sim.matchId : null, ai: ctx.llm.stats().map((p) => p.id) }, 'Krikbuzz Live is up');

  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    log.info({ signal }, 'shutting down');
    const force = setTimeout(() => process.exit(1), 10_000);
    force.unref();
    try {
      await app.close();
      await ctx.close();
    } catch (err) {
      log.error({ err: (err as Error).message }, 'error during shutdown');
    }
    process.exit(0);
  };
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('unhandledRejection', (reason) => log.error({ reason: String(reason) }, 'unhandled rejection'));
  process.on('uncaughtException', (err) => {
    log.fatal({ err: err.message, stack: err.stack }, 'uncaught exception');
    process.exit(1);
  });
}

main().catch((err) => {
  console.error('Fatal: could not start Krikbuzz Live:', err);
  process.exit(1);
});
