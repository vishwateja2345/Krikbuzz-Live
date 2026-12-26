import { existsSync, readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';

export interface AiProviderConfig {
  id: string;
  baseUrl: string;
  apiKey: string;
  models: string[];
  rpm: number;
  maxConcurrent: number;
  jsonMode: 'json_schema' | 'json_object' | 'none';
  extraBody: Record<string, unknown>;
  headers: Record<string, string>;
  /** May receive raw fan chat text (moderation). Free tiers that train on data should set this to false. */
  allowUserText: boolean;
}

export interface Config {
  env: 'development' | 'production' | 'test';
  instanceId: string;
  port: number;
  host: string;
  logLevel: string;
  trustProxy: boolean;
  publicDir: string;
  corsOrigins: string[] | '*';
  databaseUrl: string | undefined;
  databaseSsl: boolean;
  /** Directory for the embedded Postgres (PGlite) used when DATABASE_URL is not set. undefined = in memory. */
  pgliteDir: string | undefined;
  dbPoolMax: number;
  redisUrl: string | undefined;
  jwtSecret: string | undefined;
  jwtTtlSeconds: number;
  adminEmail: string | undefined;
  adminPassword: string | undefined;
  sim: {
    enabled: boolean;
    matchId: string;
    intervalMs: number;
    oversPerInnings: number;
  };
  ws: {
    pingIntervalMs: number;
    maxBufferedBytes: number;
    ringSize: number;
    maxReplay: number;
    maxPerIp: number;
  };
  limits: {
    chatLimit: number;
    chatWindowMs: number;
    askLimit: number;
    askWindowMs: number;
    authLimit: number;
    authWindowMs: number;
    predictLimit: number;
    predictWindowMs: number;
  };
  retainGames: number;
  ai: {
    providers: AiProviderConfig[];
    commentary: boolean;
    commentaryBatch: number;
    moderationTimeoutMs: number;
    askTimeoutMs: number;
    askPolish: boolean;
  };
  vapid: { publicKey: string | undefined; privateKey: string | undefined; subject: string };
}

function loadDotEnv(file: string): void {
  if (!existsSync(file)) return;
  for (const raw of readFileSync(file, 'utf8').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq < 1) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) val = val.slice(1, -1);
    if (process.env[key] === undefined) process.env[key] = val;
  }
}

function str(env: NodeJS.ProcessEnv, key: string): string | undefined {
  const v = env[key];
  return v !== undefined && v.trim() !== '' ? v.trim() : undefined;
}

function num(env: NodeJS.ProcessEnv, key: string, def: number): number {
  const v = str(env, key);
  if (v === undefined) return def;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new Error(`Environment variable ${key} must be a number, got "${v}"`);
  return n;
}

function bool(env: NodeJS.ProcessEnv, key: string, def: boolean): boolean {
  const v = str(env, key);
  if (v === undefined) return def;
  return ['1', 'true', 'yes', 'on'].includes(v.toLowerCase());
}

function json(env: NodeJS.ProcessEnv, key: string): Record<string, unknown> {
  const v = str(env, key);
  if (!v) return {};
  try {
    const parsed: unknown = JSON.parse(v);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
  } catch {
    throw new Error(`Environment variable ${key} must be valid JSON`);
  }
}

function models(env: NodeJS.ProcessEnv, key: string, defaults: string[]): string[] {
  const v = str(env, key);
  return v ? v.split(',').map((s) => s.trim()).filter(Boolean) : defaults;
}

/**
 * LLM providers are all spoken to through the OpenAI-compatible chat-completions API. A provider is enabled
 * simply by setting its API key. Order matters: earlier providers are preferred.
 */
function loadProviders(env: NodeJS.ProcessEnv): AiProviderConfig[] {
  const out: AiProviderConfig[] = [];
  const gemini = str(env, 'GEMINI_API_KEY') ?? str(env, 'GOOGLE_API_KEY');
  if (gemini) {
    out.push({
      id: 'gemini',
      baseUrl: str(env, 'GEMINI_BASE_URL') ?? 'https://generativelanguage.googleapis.com/v1beta/openai',
      apiKey: gemini,
      models: models(env, 'GEMINI_MODEL', ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite', 'gemini-flash-lite-latest']),
      rpm: num(env, 'GEMINI_RPM', 12),
      maxConcurrent: num(env, 'GEMINI_CONCURRENCY', 3),
      jsonMode: 'json_schema',
      extraBody: { reasoning_effort: 'low', ...json(env, 'GEMINI_EXTRA_BODY') },
      headers: {},
      allowUserText: bool(env, 'GEMINI_ALLOW_USER_TEXT', true),
    });
  }
  const groq = str(env, 'GROQ_API_KEY');
  if (groq) {
    out.push({
      id: 'groq',
      baseUrl: str(env, 'GROQ_BASE_URL') ?? 'https://api.groq.com/openai/v1',
      apiKey: groq,
      models: models(env, 'GROQ_MODEL', ['openai/gpt-oss-20b', 'openai/gpt-oss-120b']),
      rpm: num(env, 'GROQ_RPM', 9),
      maxConcurrent: num(env, 'GROQ_CONCURRENCY', 3),
      jsonMode: 'json_object',
      extraBody: { reasoning_effort: 'low', ...json(env, 'GROQ_EXTRA_BODY') },
      headers: {},
      allowUserText: bool(env, 'GROQ_ALLOW_USER_TEXT', true),
    });
  }
  const cfToken = str(env, 'CLOUDFLARE_API_TOKEN');
  const cfAccount = str(env, 'CLOUDFLARE_ACCOUNT_ID');
  if (cfToken && cfAccount) {
    out.push({
      id: 'cloudflare',
      baseUrl: `https://api.cloudflare.com/client/v4/accounts/${cfAccount}/ai/v1`,
      apiKey: cfToken,
      models: models(env, 'CLOUDFLARE_MODEL', ['@cf/meta/llama-3.1-8b-instruct-fp8-fast']),
      rpm: num(env, 'CLOUDFLARE_RPM', 60),
      maxConcurrent: num(env, 'CLOUDFLARE_CONCURRENCY', 4),
      jsonMode: 'json_object',
      extraBody: json(env, 'CLOUDFLARE_EXTRA_BODY'),
      headers: {},
      allowUserText: bool(env, 'CLOUDFLARE_ALLOW_USER_TEXT', true),
    });
  }
  const openrouter = str(env, 'OPENROUTER_API_KEY');
  if (openrouter) {
    out.push({
      id: 'openrouter',
      baseUrl: str(env, 'OPENROUTER_BASE_URL') ?? 'https://openrouter.ai/api/v1',
      apiKey: openrouter,
      models: models(env, 'OPENROUTER_MODEL', ['google/gemma-4-26b-a4b-it:free']),
      rpm: num(env, 'OPENROUTER_RPM', 15),
      maxConcurrent: num(env, 'OPENROUTER_CONCURRENCY', 2),
      jsonMode: 'json_object',
      extraBody: { provider: { require_parameters: true }, ...json(env, 'OPENROUTER_EXTRA_BODY') },
      headers: { 'HTTP-Referer': str(env, 'PUBLIC_URL') ?? 'https://krikbuzz.live', 'X-Title': 'Krikbuzz Live' },
      allowUserText: bool(env, 'OPENROUTER_ALLOW_USER_TEXT', false),
    });
  }
  const compatKey = str(env, 'OPENAI_COMPAT_API_KEY') ?? str(env, 'OPENAI_API_KEY');
  const compatUrl = str(env, 'OPENAI_COMPAT_BASE_URL') ?? (str(env, 'OPENAI_API_KEY') ? 'https://api.openai.com/v1' : undefined);
  if (compatUrl) {
    out.push({
      id: 'custom',
      baseUrl: compatUrl,
      apiKey: compatKey ?? 'none',
      models: models(env, 'OPENAI_COMPAT_MODEL', [str(env, 'OPENAI_MODEL') ?? 'gpt-4o-mini']),
      rpm: num(env, 'OPENAI_COMPAT_RPM', 30),
      maxConcurrent: num(env, 'OPENAI_COMPAT_CONCURRENCY', 4),
      jsonMode: (str(env, 'OPENAI_COMPAT_JSON_MODE') as AiProviderConfig['jsonMode'] | undefined) ?? 'json_object',
      extraBody: json(env, 'OPENAI_COMPAT_EXTRA_BODY'),
      headers: {},
      allowUserText: bool(env, 'OPENAI_COMPAT_ALLOW_USER_TEXT', true),
    });
  }
  const order = str(env, 'LLM_PROVIDERS')?.split(',').map((s) => s.trim());
  if (order) {
    out.sort((a, b) => {
      const ia = order.indexOf(a.id);
      const ib = order.indexOf(b.id);
      return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib);
    });
    return out.filter((p) => order.includes(p.id));
  }
  return out;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env, opts: { dotenv?: boolean } = {}): Config {
  if (opts.dotenv !== false) loadDotEnv(resolve(process.cwd(), '.env'));
  const nodeEnv = (str(env, 'NODE_ENV') ?? 'development') as Config['env'];
  const databaseUrl = str(env, 'DATABASE_URL');
  const prod = nodeEnv === 'production';
  const corsRaw = str(env, 'CORS_ORIGINS') ?? '*';
  return {
    env: nodeEnv,
    instanceId: str(env, 'INSTANCE_ID') ?? `${process.pid}-${randomUUID().slice(0, 8)}`,
    port: num(env, 'PORT', 8080),
    host: str(env, 'HOST') ?? '0.0.0.0',
    logLevel: str(env, 'LOG_LEVEL') ?? (nodeEnv === 'test' ? 'silent' : 'info'),
    trustProxy: bool(env, 'TRUST_PROXY', prod),
    publicDir: resolve(process.cwd(), str(env, 'PUBLIC_DIR') ?? 'dist/web'),
    corsOrigins: corsRaw === '*' ? '*' : corsRaw.split(',').map((s) => s.trim()),
    databaseUrl,
    databaseSsl: bool(env, 'DATABASE_SSL', databaseUrl ? /sslmode=require|ssl=true/.test(databaseUrl) : false),
    pgliteDir: databaseUrl ? undefined : nodeEnv === 'test' ? undefined : resolve(process.cwd(), str(env, 'PGLITE_DIR') ?? '.data/pg'),
    dbPoolMax: num(env, 'DB_POOL_MAX', 10),
    redisUrl: str(env, 'REDIS_URL'),
    jwtSecret: str(env, 'JWT_SECRET'),
    jwtTtlSeconds: num(env, 'JWT_TTL_SECONDS', 7 * 24 * 3600),
    adminEmail: str(env, 'ADMIN_EMAIL') ?? (prod ? undefined : 'admin@krikbuzz.live'),
    adminPassword: str(env, 'ADMIN_PASSWORD') ?? (prod ? undefined : 'admin12345'),
    sim: {
      enabled: bool(env, 'SIM_ENABLED', true),
      matchId: str(env, 'DEMO_MATCH_ID') ?? 'demo',
      intervalMs: num(env, 'SIM_INTERVAL_MS', 2500),
      oversPerInnings: num(env, 'SIM_OVERS', 20),
    },
    ws: {
      pingIntervalMs: num(env, 'WS_PING_INTERVAL_MS', 20_000),
      maxBufferedBytes: num(env, 'WS_MAX_BUFFERED_BYTES', 1_000_000),
      ringSize: num(env, 'WS_RING_SIZE', 1200),
      maxReplay: num(env, 'WS_MAX_REPLAY', 5000),
      maxPerIp: num(env, 'WS_MAX_PER_IP', 1000),
    },
    limits: {
      chatLimit: num(env, 'CHAT_RATE_LIMIT', 5),
      chatWindowMs: num(env, 'CHAT_RATE_WINDOW_MS', 10_000),
      askLimit: num(env, 'ASK_RATE_LIMIT', 12),
      askWindowMs: num(env, 'ASK_RATE_WINDOW_MS', 60_000),
      authLimit: num(env, 'AUTH_RATE_LIMIT', 20),
      authWindowMs: num(env, 'AUTH_RATE_WINDOW_MS', 60_000),
      predictLimit: num(env, 'PREDICT_RATE_LIMIT', 30),
      predictWindowMs: num(env, 'PREDICT_RATE_WINDOW_MS', 10_000),
    },
    retainGames: Math.max(1, num(env, 'RETAIN_GAMES', 2)),
    ai: {
      providers: loadProviders(env),
      commentary: bool(env, 'AI_COMMENTARY', true),
      commentaryBatch: Math.max(1, num(env, 'AI_COMMENTARY_BATCH', 6)),
      moderationTimeoutMs: num(env, 'AI_MODERATION_TIMEOUT_MS', 3000),
      askTimeoutMs: num(env, 'AI_ASK_TIMEOUT_MS', 6000),
      askPolish: bool(env, 'AI_ASK_POLISH', true),
    },
    vapid: {
      publicKey: str(env, 'VAPID_PUBLIC_KEY'),
      privateKey: str(env, 'VAPID_PRIVATE_KEY'),
      subject: str(env, 'VAPID_SUBJECT') ?? 'mailto:admin@krikbuzz.live',
    },
  };
}
