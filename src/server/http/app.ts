import { existsSync } from 'node:fs';
import { basename, join } from 'node:path';
import compress from '@fastify/compress';
import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import fastifyStatic from '@fastify/static';
import Fastify, { LogController, type FastifyBaseLogger, type FastifyInstance } from 'fastify';
import { ZodError } from 'zod';
import type { AppContext } from '../context';
import { AppError, isDatabaseUnavailable } from '../errors';
import { NotFoundError } from '../services/matches';
import { authRoutes } from './routes/auth';
import { engagementRoutes } from './routes/engagement';
import { matchRoutes } from './routes/matches';
import { predictionRoutes } from './routes/predictions';
import { systemRoutes } from './routes/system';

const NO_CACHE_FILES = new Set(['index.html', 'sw.js', 'manifest.webmanifest', 'registerSW.js']);

export async function buildApp(ctx: AppContext): Promise<FastifyInstance> {
  const { cfg, log } = ctx;
  const app = Fastify({
    loggerInstance: log as unknown as FastifyBaseLogger,
    trustProxy: cfg.trustProxy ? ((_address, hop) => hop < Number(cfg.trustProxy)) : false,
    bodyLimit: 32 * 1024,
    logController: new LogController({ disableRequestLogging: true }),
    routerOptions: { maxParamLength: 100 },
  });
  app.decorateRequest('user', null);

  await app.register(helmet, {
    contentSecurityPolicy: {
      useDefaults: false,
      directives: {
        'default-src': ["'self'"],
        'script-src': ["'self'"],
        'style-src': ["'self'", "'unsafe-inline'"],
        'img-src': ["'self'", 'data:', 'blob:'],
        'font-src': ["'self'", 'data:'],
        'connect-src': ["'self'", 'ws:', 'wss:'],
        'worker-src': ["'self'"],
        'manifest-src': ["'self'"],
        'object-src': ["'none'"],
        'base-uri': ["'self'"],
        'form-action': ["'self'"],
        'frame-ancestors': ["'none'"],
      },
    },
    crossOriginEmbedderPolicy: false,
    crossOriginResourcePolicy: { policy: 'cross-origin' },
  });
  await app.register(cors, {
    origin: cfg.corsOrigins === '*' ? true : cfg.corsOrigins,
    allowedHeaders: ['content-type', 'authorization'],
    exposedHeaders: ['retry-after'],
    maxAge: 86400,
  });
  await app.register(compress, { global: true, threshold: 1024, encodings: ['gzip', 'deflate'] });

  app.addHook('onResponse', async (req, reply) => {
    const ms = reply.elapsedTime;
    if (reply.statusCode >= 500 || ms > 1000) log.warn({ method: req.method, url: req.url.split('?')[0], status: reply.statusCode, ms: Math.round(ms) }, 'slow or failed request');
  });

  app.setErrorHandler((err: Error & { statusCode?: number; code?: string }, req, reply) => {
    if (err instanceof AppError) {
      if (err.status === 429 && typeof err.extra?.retryAfterSeconds === 'number') reply.header('Retry-After', String(err.extra.retryAfterSeconds));
      return reply.status(err.status).send({ error: err.code, message: err.message, ...err.extra });
    }
    if (err instanceof NotFoundError) return reply.status(404).send({ error: 'match_not_found', message: err.message });
    if (err instanceof ZodError) return reply.status(400).send({ error: 'validation_error', message: 'The request is not valid' });
    if (err.statusCode && err.statusCode >= 400 && err.statusCode < 500) {
      return reply.status(err.statusCode).send({ error: (err.code ?? 'bad_request').toLowerCase().replace(/^fst_err_/, ''), message: err.message });
    }
    if (isDatabaseUnavailable(err)) {
      req.log.error({ err: err.message, url: req.url.split('?')[0] }, 'database unavailable');
      return reply.status(503).header('Retry-After', '5').send({ error: 'temporarily_unavailable', message: 'The service is catching its breath. Please try again in a few seconds.' });
    }
    req.log.error({ err: err.message, stack: err.stack, url: req.url.split('?')[0] }, 'unhandled error');
    return reply.status(500).send({ error: 'internal_error', message: 'Something went wrong on our side' });
  });

  systemRoutes(app, ctx);
  authRoutes(app, ctx);
  matchRoutes(app, ctx);
  predictionRoutes(app, ctx);
  engagementRoutes(app, ctx);

  const indexHtml = join(cfg.publicDir, 'index.html');
  const hasWeb = existsSync(indexHtml);
  if (hasWeb) {
    await app.register(fastifyStatic, {
      root: cfg.publicDir,
      dotfiles: 'deny',
      allowedPath: (path) => !path.split('/').some(part => part.startsWith('.')),
      index: ['index.html'],
      // Without this the library adds "public, max-age=0" after setHeaders ran and replaces the policy chosen below.
      cacheControl: false,
      setHeaders(reply, path) {
        if (NO_CACHE_FILES.has(basename(path))) reply.header('Cache-Control', 'no-cache');
        else if (path.includes('/assets/')) reply.header('Cache-Control', 'public, max-age=31536000, immutable');
        else reply.header('Cache-Control', 'public, max-age=86400');
      },
    });
  } else {
    log.warn({ publicDir: cfg.publicDir }, 'web client build not found: serving the API only (run `npm run build:web`)');
  }

  app.setNotFoundHandler((req, reply) => {
    const path = req.url.split('?')[0] ?? '/';
    const wantsPage = (req.method === 'GET' || req.method === 'HEAD') && !path.startsWith('/api/') && path !== '/ws' && !/\.[a-z0-9]{1,8}$/i.test(path);
    if (hasWeb && wantsPage) return reply.header('Cache-Control', 'no-cache').type('text/html; charset=utf-8').sendFile('index.html');
    return reply.status(404).send({ error: 'not_found', message: `No route for ${req.method} ${path}` });
  });

  return app;
}
