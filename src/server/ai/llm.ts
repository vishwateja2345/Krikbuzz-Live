import type { AiProviderConfig } from '../config';
import type { Logger } from '../logger';

export type LlmTask = 'moderation' | 'ask' | 'commentary' | 'summary' | 'polish';

/** Nice-to-have work: it only runs on what moderation, Q&A and summaries leave of a provider's allowance. */
const SPARE_TASKS: ReadonlySet<LlmTask> = new Set<LlmTask>(['commentary', 'polish']);

export interface LlmRequest {
  task: LlmTask;
  system: string;
  user: string;
  /** Ask for JSON. A schema is used when the provider supports json_schema, otherwise plain JSON mode. */
  json?: { name: string; schema: Record<string, unknown> } | true;
  maxTokens?: number;
  temperature?: number;
  timeoutMs?: number;
  /** The prompt contains raw fan text: only providers that allow user text may see it. */
  userText?: boolean;
  /** Low-risk chat can fall back to local rules while the last tokens protect flagged messages. */
  lowRisk?: boolean;
}

export interface LlmResult {
  text: string;
  provider: string;
  model: string;
  latencyMs: number;
}

export class LlmUnavailableError extends Error {
  constructor(message = 'No LLM provider is available right now') {
    super(message);
    this.name = 'LlmUnavailableError';
  }
}

type TokenField = 'max_tokens' | 'max_completion_tokens';

interface ProviderState {
  cfg: AiProviderConfig;
  modelIdx: number;
  tokens: number;
  refilledAt: number;
  inflight: number;
  failures: number;
  openUntil: number;
  jsonUnsupported: boolean;
  ok: number;
  errors: number;
  rateLimited: number;
  totalLatencyMs: number;
  lastError: string | null;
  /** Body keys the provider refused as unsupported: never sent again. */
  dropped: Set<string>;
  tokenField: TokenField;
  triedTokenFields: Set<TokenField>;
  foldSystem: boolean;
  /** Extra output tokens, raised each time a reply was cut off before its answer. */
  tokenBoost: number;
  /** Key rejections since the last success. */
  authRejections: number;
  adaptations: string[];
  /** Models over their daily limit, until when. Daily limits are per model, so the next candidate may still answer. */
  paused: Map<string, number>;
  /** Models whose per-minute token limit is below one commentary batch: used for short requests only. */
  tooSmall: Set<string>;
  /** Request allowance per model as last reported by the provider's x-ratelimit-*-requests headers. */
  quota: Map<string, RequestQuota>;
}

interface RequestQuota {
  limit: number;
  remaining: number;
  /** Until the allowance is full again. */
  resetMs: number;
  at: number;
}

export interface ProviderStats {
  id: string;
  model: string;
  available: boolean;
  tokens: number;
  inflight: number;
  ok: number;
  errors: number;
  rateLimited: number;
  avgLatencyMs: number;
  openForMs: number;
  lastError: string | null;
  /** Request quirks learned at run time: parameters the provider refused, a folded system prompt, a raised token limit. */
  adaptations: string[];
}

/** Fraction of each provider's per-minute budget that background work (commentary) may not touch. */
const INTERACTIVE_RESERVE = 0.4;

/** Immediate retries on one provider beyond the model list: each one changes the request for good, so they cannot loop. */
const MAX_ADAPTATIONS = 8;
const TOKEN_BOOSTS = [0, 1024, 2048, 4096];
/** Share of a provider-reported request allowance that commentary leaves for Ask, moderation, catch-ups and summaries. */
const COMMENTARY_QUOTA_RESERVE = 0.4;
const DAILY_PAUSE_MS = 10 * 60_000;
const MAX_BODY_CHARS = 8000;

/** A rejection that says what it rejected ("Unsupported parameter: ...", "does not support ...", "Unknown name ..."). */
const COMPLAINT = /unsupported|not supported|isn'?t supported|not allowed|not permitted|unrecogni[sz]ed|unknown|unexpected|extra (?:inputs?|fields?)|additional propert|invalid|does(?: not|n't) support|only the default|cannot find field|use ['"`]?max_(?:completion_)?tokens/i;
const JSON_COMPLAINT = /response_format|json|schema/i;
/** The model produced bad JSON this once (Groq json_validate_failed): not a sign that JSON mode is unsupported. */
const JSON_VALIDATION = /json_validate_failed|failed to generate json/i;
const MODEL_GONE = /no such model|unknown model|invalid model|unsupported model|not a valid model|model_not_found|model_decommissioned|model.{0,100}?(?:not found|does(?: not|n't) exist|not available|unavailable|not supported|decommissioned|deprecated|retired|has been removed)/i;
/** 403s that concern one model (Workers AI paid-only or licence-gated models), not the key. */
const MODEL_ACCESS = /paid plan|not agreed|model agreement|not allowed to access this model|(?:no|not have|without) access to (?:the )?model|model.{0,100}?(?:access|permission)/i;
/** Gemini answers a missing or wrong key with HTTP 400 INVALID_ARGUMENT instead of 401. */
const API_KEY = /\bapi[ _-]?key\b|authorization header|\bbearer\b|unauthenticated|invalid credentials?/i;
const DAILY = /per[ _-]?day|daily|\bRPD\b/i;
/** Groq "Request too large for model `x` ... Limit 1000, Requested 2048". */
const GROQ_MODEL_LIMIT = /rate limit reached for model/i;
const TOO_LARGE = /request too large/i;
/** Groq "Rate limit reached for model `x`", Gemini "...PerProjectPerModel". Others (Cloudflare, OpenRouter) count the whole account. */
const PER_MODEL = /\bfor model\b|per[ _-]?model/i;
/** Gemini quota text for a model with no free quota: "limit: 0" / quotaValue "0". */
const NO_QUOTA = /\blimit:\s*0\b|"quotaValue"\s*:\s*"0"/i;

const collapse = (text: string): string => text.replace(/\s+/g, ' ').trim();
const asRecord = (v: unknown): Record<string, unknown> | undefined => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined);

/** The message of a JSON error body in any envelope: OpenAI {error}, Gemini [{error}], Cloudflare {errors:[]}, OpenRouter metadata.raw. */
function errorMessage(text: string): string | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  const root = asRecord(Array.isArray(parsed) ? parsed[0] : parsed);
  if (!root) return undefined;
  const nested = root.error ?? (Array.isArray(root.errors) ? root.errors[0] : undefined);
  const err = asRecord(nested);
  const message = typeof nested === 'string' ? nested : (err?.message ?? root.message ?? root.detail);
  if (typeof message !== 'string' || message === '') return undefined;
  const raw = asRecord(err?.metadata)?.raw;
  return collapse(typeof raw === 'string' ? `${message} ${raw}` : message);
}

/** "34s", "34.5s", "250ms", "1m30s", "2m59.56s", "5 minutes". */
function parseDurationMs(text: string): number | undefined {
  let total = 0;
  let found = false;
  for (const m of text.matchAll(/(\d+(?:\.\d+)?)\s*(milliseconds?|ms|hours?|h|minutes?|mins?|m|seconds?|secs?|s)(?![a-z])/gi)) {
    const unit = m[2]!.toLowerCase();
    const scale = unit.startsWith('milli') || unit === 'ms' ? 1 : unit.startsWith('h') ? 3_600_000 : unit.startsWith('m') ? 60_000 : 1000;
    total += Number(m[1]) * scale;
    found = true;
  }
  return found ? Math.round(total) : undefined;
}

/** What the provider asked for: Retry-After (seconds or a date), Gemini's RetryInfo "retryDelay", "try again in 7.66s", OpenRouter's X-RateLimit-Reset (epoch ms). */
function retryDelayMs(res: Response, body: string, now: number): number | undefined {
  const header = res.headers.get('retry-after');
  if (header !== null) {
    const secs = Number(header);
    if (Number.isFinite(secs) && secs > 0) return secs * 1000;
    const at = /[a-z]/i.test(header) ? Date.parse(header) : Number.NaN;
    if (at > now) return at - now;
  }
  const info = /"retryDelay"\s*:\s*"([\d.]+[a-z]*)"/i.exec(body)?.[1];
  const hint = /(?:retry|try again)(?: after| in)?\s+((?:\d+(?:\.\d+)?\s*[a-z]+\s*)+)/i.exec(body)?.[1];
  const wait = parseDurationMs(info ?? hint ?? '');
  if (wait !== undefined && wait > 0) return wait;
  const reset = Number(res.headers.get('x-ratelimit-reset'));
  if (Number.isFinite(reset) && reset > 1e11 && reset > now) return reset - now;
  return undefined;
}

/** The reply text: a string, content parts, or (Workers AI JSON mode) an already parsed object. */
function contentText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map((part) => (typeof part === 'string' ? part : typeof asRecord(part)?.text === 'string' ? (asRecord(part)!.text as string) : '')).join('');
  }
  return content && typeof content === 'object' ? JSON.stringify(content) : '';
}

/** Some models refuse the system role ("Developer instruction is not enabled", "System role not supported", "roles must alternate"). */
function rejectsSystemRole(body: string): boolean {
  if (/conversation roles must alternate/i.test(body)) return true;
  return /\b(?:system|developer)\b/i.test(body) && /\b(?:role|message|instruction|prompt)s?\b/i.test(body) && /not (?:supported|enabled|allowed|permitted)|unsupported|invalid/i.test(body);
}

export function stripReasoning(text: string): string {
  return text
    .replace(/<(think|thinking|reasoning)>[\s\S]*?<\/\1>/gi, '')
    // Some models open the reasoning block in the prompt template and only emit the closing tag.
    .replace(/^[\s\S]*<\/(?:think|thinking|reasoning)>/i, '')
    // A block that never closed was cut off by the token limit: nothing after it is an answer.
    .replace(/<(?:think|thinking|reasoning)>[\s\S]*$/i, '')
    .trim();
}

/** Upper bound on characters examined while hunting for JSON, so a hostile or runaway reply cannot burn CPU. */
const MAX_SCAN_STEPS = 400_000;

/** Pulls the first complete JSON value out of an LLM reply (handles code fences and chatter around it). */
export function extractJson(text: string): unknown | undefined {
  const cleaned = stripReasoning(text).replace(/```(?:json)?/gi, '').trim();
  try {
    return JSON.parse(cleaned);
  } catch {
    // fall through to scanning
  }
  let budget = MAX_SCAN_STEPS;
  for (let start = 0; start < cleaned.length; start++) {
    const open = cleaned[start];
    if (open !== '{' && open !== '[') continue;
    const close = open === '{' ? '}' : ']';
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = start; i < cleaned.length; i++) {
      if (--budget < 0) return undefined;
      const ch = cleaned[i]!;
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === '\\') escaped = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') inString = true;
      else if (ch === open) depth++;
      else if (ch === close) {
        depth--;
        if (depth === 0) {
          try {
            return JSON.parse(cleaned.slice(start, i + 1));
          } catch {
            break;
          }
        }
      }
    }
  }
  return undefined;
}

type Flagged = Error & { handled?: boolean; retry?: boolean };

/** State of one request while it is retried on a provider. */
interface Attempt {
  /** Groq json_validate_failed: this request goes on without JSON mode, the next one tries it again. */
  noJson: boolean;
}

/**
 * Talks to any number of OpenAI-compatible providers (Gemini, Groq, OpenRouter, Cloudflare, OpenAI, Ollama...).
 * Each provider has a per-minute token bucket, a concurrency cap and a circuit breaker, so a rate-limited or broken
 * provider is skipped instead of slowing the app down. Callers always have a deterministic fallback: this class
 * throws LlmUnavailableError instead of ever blocking the live feed. A 400 that names what it refused (a parameter,
 * the system role) changes the request for good and is retried at once.
 */
export class LlmRouter {
  private readonly states: ProviderState[];

  constructor(
    providers: AiProviderConfig[],
    private readonly log: Logger,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly now: () => number = Date.now,
  ) {
    this.states = providers.map((cfg) => {
      const tokenField: TokenField = cfg.maxTokensParam ?? 'max_tokens';
      return {
        cfg,
        modelIdx: 0,
        tokens: cfg.rpm,
        refilledAt: this.now(),
        inflight: 0,
        failures: 0,
        openUntil: 0,
        jsonUnsupported: false,
        ok: 0,
        errors: 0,
        rateLimited: 0,
        totalLatencyMs: 0,
        lastError: null,
        dropped: new Set<string>(),
        tokenField,
        triedTokenFields: new Set<TokenField>([tokenField]),
        foldSystem: false,
        tokenBoost: 0,
        authRejections: 0,
        adaptations: [],
        paused: new Map<string, number>(),
        tooSmall: new Set<string>(),
        quota: new Map<string, RequestQuota>(),
      };
    });
  }

  get enabled(): boolean {
    return this.states.length > 0;
  }

  private refill(s: ProviderState): void {
    const now = this.now();
    // A wall clock that jumps backwards must not eat tokens.
    s.tokens = Math.min(s.cfg.rpm, s.tokens + (Math.max(0, now - s.refilledAt) / 60_000) * s.cfg.rpm);
    s.refilledAt = now;
  }

  /** The first candidate that is not over its daily limit. Commentary also leaves part of a reported allowance to the fans' own requests. */
  private pickModel(s: ProviderState, task: LlmTask): string | undefined {
    const now = this.now();
    return s.cfg.models.slice(s.modelIdx).find((m) => {
      if (now < (s.paused.get(m) ?? 0)) return false;
      if (SPARE_TASKS.has(task) && s.tooSmall.has(m)) return false;
      const q = s.quota.get(m);
      if (!SPARE_TASKS.has(task) || !q) return true;
      // The allowance refills steadily, so an old reading must not block commentary for good.
      const refilled = q.resetMs > 0 ? Math.min(1, Math.max(0, now - q.at) / q.resetMs) : 1;
      return q.remaining + (q.limit - q.remaining) * refilled > q.limit * COMMENTARY_QUOTA_RESERVE;
    });
  }

  private noteQuota(s: ProviderState, model: string, headers: Headers | undefined): void {
    const read = (name: string): number => Number(headers?.get(`x-ratelimit-${name}-requests`) ?? Number.NaN);
    const limit = read('limit');
    const remaining = read('remaining');
    const resetMs = parseDurationMs(headers?.get('x-ratelimit-reset-requests') ?? '');
    if (limit > 0 && remaining >= 0 && resetMs !== undefined) s.quota.set(model, { limit, remaining, resetMs, at: this.now() });
  }

  private usable(s: ProviderState, task: LlmTask, userText: boolean | undefined, consume: boolean, lowRisk = false): boolean {
    if (userText && !s.cfg.allowUserText) return false;
    if (this.now() < s.openUntil) return false;
    if (s.inflight >= s.cfg.maxConcurrent) return false;
    if (this.pickModel(s, task) === undefined) return false;
    this.refill(s);
    // Background commentary must leave part of the per-minute budget free for moderation, Q&A and summaries.
    const reserve = SPARE_TASKS.has(task) ? s.cfg.rpm * INTERACTIVE_RESERVE
      : (task !== 'moderation' || lowRisk) && s.cfg.allowUserText && s.cfg.rpm >= 5 ? Math.ceil(s.cfg.rpm / 10) : 0;
    if (s.tokens < 1 || s.tokens - 1 < reserve) return false;
    if (consume) s.tokens -= 1;
    return true;
  }

  /** True when a request of this kind would probably be served right now (used to skip pointless work). */
  canServe(task: LlmTask, userText?: boolean): boolean {
    return this.states.some((s) => this.usable(s, task, userText, false));
  }

  stats(): ProviderStats[] {
    return this.states.map((s) => {
      this.refill(s);
      return {
        id: s.cfg.id,
        model: this.pickModel(s, 'ask') ?? s.cfg.models[s.modelIdx] ?? '',
        available: this.now() >= s.openUntil,
        tokens: Math.floor(s.tokens),
        inflight: s.inflight,
        ok: s.ok,
        errors: s.errors,
        rateLimited: s.rateLimited,
        avgLatencyMs: s.ok ? Math.round(s.totalLatencyMs / s.ok) : 0,
        openForMs: Math.max(0, s.openUntil - this.now()),
        lastError: s.lastError,
        adaptations: [...s.adaptations],
      };
    });
  }

  async complete(req: LlmRequest): Promise<LlmResult> {
    return (await this.run(req)).res;
  }

  /** complete() + parse + validate. A reply that does not validate counts as a failure of that provider and the next one is tried. */
  async completeJson<T>(req: LlmRequest, validate: (value: unknown) => T | undefined): Promise<{ value: T; meta: Omit<LlmResult, 'text'> }> {
    const { res, value } = await this.run<T>({ ...req, json: req.json ?? true }, (text) => {
      const parsed = extractJson(text);
      return parsed === undefined ? undefined : validate(parsed);
    });
    return { value: value as T, meta: { provider: res.provider, model: res.model, latencyMs: res.latencyMs } };
  }

  private async run<T>(req: LlmRequest, accept?: (text: string) => T | undefined): Promise<{ res: LlmResult; value: T | undefined }> {
    const deadline = this.now() + (req.timeoutMs ?? 8000);
    let lastErr: unknown;
    outer: for (const [idx, s] of this.states.entries()) {
      const attempt: Attempt = { noJson: false };
      // A model switch or a request change (dropped parameter, JSON mode off, bigger limit) makes an immediate retry on the same provider worthwhile.
      for (let n = 0; n < s.cfg.models.length + MAX_ADAPTATIONS; n++) {
        if (this.now() >= deadline) break outer;
        if (!this.usable(s, req.task, req.userText, true, req.lowRisk)) break;
        // Keep part of the budget for the fallback providers: a hanging first provider must not starve them.
        const remaining = deadline - this.now();
        const hasFallback = this.states.slice(idx + 1).some((o) => this.usable(o, req.task, req.userText, false, req.lowRisk));
        try {
          return await this.call(s, req, Math.max(hasFallback ? remaining * 0.6 : remaining, 300), attempt, accept);
        } catch (err) {
          lastErr = err;
          if (!(err as Flagged).retry) break;
        }
      }
    }
    throw lastErr instanceof LlmUnavailableError || !lastErr ? new LlmUnavailableError() : new LlmUnavailableError((lastErr as Error).message);
  }

  private buildBody(s: ProviderState, req: LlmRequest, model: string, attempt: Attempt): Record<string, unknown> {
    const cfg = s.cfg;
    const body: Record<string, unknown> = {
      model,
      messages: s.foldSystem
        ? [{ role: 'user', content: `${req.system}\n\n${req.user}` }]
        : [
            { role: 'system', content: req.system },
            { role: 'user', content: req.user },
          ],
      temperature: req.temperature ?? 0.2,
      [s.tokenField]: (req.maxTokens ?? 600) + (cfg.tokenHeadroom ?? 0) + s.tokenBoost,
      ...cfg.extraBody,
    };
    for (const key of s.dropped) delete body[key];
    if (req.json && !s.jsonUnsupported && !attempt.noJson && cfg.jsonMode !== 'none') {
      body.response_format =
        cfg.jsonMode === 'json_schema' && typeof req.json === 'object'
          ? { type: 'json_schema', json_schema: { name: req.json.name, schema: req.json.schema } }
          : { type: 'json_object' };
    }
    return body;
  }

  private async call<T>(
    s: ProviderState,
    req: LlmRequest,
    timeoutMs: number,
    attempt: Attempt,
    accept?: (text: string) => T | undefined,
  ): Promise<{ res: LlmResult; value: T | undefined }> {
    const cfg = s.cfg;
    const model = this.pickModel(s, req.task) ?? cfg.models[s.modelIdx] ?? cfg.models[0]!;
    const body = this.buildBody(s, req, model, attempt);
    const started = this.now();
    s.inflight++;
    try {
      const res = await this.fetchImpl(`${cfg.baseUrl.replace(/\/$/, '')}/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cfg.apiKey}`, ...cfg.headers },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
      this.noteQuota(s, model, res.headers);
      if (!res.ok) {
        const text = await res.text().catch(() => '');
        throw this.httpError(s, res, text, req, attempt, model);
      }
      const data = (await res.json()) as {
        choices?: Array<{ message?: { content?: unknown }; finish_reason?: string }>;
      };
      const choice = data.choices?.[0];
      const content = contentText(choice?.message?.content);
      const cutOff = choice?.finish_reason === 'length';
      if (content.trim() === '') throw this.badReply(s, 'empty completion', cutOff);
      const value = accept ? accept(content) : undefined;
      if (accept && value === undefined) throw this.badReply(s, 'The model returned an invalid reply', cutOff);
      const latencyMs = this.now() - started;
      s.ok++;
      s.failures = 0;
      s.authRejections = 0;
      s.totalLatencyMs += latencyMs;
      return { res: { text: content, provider: cfg.id, model, latencyMs }, value };
    } catch (err) {
      const e = (err instanceof Error ? err : new Error(String(err))) as Flagged;
      s.errors++;
      s.lastError = e.message.slice(0, 200);
      // httpError() and badReply() already did the accounting for what they raised; everything else (network, timeout, bad body) counts here.
      if (!e.handled) {
        s.failures++;
        if (s.failures >= 3) this.open(s, 15_000 * s.failures);
      }
      this.log.debug({ provider: cfg.id, model, err: e.message.slice(0, 160) }, 'llm call failed');
      throw e;
    } finally {
      s.inflight--;
    }
  }

  private open(s: ProviderState, ms: number): void {
    s.openUntil = this.now() + Math.min(ms, 10 * 60_000);
  }

  private adapt(s: ProviderState, note: string): void {
    if (!s.adaptations.includes(note)) s.adaptations.push(note);
    this.log.warn({ provider: s.cfg.id, change: note }, 'LLM provider quirk found, adapting the request');
  }

  /** A brand-new Gemini key can answer 401 UNAUTHENTICATED for up to a minute: the first rejection of a key that never worked pauses only briefly. */
  private reject(s: ProviderState, status: number, maybeNew = false): void {
    const brief = maybeNew && s.ok === 0 && s.authRejections === 0;
    s.authRejections++;
    this.log.error({ provider: s.cfg.id, status }, 'LLM provider rejected the API key');
    this.open(s, brief ? 60_000 : 10 * 60_000);
  }

  private skipModel(s: ProviderState, err: Flagged, why: string, model: string): void {
    // Standing in for a paused model: drop only the stand-in, the preferred model comes back later.
    if (model !== s.cfg.models[s.modelIdx]) {
      s.paused.set(model, Number.POSITIVE_INFINITY);
      err.retry = this.pickModel(s, 'ask') !== undefined;
      return;
    }
    if (s.modelIdx + 1 < s.cfg.models.length) {
      s.modelIdx++;
      err.retry = true;
      this.log.warn({ provider: s.cfg.id, next: s.cfg.models[s.modelIdx], why }, 'model not available, trying the next candidate');
    } else this.open(s, 5 * 60_000);
  }

  /** A reply without a usable answer. If the token limit cut it off (hidden reasoning ate it), raising the limit and asking again at once is worth it. */
  private badReply(s: ProviderState, what: string, cutOff: boolean): Error {
    const err: Flagged = new Error(what);
    const next = TOKEN_BOOSTS.find((b) => b > s.tokenBoost);
    if (cutOff && next !== undefined) {
      s.tokenBoost = next;
      err.message = `${what} (cut off by the token limit)`;
      err.retry = true;
      err.handled = true;
      this.adapt(s, `output limit raised by ${next} tokens`);
    }
    return err;
  }

  private httpError(s: ProviderState, res: Response, text: string, req: LlmRequest, attempt: Attempt, model: string): Error {
    const message = errorMessage(text);
    // `said` is what the provider told us; `body` also holds the rest of its reply (Gemini keeps the retry delay and quota id in error.details).
    const said = (message ?? collapse(text)).slice(0, MAX_BODY_CHARS);
    const body = collapse(`${message ?? ''} ${text}`).slice(0, MAX_BODY_CHARS);
    const err: Flagged = new Error(`HTTP ${res.status} from ${s.cfg.id}: ${said.slice(0, 200)}`);
    err.handled = true;
    const status = res.status;
    if (status === 429 || status === 402) {
      s.rateLimited++;
      if (status === 429 && NO_QUOTA.test(body)) this.skipModel(s, err, 'no quota for this model', model);
      else {
        const wait = Math.max(retryDelayMs(res, body, this.now()) ?? 30_000, 1000);
        if (PER_MODEL.test(body) && TOO_LARGE.test(body) && SPARE_TASKS.has(req.task)) {
          // Waiting cannot help: a commentary batch never fits this model's per-minute tokens. Short questions still do.
          s.tooSmall.add(model);
          err.retry = this.pickModel(s, req.task) !== undefined;
        } else if (GROQ_MODEL_LIMIT.test(body) && !DAILY.test(body)) {
          // Each model has its own per-minute allowance: rest this one only, the next can answer now.
          s.paused.set(model, this.now() + wait);
          if (this.pickModel(s, req.task) !== undefined) err.retry = true;
          else if (!SPARE_TASKS.has(req.task) || this.pickModel(s, 'ask') === undefined) this.open(s, wait);
        } else if (!DAILY.test(body)) this.open(s, wait);
        else if (!PER_MODEL.test(body)) this.open(s, Math.max(wait, DAILY_PAUSE_MS));
        else {
          s.paused.set(model, this.now() + DAILY_PAUSE_MS);
          const next = this.pickModel(s, req.task);
          if (next !== undefined) {
            err.retry = true;
            this.log.warn({ provider: s.cfg.id, model, next }, 'daily limit reached, using the next model');
          } else if (!SPARE_TASKS.has(req.task) || this.pickModel(s, 'ask') === undefined) this.open(s, Math.max(wait, DAILY_PAUSE_MS));
        }
      }
    } else if (status === 401) {
      this.reject(s, status, /UNAUTHENTICATED/.test(body));
    } else if (status === 403) {
      if (MODEL_ACCESS.test(said)) this.skipModel(s, err, 'no access to this model', model);
      else this.reject(s, status);
    } else if (status === 404 || status === 410) {
      this.skipModel(s, err, status === 410 ? 'model retired' : 'model not found', model);
    } else if (status === 400 || status === 422) {
      this.clientError(s, err, said, req, attempt, model);
    } else if (status >= 500) {
      s.failures++;
      if (s.failures >= 3) this.open(s, 20_000 * s.failures);
    }
    return err;
  }

  /** Works out which part of the request a 400/422 rejected, changes it (for good, or for this request only) and flags the error for an immediate retry. */
  private clientError(s: ProviderState, err: Flagged, said: string, req: LlmRequest, attempt: Attempt, model: string): void {
    if (!s.foldSystem && rejectsSystemRole(said)) {
      s.foldSystem = true;
      err.retry = true;
      this.adapt(s, 'system prompt folded into the user message');
    } else if (this.dropComplaints(s, said)) {
      err.retry = true;
    } else if (req.json && !s.jsonUnsupported && !attempt.noJson && JSON_COMPLAINT.test(said)) {
      err.retry = true;
      if (JSON_VALIDATION.test(said)) {
        attempt.noJson = true;
        this.log.debug({ provider: s.cfg.id }, 'the model failed to produce valid JSON, retrying this request without JSON mode');
      } else {
        s.jsonUnsupported = true;
        this.adapt(s, 'JSON mode off');
      }
    } else if (API_KEY.test(said)) {
      this.reject(s, 400, true);
    } else if (MODEL_GONE.test(said)) {
      this.skipModel(s, err, 'model rejected', model);
    }
  }

  /** "Unsupported parameter: 'max_tokens' ... Use 'max_completion_tokens'", "'temperature' does not support 0.2": stop sending what the provider refuses. */
  private dropComplaints(s: ProviderState, said: string): boolean {
    if (!COMPLAINT.test(said)) return false;
    const mentions = (key: string): boolean => new RegExp(`(?<![a-z0-9_])${key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![a-z0-9_])`, 'i').test(said);
    const notes: string[] = [];
    if (!s.dropped.has(s.tokenField) && mentions(s.tokenField)) {
      const other: TokenField = s.tokenField === 'max_tokens' ? 'max_completion_tokens' : 'max_tokens';
      if (s.triedTokenFields.has(other)) {
        s.dropped.add(s.tokenField);
        notes.push(`${s.tokenField} not sent`);
      } else {
        s.tokenField = other;
        s.triedTokenFields.add(other);
        notes.push(`output limit sent as ${other}`);
      }
    }
    const scalars = Object.entries(s.cfg.extraBody).filter(([, v]) => v === null || typeof v !== 'object').map(([k]) => k);
    for (const key of new Set(['temperature', 'top_p', ...scalars])) {
      if (s.dropped.has(key)) continue;
      // Gemini names the feature, not the field: "thinking level ... not supported".
      if (mentions(key) || (key === 'reasoning_effort' && /thinking|reasoning/i.test(said))) {
        s.dropped.add(key);
        notes.push(`${key} not sent`);
      }
    }
    for (const note of notes) this.adapt(s, note);
    return notes.length > 0;
  }
}
