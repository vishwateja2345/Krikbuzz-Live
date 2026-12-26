import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { AppContext } from '../../context';
import { AppError, tooMany, unauthorized, unprocessable } from '../../errors';
import { runRules } from '../../ai/moderationRules';
import { burnPasswordCheck, hashPassword, verifyPassword } from '../../services/passwords';
import { toUserDTO } from '../../services/users';
import { noStore, parse, requireAuth } from '../helpers';

const emailSchema = z.string().trim().min(3).max(254).transform((s) => s.toLowerCase()).pipe(z.email());

const signupBody = z.object({
  email: emailSchema,
  password: z.string().min(8, 'Password must be at least 8 characters').max(128, 'Password must be at most 128 characters'),
  name: z.string().trim().max(50).optional(),
});

const loginBody = z.object({
  email: z.string().trim().min(1).max(254).regex(/^[^\0]*$/).transform((s) => s.toLowerCase()),
  password: z.string().min(1).max(128),
});

export function authRoutes(app: FastifyInstance, ctx: AppContext): void {
  const { cfg, users, tokens, limiter } = ctx;

  async function ipGuard(ip: string): Promise<void> {
    const slot = await limiter.acquire(`auth-ip:${ip}`, cfg.limits.authLimit, cfg.limits.authWindowMs);
    if (!slot.ok) throw tooMany('Too many attempts from your network, try again shortly', slot.retryAfterMs);
  }

  app.post('/api/auth/signup', async (req, reply) => {
    await ipGuard(req.ip);
    const body = parse(signupBody, req.body);
    const name = (body.name && body.name.length > 0 ? body.name : body.email.split('@')[0]!).slice(0, 50);
    if (runRules(name).blocked) throw unprocessable('Please choose a different display name', 'name_blocked');
    // Only these fields are ever read: a "role" in the body is ignored, so nobody can sign up as admin.
    const user = await users.create({ email: body.email, name, passwordHash: await hashPassword(body.password) });
    if (!user) throw new AppError(409, 'email_taken', 'That email already has an account');
    const token = await tokens.sign(user);
    return noStore(reply).code(201).send({ token, user: toUserDTO(user) });
  });

  app.post('/api/auth/login', async (req, reply) => {
    await ipGuard(req.ip);
    const body = parse(loginBody, req.body);
    // Failed attempts per e-mail are limited (brute force); a successful login hands its slot back.
    const key = `login-fail:${body.email}`;
    const slot = await limiter.acquire(key, 10, 5 * 60_000);
    if (!slot.ok) throw tooMany('Too many failed sign-in attempts for this account, try again later', slot.retryAfterMs);
    const found = await users.findAuthByEmail(body.email);
    if (!found) {
      await burnPasswordCheck(body.password);
      throw unauthorized('Wrong email or password', 'invalid_credentials');
    }
    if (!(await verifyPassword(body.password, found.passwordHash))) throw unauthorized('Wrong email or password', 'invalid_credentials');
    await limiter.release(key, slot.token);
    const token = await tokens.sign(found);
    return noStore(reply).send({ token, user: toUserDTO(found) });
  });

  app.get('/api/auth/me', { preHandler: requireAuth(ctx) }, async (req, reply) => noStore(reply).send({ user: toUserDTO(req.user!) }));
}
