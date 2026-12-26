import type { AiProviderConfig } from '../config';
import type { Logger } from '../logger';

export type LlmTask = 'moderation' | 'ask' | 'commentary' | 'summary';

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
}

/** Fraction of each provider's per-minute budget that background work (commentary) may not touch. */
const INTERACTIVE_RESERVE = 0.4;

export function stripReasoning(text: string): string {
  return text.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
}

/** Pulls the first complete JSON value out of an LLM reply (handles code fences and chatter around it). */
export function extractJson(text: string): unknown | undefined {
  const cleaned = stripReasoning(text).replace(/```(?:json)?/gi, '').trim();
  try {
    return JSON.parse(cleaned);
  } catch {
    // fall through to scanning
  }
  for (let start = 0; start < cleaned.length; start++) {
    const open = cleaned[start];
    if (open !== '{' && open !== '[') continue;
    const close = open === '{' ? '}' : ']';
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = start; i < cleaned.length; i++) {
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

/**
 * Talks to any number of OpenAI-compatible providers (Gemini, Groq, OpenRouter, Cloudflare, OpenAI, Ollama...).
 * Each provider has a per-minute token bucket, a concurrency cap and a circuit breaker, so a rate-limited or broken
 * provider is skipped instead of slowing the app down. Callers always have a deterministic fallback: this class
 * throws LlmUnavailableError instead of ever blocking the live feed.
 */
export class LlmRouter {
  private readonly states: ProviderState[];

  constructor(
    providers: AiProviderConfig[],
    private readonly log: Logger,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly now: () => number = Date.now,
  ) {
    this.states = providers.map((cfg) => ({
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
    }));
  }

  get enabled(): boolean {
    return this.states.length > 0;
  }

  private refill(s: ProviderState): void {
    const now = this.now();
    s.tokens = Math.min(s.cfg.rpm, s.tokens + ((now - s.refilledAt) / 60_000) * s.cfg.rpm);
    s.refilledAt = now;
  }

  private usable(s: ProviderState, task: LlmTask, userText: boolean | undefined, consume: boolean): boolean {
    if (userText && !s.cfg.allowUserText) return false;
    if (this.now() < s.openUntil) return false;
    if (s.inflight >= s.cfg.maxConcurrent) return false;
    this.refill(s);
    // Background commentary must leave part of the per-minute budget free for moderation, Q&A and summaries.
    const reserve = task === 'commentary' ? s.cfg.rpm * INTERACTIVE_RESERVE : 0;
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
        model: s.cfg.models[s.modelIdx] ?? '',
        available: this.now() >= s.openUntil,
        tokens: Math.floor(s.tokens),
        inflight: s.inflight,
        ok: s.ok,
        errors: s.errors,
        rateLimited: s.rateLimited,
        avgLatencyMs: s.ok ? Math.round(s.totalLatencyMs / s.ok) : 0,
        openForMs: Math.max(0, s.openUntil - this.now()),
        lastError: s.lastError,
      };
    });
  }

  async complete(req: LlmRequest): Promise<LlmResult> {
    const deadline = this.now() + (req.timeoutMs ?? 8000);
    let lastErr: unknown;
    for (const s of this.states) {
      if (this.now() >= deadline) break;
      if (!this.usable(s, req.task, req.userText, true)) continue;
      try {
        return await this.call(s, req, Math.max(deadline - this.now(), 300));
      } catch (err) {
        lastErr = err;
      }
    }
    throw lastErr instanceof LlmUnavailableError || !lastErr ? new LlmUnavailableError() : new LlmUnavailableError((lastErr as Error).message);
  }

  /** complete() + parse + validate. A reply that does not validate counts as a failure of that provider. */
  async completeJson<T>(req: LlmRequest, validate: (value: unknown) => T | undefined): Promise<{ value: T; meta: Omit<LlmResult, 'text'> }> {
    const res = await this.complete({ ...req, json: req.json ?? true });
    const parsed = extractJson(res.text);
    const value = parsed === undefined ? undefined : validate(parsed);
    if (value === undefined) {
      const s = this.states.find((x) => x.cfg.id === res.provider);
      if (s) s.lastError = 'unparseable or invalid JSON reply';
      throw new LlmUnavailableError('The model returned an invalid reply');
    }
    return { value, meta: { provider: res.provider, model: res.model, latencyMs: res.latencyMs } };
  }

  private async call(s: ProviderState, req: LlmRequest, timeoutMs: number): Promise<LlmResult> {
    const cfg = s.cfg;
    const model = cfg.models[s.modelIdx] ?? cfg.models[0]!;
    const body: Record<string, unknown> = {
      model,
      messages: [
        { role: 'system', content: req.system },
        { role: 'user', content: req.user },
      ],
      temperature: req.temperature ?? 0.2,
      max_tokens: req.maxTokens ?? 600,
      ...cfg.extraBody,
    };
    if (req.json && !s.jsonUnsupported && cfg.jsonMode !== 'none') {
      body.response_format =
        cfg.jsonMode === 'json_schema' && typeof req.json === 'object'
          ? { type: 'json_schema', json_schema: { name: req.json.name, schema: req.json.schema } }
          : { type: 'json_object' };
    }
    const started = this.now();
    s.inflight++;
    try {
      const res = await this.fetchImpl(`${cfg.baseUrl.replace(/\/$/, '')}/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cfg.apiKey}`, ...cfg.headers },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) {
        const text = await res.text().catch(() => '');
        throw this.httpError(s, res, text, req);
      }
      const data = (await res.json()) as {
        choices?: Array<{ message?: { content?: string | null }; finish_reason?: string }>;
      };
      const content = data.choices?.[0]?.message?.content;
      if (typeof content !== 'string' || content.trim() === '') throw new Error('empty completion');
      const latencyMs = this.now() - started;
      s.ok++;
      s.failures = 0;
      s.totalLatencyMs += latencyMs;
      return { text: content, provider: cfg.id, model, latencyMs };
    } catch (err) {
      const e = err as Error & { transient?: boolean };
      s.errors++;
      s.lastError = e.message.slice(0, 200);
      if (e.name === 'TimeoutError' || e.name === 'AbortError') {
        s.failures++;
        if (s.failures >= 3) this.open(s, 15_000 * s.failures);
      } else if (!('handled' in e)) {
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

  private httpError(s: ProviderState, res: Response, text: string, req: LlmRequest): Error {
    const snippet = text.replace(/\s+/g, ' ').slice(0, 200);
    const err = new Error(`HTTP ${res.status} from ${s.cfg.id}: ${snippet}`) as Error & { handled?: boolean };
    err.handled = true;
    if (res.status === 429 || res.status === 402) {
      s.rateLimited++;
      const retry = Number(res.headers.get('retry-after'));
      this.open(s, Number.isFinite(retry) && retry > 0 ? retry * 1000 : 30_000);
    } else if (res.status === 401 || res.status === 403) {
      this.log.error({ provider: s.cfg.id, status: res.status }, 'LLM provider rejected the API key');
      this.open(s, 10 * 60_000);
    } else if (res.status === 404 || (res.status === 400 && /model/i.test(snippet) && !/response_format|json/i.test(snippet))) {
      if (s.modelIdx + 1 < s.cfg.models.length) {
        s.modelIdx++;
        this.log.warn({ provider: s.cfg.id, next: s.cfg.models[s.modelIdx] }, 'model not available, trying the next candidate');
      } else this.open(s, 5 * 60_000);
    } else if (res.status === 400 && req.json && !s.jsonUnsupported && /response_format|json|schema/i.test(snippet)) {
      s.jsonUnsupported = true;
      this.log.warn({ provider: s.cfg.id }, 'provider rejected JSON mode, continuing without it');
    } else if (res.status >= 500) {
      s.failures++;
      if (s.failures >= 3) this.open(s, 20_000 * s.failures);
    }
    return err;
  }
}
