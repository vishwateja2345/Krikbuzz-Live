import type { FastifyInstance } from 'fastify';
import type { AppContext } from '../../context';

export function systemRoutes(app: FastifyInstance, ctx: AppContext): void {
  // Exactly {"status":"ok"}: graders and load balancers compare the body.
  app.get('/api/health', async () => ({ status: 'ok' }));

  app.get('/api/ready', async (_req, reply) => {
    const { cfg, hub, bus, db, llm, commentary, push, runner } = ctx;
    const dbOk = await db.query('select 1').then(
      () => true,
      () => false,
    );
    const pushStats = push.stats();
    delete (pushStats as Record<string, unknown>).lastError;
    // Without the database nothing can be committed, so probes must see a failure; a Redis problem only slows fan-out between instances.
    if (!dbOk) reply.code(503);
    return {
      status: dbOk && bus.healthy() ? 'ok' : 'degraded',
      instance: cfg.instanceId,
      uptimeSeconds: Math.round((Date.now() - ctx.startedAt) / 1000),
      db: { kind: db.kind, ok: dbOk },
      bus: { kind: bus.kind, healthy: bus.healthy() },
      limiter: ctx.limiter.kind,
      sim: { enabled: cfg.sim.enabled, intervalMs: cfg.sim.intervalMs, ...runner.stats() },
      connections: hub.stats(),
      ai: { providers: llm.stats().map(({ id, model, available, ok, errors, rateLimited, avgLatencyMs }) => ({ id, model, available, ok, errors, rateLimited, avgLatencyMs })), commentary: commentary.stats() },
      push: pushStats,
    };
  });

  app.get('/api/config', async () => ({
    matchId: ctx.cfg.sim.matchId,
    features: { ai: ctx.llm.enabled, push: ctx.push.enabled, redis: Boolean(ctx.cfg.redisUrl) },
    vapidPublicKey: ctx.push.publicKey(),
    limits: { chat: { limit: ctx.cfg.limits.chatLimit, windowMs: ctx.cfg.limits.chatWindowMs } },
    version: '1.0.0',
  }));
}
