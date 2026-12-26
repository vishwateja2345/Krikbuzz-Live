import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Ball } from '../../../shared/types';
import { buildGameState } from '../../../shared/scoreboard';
import type { AppContext } from '../../context';
import { badRequest, notFound } from '../../errors';
import { FORCED_EVENTS, nextOpenOver } from '../../sim/engine';
import { MATCH_ID, limit, matchIdOf, noStore, optionalAuth, parse, requireAdmin, requireMatch } from '../helpers';

const ballsQuery = z.object({
  since: z.coerce.number().int().min(0).max(2_000_000_000).default(0),
  limit: z.coerce.number().int().min(1).max(5000).default(2000),
});

const summariesQuery = z.object({ game: z.coerce.number().int().min(1).max(2147483647).optional() });

const simulateBody = z
  .object({
    balls: z.coerce.number().int().min(1).max(60).default(1),
    event: z.enum(FORCED_EVENTS as [string, ...string[]]).optional(),
    restart: z.boolean().optional(),
    overs: z.coerce.number().int().min(1).max(20).optional(),
  })
  .default({ balls: 1 });

export function matchRoutes(app: FastifyInstance, ctx: AppContext): void {
  const { matches, hub, summary, catchup, cfg } = ctx;

  app.get('/api/matches', async (_req, reply) => noStore(reply).send({ matches: await matches.list() }));

  app.get('/api/matches/:id', async (req, reply) => {
    const row = await matches.getRow(matchIdOf(req));
    if (!row) throw notFound(`Match ${(req.params as { id: string }).id} not found`, 'match_not_found');
    ctx.touch(row.id);
    return noStore(reply).send({ match: matches.toSummary(row), serverTime: Date.now() });
  });

  // One request gives a client everything to render; it then opens the WebSocket with since=lastSeq.
  app.get('/api/matches/:id/snapshot', async (req, reply) => {
    const id = matchIdOf(req);
    await requireMatch(ctx, id);
    ctx.touch(id);
    const { balls, lastSeq, version } = await hub.currentGameBalls(id);
    let core = hub.cachedSnapshot(id, version);
    if (!core) {
      const row = await matches.getRow(id);
      if (!row) throw notFound(`Match ${id} not found`, 'match_not_found');
      const open = row.sim_state ? nextOpenOver(row.sim_state) : null;
      const game = balls.at(-1)?.game ?? row.game_no;
      const summaries = await summary.list(id, game || undefined);
      core = JSON.stringify({ match: matches.toSummary(row), balls, lastSeq, prediction: { open }, summaries }).slice(1);
      hub.storeSnapshot(id, lastSeq, version, core);
    }
    // serverTime and viewers are spliced in per request; everything else is cached per ball.
    return noStore(reply)
      .type('application/json; charset=utf-8')
      .send(`{"serverTime":${Date.now()},"viewers":${hub.viewers(id)},${core}`);
  });

  app.get('/api/matches/:id/balls', async (req, reply) => {
    const id = matchIdOf(req);
    const q = parse(ballsQuery, req.query);
    await requireMatch(ctx, id);
    ctx.touch(id);
    const rt = await hub.warm(id);
    const rows: Ball[] = await hub.ballsSince(rt, q.since, q.limit + 1);
    const hasMore = rows.length > q.limit;
    return noStore(reply).send({ balls: hasMore ? rows.slice(0, q.limit) : rows, lastSeq: rt.lastSeq, hasMore });
  });

  app.get('/api/matches/:id/scorecard', async (req, reply) => {
    const id = matchIdOf(req);
    const row = await matches.getRow(id);
    if (!row) throw notFound(`Match ${id} not found`, 'match_not_found');
    const { balls, lastSeq } = await hub.currentGameBalls(id);
    return noStore(reply).send({ ...buildGameState(balls, row.overs_per_innings), oversPerInnings: row.overs_per_innings, lastSeq });
  });

  app.get('/api/matches/:id/summaries', async (req, reply) => {
    const id = matchIdOf(req);
    const q = parse(summariesQuery, req.query);
    await requireMatch(ctx, id);
    return noStore(reply).send({ summaries: await summary.list(id, q.game) });
  });

  // Public like the scorecard; rate limited like Ask because a cache miss can cost one LLM call.
  app.get('/api/matches/:id/catchup', { preHandler: optionalAuth(ctx) }, async (req, reply) => {
    const id = matchIdOf(req);
    await requireMatch(ctx, id);
    await limit(ctx, `catchup:${req.user?.id ?? req.ip}`, cfg.limits.askLimit, cfg.limits.askWindowMs, 'You are asking too quickly, try again in a moment');
    return noStore(reply).send(await catchup.get(id));
  });

  // Admin only. Delivers the next ball(s) now; for an unknown id it creates a manual match (no automatic ticking).
  app.post('/api/matches/:id/simulate', { preHandler: requireAdmin(ctx) }, async (req, reply) => {
    const id = matchIdOf(req);
    const body = parse(simulateBody, req.body);
    await limit(ctx, `simulate:${req.user!.id}`, 30, 10_000, 'Too many simulate calls');
    if (!(await matches.exists(id))) {
      if (!MATCH_ID.test(id) || id.length < 2) throw badRequest('Match ids use lowercase letters, digits, - and _', 'invalid_match_id');
      await matches.ensureMatch(id, { mode: 'manual', overs: body.overs });
    }
    if (body.restart) {
      await matches.restartGame(id);
      await ctx.hub.warm(id);
    }
    const delivered: Ball[] = [];
    if (!body.restart || (body.balls > 1 || body.event)) {
      for (let i = 0; i < body.balls; i++) {
        const d = await matches.deliver(id, { force: body.event as (typeof FORCED_EVENTS)[number] | undefined });
        if (d) delivered.push(d.ball);
      }
    }
    return noStore(reply).send({ ok: true, matchId: id, balls: delivered, lastSeq: delivered.at(-1)?.seq ?? hub.lastSeq(id) });
  });
}
