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
  /** Request field that carries the output limit. Default 'max_tokens'; Groq and Cloudflare document 'max_completion_tokens'. */
  maxTokensParam?: 'max_tokens' | 'max_completion_tokens';
  /** Tokens added to every output limit: hidden reasoning tokens (Gemini thinking, gpt-oss, Gemma) count against it. Default 0. */
  tokenHeadroom?: number;
}

export interface Config {
  env: 'development' | 'production' | 'test';
  instanceId: string;
  port: number;
  host: string;
  logLevel: string;
  trustProxy: false | number;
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
    /** Chat messages accepted per match per chatRoomWindowMs, across all fans (0 turns the room cap off). */
    chatRoomLimit: number;
    chatRoomWindowMs: number;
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
  const text = readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
  for (const raw of text.split(/\r?\n/)) {
    let line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    if (line.startsWith('export ')) line = line.slice(7).trim();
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

interface NumRange {
  min?: number;
  max?: number;
  int?: boolean;
}

function num(env: NodeJS.ProcessEnv, key: string, def: number, range: NumRange = {}): number {
  const v = str(env, key);
  if (v === undefined) return def;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new Error(`Environment variable ${key} must be a number, got "${v}"`);
  const { min, max, int } = range;
  if ((int && !Number.isInteger(n)) || (min !== undefined && n < min) || (max !== undefined && n > max)) {
    const bound = min !== undefined && max !== undefined ? ` between ${min} and ${max}` : min !== undefined ? ` of at least ${min}` : max !== undefined ? ` of at most ${max}` : '';
    throw new Error(`Environment variable ${key} must be ${int ? 'a whole number' : 'a number'}${bound}, got "${v}"`);
  }
  return n;
}

function bool(env: NodeJS.ProcessEnv, key: string, def: boolean): boolean {
  const v = str(env, key);
  if (v === undefined) return def;
  const l = v.toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(l)) return true;
  if (['0', 'false', 'no', 'off'].includes(l)) return false;
  throw new Error(`Environment variable ${key} must be true or false (also 1/0, yes/no, on/off), got "${v}"`);
}

function json(env: NodeJS.ProcessEnv, key: string): Record<string, unknown> {
  const v = str(env, key);
  if (!v) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(v);
  } catch {
    throw new Error(`Environment variable ${key} must be valid JSON`);
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error(`Environment variable ${key} must be a JSON object`);
  return parsed as Record<string, unknown>;
}

function models(env: NodeJS.ProcessEnv, key: string, defaults: string[]): string[] {
  const v = str(env, key);
  const list = v ? v.split(',').map((s) => s.trim()).filter(Boolean) : [];
  return list.length > 0 ? list : defaults;
}

const JSON_MODES: ReadonlyArray<AiProviderConfig['jsonMode']> = ['json_schema', 'json_object', 'none'];

function jsonMode(env: NodeJS.ProcessEnv, key: string, def: AiProviderConfig['jsonMode']): AiProviderConfig['jsonMode'] {
  const v = str(env, key);
  if (v === undefined) return def;
  if (!(JSON_MODES as readonly string[]).includes(v)) throw new Error(`Environment variable ${key} must be one of ${JSON_MODES.join(', ')}, got "${v}"`);
  return v as AiProviderConfig['jsonMode'];
}

const RPM: NumRange = { min: 0 };
const CONCURRENCY: NumRange = { min: 1, int: true };
const HEADROOM: NumRange = { min: 0, int: true };
const LIMIT: NumRange = { min: 0, int: true };
const WINDOW_MS: NumRange = { min: 1 };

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
      // Free-tier ids per ai.google.dev pricing, 2026-12-26. gemini-3.1-flash-lite is deprecated (shuts down 2027-05-07).
      models: models(env, 'GEMINI_MODEL', ['gemini-3.5-flash-lite', 'gemini-3.6-flash', 'gemini-helium']),
      rpm: num(env, 'GEMINI_RPM', 12, RPM),
      maxConcurrent: num(env, 'GEMINI_CONCURRENCY', 3, CONCURRENCY),
      jsonMode: jsonMode(env, 'GEMINI_JSON_MODE', 'json_schema'),
      extraBody: { reasoning_effort: 'low', ...json(env, 'GEMINI_EXTRA_BODY') },
      headers: {},
      allowUserText: bool(env, 'GEMINI_ALLOW_USER_TEXT', true),
      tokenHeadroom: num(env, 'GEMINI_TOKEN_HEADROOM', 1024, HEADROOM),
    });
  }
  const groq = str(env, 'GROQ_API_KEY');
  if (groq) {
    out.push({
      id: 'groq',
      baseUrl: str(env, 'GROQ_BASE_URL') ?? 'https://api.groq.com/openai/v1',
      apiKey: groq,
      models: models(env, 'GROQ_MODEL', ['openai/gpt-oss-20b', 'openai/gpt-oss-120b', 'qwen/qwen3.8-27b']),
      rpm: num(env, 'GROQ_RPM', 9, RPM),
      maxConcurrent: num(env, 'GROQ_CONCURRENCY', 3, CONCURRENCY),
      jsonMode: jsonMode(env, 'GROQ_JSON_MODE', 'json_object'),
      extraBody: { reasoning_effort: 'low', ...json(env, 'GROQ_EXTRA_BODY') },
      headers: {},
      allowUserText: bool(env, 'GROQ_ALLOW_USER_TEXT', true),
      maxTokensParam: 'max_completion_tokens',
      tokenHeadroom: num(env, 'GROQ_TOKEN_HEADROOM', 512, HEADROOM),
    });
  }
  const cfToken = str(env, 'CLOUDFLARE_API_TOKEN');
  const cfAccount = str(env, 'CLOUDFLARE_ACCOUNT_ID');
  if (cfToken && cfAccount) {
    out.push({
      id: 'cloudflare',
      baseUrl: `https://api.cloudflare.com/client/v4/accounts/${cfAccount}/ai/v1`,
      apiKey: cfToken,
      // @cf/meta/llama-3.1-8b-instruct-fp8-fast is gone from the catalog (model page 404, 2026-12-26).
      models: models(env, 'CLOUDFLARE_MODEL', ['@cf/google/gemma-4-26b-a4b-it', '@cf/openai/gpt-oss-20b', '@cf/meta/llama-3.3-70b-instruct-fp8-fast']),
      rpm: num(env, 'CLOUDFLARE_RPM', 60, RPM),
      maxConcurrent: num(env, 'CLOUDFLARE_CONCURRENCY', 4, CONCURRENCY),
      // Workers AI documents JSON mode only for a few legacy models and with its own schema shape: the prompt asks for JSON instead.
      jsonMode: jsonMode(env, 'CLOUDFLARE_JSON_MODE', 'none'),
      extraBody: json(env, 'CLOUDFLARE_EXTRA_BODY'),
      headers: {},
      allowUserText: bool(env, 'CLOUDFLARE_ALLOW_USER_TEXT', true),
      maxTokensParam: 'max_completion_tokens',
      tokenHeadroom: num(env, 'CLOUDFLARE_TOKEN_HEADROOM', 512, HEADROOM),
    });
  }
  const openrouter = str(env, 'OPENROUTER_API_KEY');
  if (openrouter) {
    out.push({
      id: 'openrouter',
      baseUrl: str(env, 'OPENROUTER_BASE_URL') ?? 'https://openrouter.ai/api/v1',
      apiKey: openrouter,
      // Free ids from openrouter.ai/api/v1/models, 2026-12-26; openrouter/free is the router that picks any free model.
      models: models(env, 'OPENROUTER_MODEL', ['google/gemma-4-26b-a4b-it:free', 'google/gemma-4-31b-it:free', 'openrouter/free']),
      rpm: num(env, 'OPENROUTER_RPM', 15, RPM),
      maxConcurrent: num(env, 'OPENROUTER_CONCURRENCY', 2, CONCURRENCY),
      jsonMode: jsonMode(env, 'OPENROUTER_JSON_MODE', 'json_object'),
      extraBody: { provider: { require_parameters: true }, ...json(env, 'OPENROUTER_EXTRA_BODY') },
      // The first request with a new HTTP-Referer creates a public app listing unless it is hidden.
      headers: { 'HTTP-Referer': str(env, 'PUBLIC_URL') ?? 'https://krikbuzz.live', 'X-OpenRouter-Title': 'Krikbuzz Live', 'X-OpenRouter-App-Visibility': 'hidden' },
      allowUserText: bool(env, 'OPENROUTER_ALLOW_USER_TEXT', false),
      tokenHeadroom: num(env, 'OPENROUTER_TOKEN_HEADROOM', 1024, HEADROOM),
    });
  }
  const compatKey = str(env, 'OPENAI_COMPAT_API_KEY') ?? str(env, 'OPENAI_API_KEY');
  const compatUrl = str(env, 'OPENAI_COMPAT_BASE_URL') ?? (str(env, 'OPENAI_API_KEY') ? 'https://api.openai.com/v1' : undefined);
  if (compatUrl) {
    out.push({
      id: 'custom',
      baseUrl: compatUrl,
      apiKey: compatKey ?? 'none',
      // gpt-4o-mini is deprecated (shuts down 2027-01-14, successor gpt-6-luna): set OPENAI_COMPAT_MODEL for anything longer-lived.
      models: models(env, 'OPENAI_COMPAT_MODEL', [str(env, 'OPENAI_MODEL') ?? 'gpt-4o-mini']),
      rpm: num(env, 'OPENAI_COMPAT_RPM', 30, RPM),
      maxConcurrent: num(env, 'OPENAI_COMPAT_CONCURRENCY', 4, CONCURRENCY),
      jsonMode: jsonMode(env, 'OPENAI_COMPAT_JSON_MODE', 'json_object'),
      extraBody: json(env, 'OPENAI_COMPAT_EXTRA_BODY'),
      headers: {},
      allowUserText: bool(env, 'OPENAI_COMPAT_ALLOW_USER_TEXT', true),
      tokenHeadroom: num(env, 'OPENAI_COMPAT_TOKEN_HEADROOM', 0, HEADROOM),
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
  const nodeEnvRaw = str(env, 'NODE_ENV') ?? 'development';
  // An unknown value ("staging") must not silently get the development defaults (a known admin password).
  if (!['development', 'production', 'test'].includes(nodeEnvRaw)) {
    throw new Error(`Environment variable NODE_ENV must be development, production or test, got "${nodeEnvRaw}"`);
  }
  const nodeEnv = nodeEnvRaw as Config['env'];
  const databaseUrl = str(env, 'DATABASE_URL');
  const prod = nodeEnv === 'production';
  const secret = str(env, 'JWT_SECRET');
  if (prod && secret && secret.length < 32) throw new Error('JWT_SECRET needs at least 32 characters');
  const adminEmail = str(env, 'ADMIN_EMAIL');
  const adminPassword = str(env, 'ADMIN_PASSWORD');
  if (prod && Boolean(adminEmail) !== Boolean(adminPassword)) throw new Error('Set ADMIN_EMAIL and ADMIN_PASSWORD together (or neither): an admin account needs both');
  if (prod && adminPassword && adminPassword.length < 8) throw new Error('ADMIN_PASSWORD needs at least 8 characters');
  const proxy = str(env, 'TRUST_PROXY')?.toLowerCase();
  const hops = proxy && /^\d+$/.test(proxy) ? num(env, 'TRUST_PROXY', 0, { min: 0, max: 16, int: true })
    : Number(bool(env, 'TRUST_PROXY', false));
  const corsRaw = str(env, 'CORS_ORIGINS') ?? '*';
  return {
    env: nodeEnv,
    instanceId: str(env, 'INSTANCE_ID') ?? `${process.pid}-${randomUUID().slice(0, 8)}`,
    port: num(env, 'PORT', 8080, { min: 0, max: 65535, int: true }),
    host: str(env, 'HOST') ?? (nodeEnv === 'development' ? '127.0.0.1' : '0.0.0.0'),
    logLevel: str(env, 'LOG_LEVEL') ?? (nodeEnv === 'test' ? 'silent' : 'info'),
    trustProxy: hops || false,
    publicDir: resolve(process.cwd(), str(env, 'PUBLIC_DIR') ?? 'dist/web'),
    corsOrigins: corsRaw === '*' ? '*' : corsRaw.split(',').map((s) => s.trim()).filter(Boolean),
    databaseUrl,
    databaseSsl: bool(env, 'DATABASE_SSL', databaseUrl ? /sslmode=require|ssl=true/.test(databaseUrl) : false),
    pgliteDir: databaseUrl ? undefined : nodeEnv === 'test' ? undefined : resolve(process.cwd(), str(env, 'PGLITE_DIR') ?? '.data/pg'),
    dbPoolMax: num(env, 'DB_POOL_MAX', 10, { min: 1, int: true }),
    redisUrl: str(env, 'REDIS_URL'),
    jwtSecret: secret,
    jwtTtlSeconds: num(env, 'JWT_TTL_SECONDS', 7 * 24 * 3600, { min: 1, int: true }),
    adminEmail: adminEmail ?? (prod ? undefined : 'admin@krikbuzz.live'),
    adminPassword: adminPassword ?? (prod ? undefined : 'admin12345'),
    sim: {
      enabled: bool(env, 'SIM_ENABLED', true),
      matchId: str(env, 'DEMO_MATCH_ID') ?? 'demo',
      intervalMs: num(env, 'SIM_INTERVAL_MS', 2500, { min: 1 }),
      oversPerInnings: num(env, 'SIM_OVERS', 20, { min: 1, max: 100, int: true }),
    },
    ws: {
      pingIntervalMs: num(env, 'WS_PING_INTERVAL_MS', 20_000, { min: 1 }),
      maxBufferedBytes: num(env, 'WS_MAX_BUFFERED_BYTES', 1_000_000, { min: 1 }),
      ringSize: num(env, 'WS_RING_SIZE', 1200, { min: 1, int: true }),
      maxReplay: num(env, 'WS_MAX_REPLAY', 5000, { min: 1, int: true }),
      maxPerIp: num(env, 'WS_MAX_PER_IP', 1000, { min: 1, int: true }),
    },
    limits: {
      chatLimit: num(env, 'CHAT_RATE_LIMIT', 5, LIMIT),
      chatWindowMs: num(env, 'CHAT_RATE_WINDOW_MS', 10_000, WINDOW_MS),
      chatRoomLimit: num(env, 'CHAT_ROOM_RATE_LIMIT', 200, LIMIT),
      chatRoomWindowMs: num(env, 'CHAT_ROOM_RATE_WINDOW_MS', 10_000, WINDOW_MS),
      askLimit: num(env, 'ASK_RATE_LIMIT', 60, LIMIT),
      askWindowMs: num(env, 'ASK_RATE_WINDOW_MS', 60_000, WINDOW_MS),
      authLimit: num(env, 'AUTH_RATE_LIMIT', 120, LIMIT),
      authWindowMs: num(env, 'AUTH_RATE_WINDOW_MS', 60_000, WINDOW_MS),
      predictLimit: num(env, 'PREDICT_RATE_LIMIT', 30, LIMIT),
      predictWindowMs: num(env, 'PREDICT_RATE_WINDOW_MS', 10_000, WINDOW_MS),
    },
    retainGames: Math.max(1, num(env, 'RETAIN_GAMES', 2, { int: true })),
    ai: {
      providers: loadProviders(env),
      commentary: bool(env, 'AI_COMMENTARY', true),
      commentaryBatch: Math.max(1, num(env, 'AI_COMMENTARY_BATCH', 6, { int: true })),
      moderationTimeoutMs: num(env, 'AI_MODERATION_TIMEOUT_MS', 3000, { min: 1 }),
      askTimeoutMs: num(env, 'AI_ASK_TIMEOUT_MS', 6000, { min: 1 }),
      askPolish: bool(env, 'AI_ASK_POLISH', true),
    },
    vapid: {
      publicKey: str(env, 'VAPID_PUBLIC_KEY'),
      privateKey: str(env, 'VAPID_PRIVATE_KEY'),
      subject: str(env, 'VAPID_SUBJECT') ?? 'mailto:admin@krikbuzz.live',
    },
  };
}
