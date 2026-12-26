import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { AppContext } from '../../context';
import { badRequest, notFound, unprocessable } from '../../errors';
import { MATCH_ID, limit, matchIdOf, noStore, optionalAuth, parse, requireAuth, requireMatch } from '../helpers';

const chatBody = z.object({ text: z.unknown() });
const chatQuery = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(50),
  before: z.coerce.number().int().min(1).max(2147483647).optional(),
});
const askBody = z.object({ question: z.unknown() });
const subscribeBody = z.object({
  subscription: z.object({
    endpoint: z.string().max(700).regex(/^[^\0]*$/),
    keys: z.object({ p256dh: z.string().max(200), auth: z.string().max(100) }),
  }),
  matchId: z.string().max(64).regex(MATCH_ID).optional(),
  events: z.array(z.string().max(20)).max(5).optional(),
});
const endpointBody = z.object({ endpoint: z.string().max(700).regex(/^[^\0]*$/) });

export function engagementRoutes(app: FastifyInstance, ctx: AppContext): void {
  const { chat, ask, push, cfg } = ctx;

  app.get('/api/matches/:id/chat', async (req, reply) => {
    const id = matchIdOf(req);
    const q = parse(chatQuery, req.query);
    await requireMatch(ctx, id);
    return noStore(reply).send({ messages: await chat.recent(id, q.limit, q.before) });
  });

  app.post('/api/matches/:id/chat', { preHandler: requireAuth(ctx) }, async (req, reply) => {
    const id = matchIdOf(req);
    const body = parse(chatBody, req.body);
    const result = await chat.post(req.user!, id, body.text);
    return noStore(reply).code(201).send(result);
  });

  app.post('/api/matches/:id/ask', { preHandler: optionalAuth(ctx) }, async (req, reply) => {
    const id = matchIdOf(req);
    const body = parse(askBody, req.body);
    if (typeof body.question !== 'string') throw badRequest('question must be a string', 'invalid_question');
    await limit(ctx, `ask:${req.user?.id ?? req.ip}`, cfg.limits.askLimit, cfg.limits.askWindowMs, 'You are asking too quickly, try again in a moment');
    const res = await ask.ask({ matchId: id, question: body.question });
    return noStore(reply).send(res);
  });

  app.get('/api/push/key', async (_req, reply) => noStore(reply).send({ enabled: push.enabled, publicKey: push.publicKey() }));

  app.post('/api/push/subscribe', { preHandler: optionalAuth(ctx) }, async (req, reply) => {
    const body = parse(subscribeBody, req.body);
    await limit(ctx, `push-sub:${req.ip}`, 20, 60_000, 'Too many subscription requests');
    if (!push.enabled) throw unprocessable('Push notifications are not enabled on this server', 'push_disabled');
    const matchId = body.matchId ?? cfg.sim.matchId;
    if (!(await ctx.matches.exists(matchId))) throw notFound(`Match ${matchId} not found`, 'match_not_found');
    await push.subscribe({ subscription: body.subscription, matchId, userId: req.user?.id ?? null, events: body.events });
    return noStore(reply).code(201).send({ ok: true });
  });

  app.post('/api/push/unsubscribe', async (req, reply) => {
    const body = parse(endpointBody, req.body);
    await limit(ctx, `push-unsub:${req.ip}`, 30, 60_000, 'Too many requests');
    await push.unsubscribe(body.endpoint);
    return noStore(reply).send({ ok: true });
  });

  app.post('/api/push/test', async (req, reply) => {
    const body = parse(endpointBody, req.body);
    await limit(ctx, `push-test:${req.ip}`, 5, 60_000, 'Too many test notifications');
    return noStore(reply).send({ ok: await push.sendTest(body.endpoint) });
  });
}
