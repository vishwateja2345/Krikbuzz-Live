import type { FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { AppContext } from '../context';
import { AppError, forbidden, notFound, tooMany, unauthorized } from '../errors';
import type { User } from '../services/users';

declare module 'fastify' {
  interface FastifyRequest {
    user: User | null;
  }
}

export const MATCH_ID = /^[a-z0-9][a-z0-9_-]{0,63}$/;

/** Bearer token -> user (re-read from the DB, so the role is always current). Invalid tokens count as anonymous. */
export async function resolveUser(ctx: AppContext, req: FastifyRequest): Promise<User | null> {
  const header = req.headers.authorization;
  if (!header || !/^Bearer\s+/i.test(header)) return null;
  const claims = await ctx.tokens.verify(header.replace(/^Bearer\s+/i, '').trim());
  if (!claims) return null;
  return ctx.users.findById(claims.sub);
}

export const requireAuth = (ctx: AppContext) => async (req: FastifyRequest): Promise<void> => {
  const user = await resolveUser(ctx, req);
  if (!user) throw unauthorized('Sign in to continue', 'unauthorized');
  req.user = user;
};

export const optionalAuth = (ctx: AppContext) => async (req: FastifyRequest): Promise<void> => {
  req.user = await resolveUser(ctx, req);
};

export const requireAdmin = (ctx: AppContext) => async (req: FastifyRequest): Promise<void> => {
  const user = await resolveUser(ctx, req);
  if (!user) throw unauthorized('Sign in to continue', 'unauthorized');
  if (user.role !== 'admin') throw forbidden('Only admins can do this', 'admin_only');
  req.user = user;
};

/** zod -> AppError 400 with readable details. */
export function parse<T extends z.ZodType>(schema: T, data: unknown): z.infer<T> {
  const result = schema.safeParse(data ?? {});
  if (!result.success) {
    throw new AppError(400, 'validation_error', 'The request is not valid', {
      details: result.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
    });
  }
  return result.data;
}

export function matchIdOf(req: FastifyRequest): string {
  const id = (req.params as { id?: string }).id ?? '';
  if (!MATCH_ID.test(id)) throw notFound(`Match ${id.slice(0, 40)} not found`, 'match_not_found');
  return id;
}

export async function requireMatch(ctx: AppContext, id: string): Promise<void> {
  if (!(await ctx.matches.exists(id))) throw notFound(`Match ${id} not found`, 'match_not_found');
}

/** Throws 429 when `key` has used its allowance. */
export async function limit(ctx: AppContext, key: string, max: number, windowMs: number, message = 'Too many requests'): Promise<void> {
  const slot = await ctx.limiter.acquire(key, max, windowMs);
  if (!slot.ok) throw tooMany(message, slot.retryAfterMs);
}

export function noStore(reply: FastifyReply): FastifyReply {
  return reply.header('Cache-Control', 'no-store');
}
