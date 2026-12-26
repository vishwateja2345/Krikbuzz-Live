import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { PredictionDTO } from '../../../shared/types';
import type { AppContext } from '../../context';
import { notFound } from '../../errors';
import { nextOpenOver } from '../../sim/engine';
import { limit, matchIdOf, noStore, optionalAuth, parse, requireAuth, requireMatch } from '../helpers';

// A number, or a string of digits: z.coerce.number() would also turn null, '', true and [] into 0 or 1.
const wholeNumber = z.preprocess((v) => (typeof v === 'string' && /^\s*-?\d+\s*$/.test(v) ? Number(v) : v), z.number());

const createBody = z.object({
  innings: wholeNumber,
  over: wholeNumber,
  bucket: z.string().max(20),
});

const listQuery = z.object({ limit: z.coerce.number().int().min(1).max(200).default(50) });
const mineQuery = z.object({ limit: z.coerce.number().int().min(1).max(100).default(30) });

function upcomingOvers(start: { innings: number; over: number } | null, oversPerInnings: number, count: number): Array<{ innings: number; over: number }> {
  const out: Array<{ innings: number; over: number }> = [];
  if (!start) return out;
  let { innings, over } = start;
  for (let i = 0; i < count; i++) {
    out.push({ innings, over });
    over += 1;
    if (over >= oversPerInnings) {
      if (innings >= 2) break;
      innings += 1;
      over = 0;
    }
  }
  return out;
}

export function predictionRoutes(app: FastifyInstance, ctx: AppContext): void {
  const { predictions, matches, cfg } = ctx;

  app.post('/api/matches/:id/predictions', { preHandler: requireAuth(ctx) }, async (req, reply) => {
    const id = matchIdOf(req);
    const body = parse(createBody, req.body);
    await limit(ctx, `predict:${req.user!.id}`, cfg.limits.predictLimit, cfg.limits.predictWindowMs, 'You are predicting too quickly');
    const prediction = await predictions.create(req.user!.id, id, body);
    return noStore(reply).code(201).send({ prediction, window: await matches.predictionWindow(id) });
  });

  app.get('/api/matches/:id/predictions/open', { preHandler: optionalAuth(ctx) }, async (req, reply) => {
    const id = matchIdOf(req);
    const row = await matches.getRow(id);
    if (!row) throw notFound(`Match ${id} not found`, 'match_not_found');
    const state = row.sim_state;
    const open = state ? nextOpenOver(state) : null;
    const game = state?.game ?? row.game_no;
    const overs = upcomingOvers(open, row.overs_per_innings, 3);
    const mine: Array<PredictionDTO | null> = req.user
      ? await Promise.all(overs.map((o) => predictions.forOver(req.user!.id, id, game, o.innings, o.over)))
      : overs.map(() => null);
    return noStore(reply).send({
      game,
      open,
      upcoming: overs.map((o, i) => ({ innings: o.innings, over: o.over, prediction: mine[i] ?? null })),
    });
  });

  app.get('/api/matches/:id/predictions/mine', { preHandler: requireAuth(ctx) }, async (req, reply) => {
    const id = matchIdOf(req);
    const q = parse(mineQuery, req.query);
    await requireMatch(ctx, id);
    const [list, rank] = await Promise.all([predictions.mine(req.user!.id, id, q.limit), predictions.rankOf(id, req.user!.id)]);
    return noStore(reply).send({ predictions: list, rank });
  });

  app.get('/api/matches/:id/leaderboard', { preHandler: optionalAuth(ctx) }, async (req, reply) => {
    const id = matchIdOf(req);
    const q = parse(listQuery, req.query);
    await requireMatch(ctx, id);
    const [leaderboard, me] = await Promise.all([predictions.leaderboard(id, q.limit), req.user ? predictions.rankOf(id, req.user.id) : Promise.resolve(null)]);
    return noStore(reply).send({ leaderboard, me, updatedAt: Date.now() });
  });
}
