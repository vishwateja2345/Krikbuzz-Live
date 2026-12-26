import type { AskResponse } from '../../../shared/types';
import { badRequest } from '../../errors';
import type { AskDeps, AskEngine } from '../contracts';
import { TtlCache } from './cache';
import { composeAnswer, refusalText } from './compose';
import { parseQuestion } from './intents';
import { MAX_QUESTION_LENGTH, cleanQuestion, normalizeText } from './normalize';
import { planWithLlm } from './planner';
import { polishCandidate } from './polish';
import { FactsSource } from './source';
import { examples, runTool } from './tools';
import type { Facts, GameCtx, ParseOutcome, RefusalReason } from './types';
import { answerIsGrounded, verifyPolish } from './verify';

export { MAX_QUESTION_LENGTH } from './normalize';

export interface AskServiceOptions {
  now?: () => number;
  /** How long an answer to the same question about the same ball is reused. */
  answerTtlMs?: number;
  /** Answers that fell back because the LLM was unavailable are re-tried sooner. */
  degradedTtlMs?: number;
  /** How long a loaded game is reused before the database is asked whether a new ball arrived. */
  sourceTtlMs?: number;
  maxCachedAnswers?: number;
}

type Refusal = Extract<Facts, { kind: 'refusal' }>;

/** Facts that carry nothing the LLM could usefully reword. */
const PLAIN: ReadonlySet<Facts['kind']> = new Set(['refusal', 'players', 'no_balls', 'innings_not_started']);

/**
 * "Ask the match". The LLM never supplies a fact: the question is understood by rules (or, when they do not
 * recognise it, an LLM planner that can only pick a tool), the tool computes every number from the stored balls,
 * a template writes the answer, and every number is checked against the facts before anything is returned.
 */
export class AskService implements AskEngine {
  private readonly source: FactsSource;
  private readonly answers: TtlCache<AskResponse>;
  private readonly inflight = new Map<string, Promise<AskResponse>>();
  private readonly now: () => number;
  private readonly answerTtlMs: number;
  private readonly degradedTtlMs: number;

  constructor(
    private readonly deps: AskDeps,
    opts: AskServiceOptions = {},
  ) {
    this.now = opts.now ?? Date.now;
    this.source = new FactsSource(deps.db, opts.sourceTtlMs ?? 1000, this.now);
    this.answers = new TtlCache(opts.maxCachedAnswers ?? 5000, this.now);
    this.answerTtlMs = opts.answerTtlMs ?? 30_000;
    this.degradedTtlMs = opts.degradedTtlMs ?? 5000;
  }

  async ask(input: { matchId: string; question: string }): Promise<AskResponse> {
    const question = cleanQuestion(input.question);
    if (question.length === 0 || question.length > MAX_QUESTION_LENGTH) {
      throw badRequest(`Ask a question of 1 to ${MAX_QUESTION_LENGTH} characters.`, 'invalid_question');
    }
    const ctx = await this.source.get(input.matchId);
    // Capital letters only matter to the parser when they are not just the start of the sentence.
    const key = [input.matchId, ctx.lastSeq, normalizeText(question), /[A-Z]/.test(question.slice(1)) ? 'c' : ''].join('\u0000');
    const hit = this.answers.get(key);
    if (hit) return { ...hit };
    let pending = this.inflight.get(key);
    if (!pending) {
      pending = this.compute(ctx, question, key).finally(() => this.inflight.delete(key));
      this.inflight.set(key, pending);
    }
    return { ...(await pending) };
  }

  private async compute(ctx: GameCtx, question: string, key: string): Promise<AskResponse> {
    const { cfg, llm, log } = this.deps;
    const started = this.now();
    const budgetMs = cfg.ai.askTimeoutMs;
    let outcome: ParseOutcome = parseQuestion(question, { roster: ctx.roster, oversPerInnings: ctx.oversPerInnings });
    let plannedBy: AskResponse['plannedBy'] = 'rules';
    let degraded = false;

    if (outcome.kind === 'unknown') {
      plannedBy = 'none';
      outcome = { kind: 'refuse', reason: 'unsupported' };
      // With providers configured but unusable right now, the refusal is only a stop-gap: retry sooner than usual.
      degraded = llm.enabled;
      if (llm.enabled && llm.canServe('ask', true)) {
        const planned = await planWithLlm({ llm, ctx, question, timeoutMs: budgetMs, log });
        if (planned) {
          outcome = planned;
          plannedBy = 'llm';
          degraded = false;
        }
      }
    }

    let resp: AskResponse;
    if (outcome.kind !== 'plan') {
      const reason: RefusalReason = outcome.kind === 'refuse' ? outcome.reason : 'unsupported';
      resp = this.refusal(ctx, { reason, name: outcome.kind === 'refuse' ? outcome.name : undefined, candidates: outcome.kind === 'refuse' ? outcome.candidates : undefined }, plannedBy);
    } else {
      const { plan } = outcome;
      let facts: Facts | null = null;
      let answer = '';
      try {
        facts = runTool(plan, ctx);
        answer = composeAnswer(facts);
      } catch (err) {
        log.error({ intent: plan.intent, err: (err as Error).message }, 'ask tool failed; refusing');
      }
      if (!facts) {
        resp = this.refusal(ctx, { reason: 'unsupported' }, plannedBy);
      } else if (facts.kind === 'refusal') {
        resp = this.refusal(ctx, { reason: facts.reason }, plannedBy);
      } else {
        let phrasedBy: AskResponse['phrasedBy'] = 'template';
        const remaining = budgetMs - (this.now() - started);
        if (cfg.ai.askPolish && !PLAIN.has(facts.kind) && /\d/.test(answer) && answer.length <= 320 && remaining >= 800 && llm.enabled && llm.canServe('polish')) {
          const candidate = await polishCandidate({ llm, template: answer, timeoutMs: Math.min(budgetMs, remaining), log });
          if (candidate) {
            const verdict = verifyPolish(candidate, answer, facts);
            if (verdict.ok) {
              answer = candidate;
              phrasedBy = 'llm';
            } else {
              log.debug({ reason: verdict.reason }, 'ask polish rejected');
            }
          }
        }
        if (answerIsGrounded(answer, facts)) {
          resp = {
            answer,
            intent: plan.intent,
            refused: false,
            grounded: true,
            asOfSeq: ctx.lastSeq,
            plannedBy: plannedBy === 'llm' ? 'llm' : 'rules',
            phrasedBy,
            facts: facts as unknown as Record<string, unknown>,
          };
        } else {
          log.error({ intent: plan.intent, kind: facts.kind }, 'ask answer contained a number outside its facts; refusing');
          resp = this.refusal(ctx, { reason: 'unsupported' }, plannedBy);
        }
      }
    }
    log.debug({ matchId: ctx.matchId, intent: resp.intent, plannedBy: resp.plannedBy, phrasedBy: resp.phrasedBy, refused: resp.refused, ms: this.now() - started }, 'ask answered');
    this.answers.set(key, resp, degraded ? this.degradedTtlMs : this.answerTtlMs);
    return resp;
  }

  private refusal(ctx: GameCtx, o: { reason: RefusalReason; name?: string; candidates?: string[] }, plannedBy: AskResponse['plannedBy']): AskResponse {
    const facts: Refusal = {
      kind: 'refusal',
      reason: o.reason,
      name: o.name ?? null,
      candidates: o.reason === 'unknown_team' ? ctx.teams.map((c) => ctx.roster.teamName(c)) : (o.candidates ?? []),
      examples: o.reason === 'unknown_player' || o.reason === 'missing_player' ? examples(ctx) : [],
    };
    return {
      answer: refusalText(facts),
      intent: 'unanswerable',
      refused: true,
      grounded: true,
      asOfSeq: ctx.lastSeq,
      plannedBy,
      phrasedBy: 'template',
      facts: facts as unknown as Record<string, unknown>,
    };
  }
}
