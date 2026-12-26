import type { Ball } from '../../shared/types';
import { updateCommentary } from '../services/balls';
import type { DeliveredBall } from '../services/matches';
import type { CommentaryDeps, CommentaryEngine } from './contracts';
import { buildCommentaryPrompt, COMMENTARY_SCHEMA, COMMENTARY_SYSTEM, parseCommentaryReply, type CommentaryReply } from './prompts';
import type { CommentaryContext } from './templates';
import { reasonCode, validateCommentaryLine } from './validators';

export interface CommentaryOptions {
  /** Pending balls kept in memory; beyond this the oldest keep their template line. */
  maxQueue?: number;
  /** How long the oldest pending ball waits for a fuller batch. */
  holdMs?: number;
  /** How often to look again while the LLM cannot serve (rate limited, breaker open). */
  pollMs?: number;
  /** Minimum time between the starts of two LLM calls. */
  minGapMs?: number;
  backoffBaseMs?: number;
  backoffMaxMs?: number;
  /** A ball whose batch failed this many times keeps its template line. */
  maxAttempts?: number;
  timeoutMs?: number;
  /** stop() waits at most this long for the call in flight. */
  stopGraceMs?: number;
  now?: () => number;
}

interface Pending {
  matchId: string;
  seq: number;
  ball: Ball;
  ctx: CommentaryContext;
  at: number;
  attempts: number;
}

const keyOf = (matchId: string, seq: number): string => `${matchId}:${seq}`;

/** Models sometimes wrap the whole line in quotes. */
function cleanLine(text: string): string {
  const t = text.trim();
  const quoted = t.length > 2 && ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith('\u201c') && t.endsWith('\u201d')));
  return quoted ? t.slice(1, -1).trim() : t;
}

/** Background worker that upgrades template lines with LLM lines in micro-batches; every line must pass the grounding validators. */
export class CommentaryService implements CommentaryEngine {
  private readonly cfg: CommentaryDeps['cfg'];
  private readonly db: CommentaryDeps['db'];
  private readonly llm: CommentaryDeps['llm'];
  private readonly log: CommentaryDeps['log'];
  private readonly publish: CommentaryDeps['publish'];
  private readonly opts: Required<CommentaryOptions>;

  private queue: Pending[] = [];
  private readonly keys = new Set<string>();
  private running = false;
  private stopped = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private timerDue = 0;
  private busy: Promise<void> | null = null;
  private notBefore = 0;
  private lastCallAt = 0;
  private failures = 0;
  private lastLogAt = 0;

  private batches = 0;
  private upgraded = 0;
  private templateKept = 0;
  private dropped = 0;
  private errors = 0;
  private lastError: string | null = null;
  private lastLatencyMs = 0;
  private readonly rejected: Record<string, number> = {};

  constructor(deps: CommentaryDeps, opts: CommentaryOptions = {}) {
    this.cfg = deps.cfg;
    this.db = deps.db;
    this.llm = deps.llm;
    this.log = deps.log;
    this.publish = deps.publish;
    const batch = deps.cfg.ai.commentaryBatch;
    this.opts = {
      maxQueue: opts.maxQueue ?? 40,
      holdMs: opts.holdMs ?? Math.min(Math.max(batch * deps.cfg.sim.intervalMs, 3000), 15_000),
      pollMs: opts.pollMs ?? 2000,
      minGapMs: opts.minGapMs ?? 1000,
      backoffBaseMs: opts.backoffBaseMs ?? 4000,
      backoffMaxMs: opts.backoffMaxMs ?? 60_000,
      maxAttempts: opts.maxAttempts ?? 3,
      timeoutMs: opts.timeoutMs ?? 8000,
      stopGraceMs: opts.stopGraceMs ?? 1500,
      now: opts.now ?? Date.now,
    };
  }

  private get enabled(): boolean {
    return this.cfg.ai.commentary && this.llm.enabled;
  }

  start(): void {
    if (this.running) return;
    this.stopped = false;
    if (!this.enabled) {
      this.log.info({ flag: this.cfg.ai.commentary, providers: this.llm.enabled }, 'AI commentary is off: ball lines stay deterministic');
      return;
    }
    this.running = true;
    this.log.info({ batch: this.cfg.ai.commentaryBatch, holdMs: this.opts.holdMs }, 'AI commentary worker started');
    this.wake();
  }

  async stop(): Promise<void> {
    this.running = false;
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    const inflight = this.busy;
    if (inflight) {
      await Promise.race([
        inflight.catch(() => undefined),
        new Promise<void>((resolve) => {
          const t = setTimeout(resolve, this.opts.stopGraceMs);
          t.unref?.();
        }),
      ]);
    }
    this.queue = [];
    this.keys.clear();
  }

  /** Called right after a ball commits. O(1), synchronous, never throws, never calls the LLM. */
  enqueue(d: DeliveredBall): void {
    try {
      if (!d?.ball || !d.meta) return;
      this.enqueueBall(d.ball, d.meta, d.before?.oversPerInnings);
    } catch (err) {
      this.noteError(err, 'enqueue');
    }
  }

  /** Same as enqueue() for a ball read back from storage (fans arriving after an idle spell). */
  enqueueBall(ball: Ball, meta: CommentaryContext, oversPerInnings: number = this.cfg.sim.oversPerInnings): void {
    try {
      if (this.stopped || !this.enabled) return;
      if (ball.commentarySource === 'llm') return;
      const key = keyOf(ball.matchId, ball.seq);
      if (this.keys.has(key)) return;
      this.queue.push({ matchId: ball.matchId, seq: ball.seq, ball, ctx: { ...meta, oversPerInnings }, at: this.opts.now(), attempts: 0 });
      this.keys.add(key);
      while (this.queue.length > this.opts.maxQueue) this.drop(this.queue.shift()!);
      this.wake();
    } catch (err) {
      this.noteError(err, 'enqueue');
    }
  }

  stats(): Record<string, unknown> {
    return {
      enabled: this.enabled,
      running: this.running,
      queueDepth: this.queue.length,
      batches: this.batches,
      upgraded: this.upgraded,
      templateKept: this.templateKept,
      dropped: this.dropped,
      rejected: { ...this.rejected },
      errors: this.errors,
      lastError: this.lastError,
      lastLatencyMs: this.lastLatencyMs,
      providers: this.llm.stats(),
    };
  }

  // ------------------------------------------------------------------------------------------ scheduling

  /** When the next call may start: a full batch goes as soon as the gates allow, a partial one after `holdMs`. */
  private nextDue(now: number): number {
    const head = this.queue[0];
    if (!head) return Number.POSITIVE_INFINITY;
    const ready = this.queue.length >= this.cfg.ai.commentaryBatch ? now : head.at + this.opts.holdMs;
    return Math.max(ready, this.notBefore, this.lastCallAt + this.opts.minGapMs);
  }

  private wake(): void {
    if (!this.running || this.busy || this.queue.length === 0) return;
    const now = this.opts.now();
    const due = this.nextDue(now);
    if (this.timer) {
      if (due >= this.timerDue) return;
      clearTimeout(this.timer);
    }
    this.arm(due, now);
  }

  private arm(due: number, now: number): void {
    this.timerDue = due;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.tick().catch((err: unknown) => {
        this.noteError(err, 'tick');
        const t = this.opts.now();
        if (this.running) this.arm(t + this.opts.pollMs, t);
      });
    }, Math.max(0, due - now));
    this.timer.unref?.();
  }

  private async tick(): Promise<void> {
    if (!this.running || this.busy || this.queue.length === 0) return;
    const now = this.opts.now();
    const gate = Math.max(this.notBefore, this.lastCallAt + this.opts.minGapMs);
    if (now < gate) return this.arm(gate, now);
    // Rate limited, breaker open or no provider: the template lines stay and we look again shortly.
    if (!this.llm.canServe('commentary')) return this.arm(now + this.opts.pollMs, now);
    const batch = this.takeBatch(now);
    if (!batch) return this.arm(this.queue[0]!.at + this.opts.holdMs, now);

    this.lastCallAt = now;
    const run: Promise<void> = this.runBatch(batch)
      .catch((err: unknown) => this.noteError(err, 'batch'))
      .finally(() => {
        if (this.busy === run) this.busy = null;
        this.wake();
      });
    this.busy = run;
  }

  /** Up to `commentaryBatch` oldest pending balls of the oldest ball's match, in seq order. null = keep waiting. */
  private takeBatch(now: number): Pending[] | null {
    const head = this.queue[0]!;
    const size = this.cfg.ai.commentaryBatch;
    const seen = new Set<number>();
    const same: Pending[] = [];
    for (const p of this.queue) {
      if (p.matchId !== head.matchId || seen.has(p.seq)) continue;
      seen.add(p.seq);
      same.push(p);
    }
    if (same.length < size && now - head.at < this.opts.holdMs) return null;
    const picked = same.slice(0, size);
    const taken = new Set(picked);
    this.queue = this.queue.filter((p) => !taken.has(p));
    for (const p of picked) this.keys.delete(keyOf(p.matchId, p.seq));
    return picked.sort((a, b) => a.seq - b.seq);
  }

  // ------------------------------------------------------------------------------------------ one LLM call

  private async runBatch(items: Pending[]): Promise<void> {
    const matchId = items[0]!.matchId;
    this.batches++;
    let reply: CommentaryReply;
    try {
      const res = await this.llm.completeJson<CommentaryReply>(
        {
          task: 'commentary',
          system: COMMENTARY_SYSTEM,
          user: buildCommentaryPrompt(items),
          json: { name: 'commentary', schema: COMMENTARY_SCHEMA },
          maxTokens: 1536,
          temperature: 0.5,
          timeoutMs: this.opts.timeoutMs,
        },
        parseCommentaryReply,
      );
      reply = res.value;
      this.lastLatencyMs = res.meta.latencyMs;
    } catch (err) {
      this.onCallFailed(items, err);
      return;
    }
    if (!this.running) return;
    this.failures = 0;
    this.notBefore = 0;

    const bySeq = new Map<number, string>();
    for (const l of reply.lines) if (!bySeq.has(l.seq)) bySeq.set(l.seq, l.text);
    const accepted: Array<{ seq: number; text: string }> = [];
    for (const it of items) {
      const raw = bySeq.get(it.seq);
      if (raw === undefined) {
        this.keep('missing_line');
        continue;
      }
      const text = cleanLine(raw);
      const verdict = validateCommentaryLine(it.ball, it.ctx, text);
      if (!verdict.ok) {
        this.keep(reasonCode(verdict.reason));
        this.log.debug({ matchId, seq: it.seq, reason: verdict.reason, text }, 'AI commentary line rejected, template kept');
        continue;
      }
      accepted.push({ seq: it.seq, text });
    }
    if (accepted.length === 0) return;

    try {
      await updateCommentary(this.db, matchId, accepted);
    } catch (err) {
      this.templateKept += accepted.length;
      this.noteError(err, 'persist');
      return;
    }
    this.upgraded += accepted.length;
    for (const a of accepted) {
      if (!this.running) return;
      try {
        await this.publish(matchId, { type: 'commentary', matchId, seq: a.seq, text: a.text, source: 'llm' });
      } catch (err) {
        this.noteError(err, 'publish');
      }
    }
  }

  /** Back off exponentially and keep the balls for another try, unless they have used up their attempts. */
  private onCallFailed(items: Pending[], err: unknown): void {
    this.failures++;
    this.noteError(err, 'llm');
    const wait = Math.min(this.opts.backoffMaxMs, this.opts.backoffBaseMs * 2 ** (this.failures - 1));
    this.notBefore = this.opts.now() + wait;
    const retry: Pending[] = [];
    for (const it of items) {
      it.attempts++;
      if (it.attempts >= this.opts.maxAttempts) this.keep('gave_up');
      else retry.push(it);
    }
    if (!this.running) return;
    this.queue = [...retry, ...this.queue];
    for (const it of retry) this.keys.add(keyOf(it.matchId, it.seq));
    while (this.queue.length > this.opts.maxQueue) this.drop(this.queue.shift()!);
  }

  // ------------------------------------------------------------------------------------------ bookkeeping

  private keep(code: string): void {
    this.templateKept++;
    this.rejected[code] = (this.rejected[code] ?? 0) + 1;
  }

  private drop(p: Pending): void {
    this.keys.delete(keyOf(p.matchId, p.seq));
    this.dropped++;
    this.templateKept++;
  }

  private noteError(err: unknown, where: string): void {
    const msg = err instanceof Error ? err.message : String(err);
    this.errors++;
    this.lastError = `${where}: ${msg}`.slice(0, 200);
    const now = this.opts.now();
    if (now - this.lastLogAt > 30_000) {
      this.lastLogAt = now;
      this.log.warn({ where, err: msg }, 'AI commentary error, template lines stay');
    }
  }
}
