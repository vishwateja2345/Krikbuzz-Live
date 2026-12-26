import type { Ball, CatchUpDTO } from '../../shared/types';
import { buildInnings } from '../../shared/scoreboard';
import { dismissalText, runRate } from '../../shared/cricket';
import { TEAM_BY_CODE } from '../../shared/teams';
import type { Config } from '../config';
import type { Db } from '../db';
import type { Logger } from '../logger';
import { ballsOfGame } from '../services/balls';
import { TtlCache } from './ask/cache';
import { LlmUnavailableError, type LlmRouter } from './llm';
import { parseSummaryReply, SUMMARY_SCHEMA, SUMMARY_SYSTEM, type SummaryReply } from './prompts';
import { reasonCode, validateSummary, type SummaryFacts } from './validators';

export const CATCHUP_OVERS = 5;

export interface CatchUpDeps {
  cfg: Config;
  db: Db;
  llm: LlmRouter;
  log: Logger;
}

export interface CatchUpOptions {
  timeoutMs?: number;
  /** How long a finished catch-up is kept. Its key contains the last closed over, so it never goes stale. */
  ttlMs?: number;
  maxEntries?: number;
}

export interface CatchUpTemplate {
  headline: string;
  points: [string, string, string];
  facts: SummaryFacts;
  llmFacts: Record<string, unknown>;
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;
const numbersIn = (text: string): string[] => text.match(/\d+(?:\.\d+)?/g) ?? [];

function ordinal(n: number): string {
  const v = n % 100;
  const suffix = v >= 11 && v <= 13 ? 'th' : ({ 1: 'st', 2: 'nd', 3: 'rd' } as Record<number, string>)[n % 10] ?? 'th';
  return `${n}${suffix}`;
}

const overLabel = (from: number, to: number) => (from === to ? `over ${from}` : `overs ${from} to ${to}`);
const teamLabel = (code: string) => TEAM_BY_CODE[code]?.name ?? code;
const conceded = (b: Ball) => (b.extraType === 'bye' || b.extraType === 'legbye' ? 0 : b.total);

interface Span {
  innings: number;
  fromOver: number;
  toOver: number;
  /** All balls of the innings up to the end of toOver, oldest first. */
  upTo: Ball[];
  /** The balls of the overs fromOver..toOver. */
  balls: Ball[];
}

/** Up to the last `count` closed overs of the innings the game is in; null when none has closed yet. */
export function closedSpan(gameBalls: Ball[], oversPerInnings: number, count = CATCHUP_OVERS): Span | null {
  const innings = gameBalls.at(-1)?.innings;
  if (innings === undefined) return null;
  const own = gameBalls.filter((b) => b.innings === innings);
  const closed = (buildInnings(own, oversPerInnings)?.overLines ?? []).filter((o) => o.closed && o.legalBalls > 0).slice(-count);
  if (closed.length === 0) return null;
  const first = closed[0]!.over;
  const last = closed[closed.length - 1]!.over;
  return {
    innings,
    fromOver: first + 1,
    toOver: last + 1,
    upTo: own.filter((b) => b.over <= last),
    balls: own.filter((b) => b.over >= first && b.over <= last),
  };
}

/** Headline and exactly three points computed from the stored deliveries: the fallback for, and the only facts of, an LLM rewrite. */
export function buildCatchUpTemplate(span: Span): CatchUpTemplate {
  const { balls, upTo } = span;
  const batting = teamLabel(balls[0]!.battingTeam);
  const label = overLabel(span.fromOver, span.toOver);
  const runs = balls.reduce((n, b) => n + b.total, 0);
  const legal = balls.filter((b) => b.legal).length;
  const wickets = balls.filter((b) => b.wicket).length;
  const rate = runRate(runs, legal).toFixed(1);
  const names = new Set<string>();

  const headline = `${batting} made ${runs}/${wickets} in ${label}`;
  const p1 = `${batting} added ${plural(runs, 'run')} and lost ${plural(wickets, 'wicket')} in ${label}, scoring at ${rate} an over`;

  const inningsRuns = (name: string) => upTo.filter((b) => b.batter === name).reduce((n, b) => n + b.runs, 0);
  const out = balls.filter((b) => b.wicket && b.dismissal);
  let p2: string;
  if (out.length > 0) {
    // The key wicket is the dismissed batter with the biggest innings; the latest one wins a tie.
    const key = out.reduce((best, b) => (inningsRuns(b.dismissal!.playerOut) >= inningsRuns(best.dismissal!.playerOut) ? b : best));
    const d = key.dismissal!;
    names.add(d.playerOut).add(key.bowler);
    if (d.fielder) names.add(d.fielder);
    p2 = `${d.playerOut} was out for ${inningsRuns(d.playerOut)} (${dismissalText(d, key.bowler)})`;
  } else {
    const bats = new Map<string, { runs: number; balls: number }>();
    for (const b of balls) {
      const e = bats.get(b.batter) ?? { runs: 0, balls: 0 };
      e.runs += b.runs;
      if (b.extraType !== 'wide') e.balls += 1;
      bats.set(b.batter, e);
    }
    const best = [...bats].sort((a, b) => b[1].runs - a[1].runs || a[1].balls - b[1].balls)[0];
    if (best && best[1].runs > 0) {
      names.add(best[0]);
      p2 = `${best[0]} led the way with ${best[1].runs} off ${plural(best[1].balls, 'ball')}`;
    } else {
      const dots = balls.filter((b) => b.legal && b.total === 0).length;
      p2 = `${plural(dots, 'dot ball')} from ${plural(legal, 'legal ball')}, with no runs off the bat`;
    }
  }

  const figures = new Map<string, { wickets: number; runs: number; balls: number }>();
  for (const b of balls) {
    const e = figures.get(b.bowler) ?? { wickets: 0, runs: 0, balls: 0 };
    e.runs += conceded(b);
    if (b.legal) e.balls += 1;
    if (b.wicket && b.dismissal && b.dismissal.kind !== 'runout') e.wickets += 1;
    figures.set(b.bowler, e);
  }
  const bowler = [...figures].sort((a, b) => b[1].wickets - a[1].wickets || a[1].runs - b[1].runs || b[1].balls - a[1].balls)[0];
  let p3: string;
  if (bowler && bowler[1].wickets > 0) {
    names.add(bowler[0]);
    p3 = `${bowler[0]} took ${plural(bowler[1].wickets, 'wicket')} for ${bowler[1].runs} in ${plural(bowler[1].balls, 'legal ball')}`;
  } else {
    const perOver = new Map<number, { runs: number; wickets: number; bowler: string }>();
    for (const b of balls) {
      const e = perOver.get(b.over) ?? { runs: 0, wickets: 0, bowler: b.bowler };
      e.runs += b.total;
      if (b.wicket) e.wickets += 1;
      perOver.set(b.over, e);
    }
    const [over, big] = [...perOver].sort((a, b) => b[1].runs - a[1].runs || b[0] - a[0])[0]!;
    names.add(big.bowler);
    p3 = `The ${ordinal(over + 1)} over, bowled by ${big.bowler}, went for ${plural(big.runs, 'run')}`;
  }

  const points: [string, string, string] = [p1, p2, p3];
  const codes = [balls[0]!.battingTeam, balls[0]!.bowlingTeam];
  const nameList = [...names];
  const numbers = new Set(numbersIn([headline, ...points].join(' ')));
  const teamWords = codes.flatMap((c) => [c.toLowerCase(), ...(TEAM_BY_CODE[c]?.name.toLowerCase().split(' ') ?? [])]);
  const score = balls[balls.length - 1]!.score;
  return {
    headline,
    points,
    facts: { numbers, names: nameList, teams: codes, anchors: [...numbers, ...nameList.flatMap((n) => n.toLowerCase().split(' ')), ...teamWords] },
    llmFacts: { battingTeam: batting, span: label, scoreAtEnd: `${score.runs}/${score.wickets}`, headline, highlights: points },
  };
}

/** Scoring events a rewrite likes to add ("struck two boundaries" for 4 off 2 balls). The number check cannot catch them. */
const EVENT_WORDS = /\b(?:boundar(?:y|ies)|fours|six(?:es|ers?)|maximums?|singles?|doubles?|dots?|maidens?|ducks?|wides?|no[- ]?balls?|byes?|extras|hat[- ]?tricks?|partnerships?|stands?|collaps\w*|appeals?|dropped|catch(?:es)?|powerplay|death overs)\b/gi;

function addsEvent(tpl: CatchUpTemplate, reply: SummaryReply): boolean {
  const known = [tpl.headline, ...tpl.points].join(' ').toLowerCase();
  return [reply.headline, ...reply.highlights].some((t) => (t.match(EVENT_WORDS) ?? []).some((w) => !known.includes(w.toLowerCase())));
}

const CATCHUP_SYSTEM = `${SUMMARY_SYSTEM}\nThe facts cover only the last few overs of the innings, not the whole innings. Say "highlights" for the three points. Do not mention boundaries, sixes, dots, partnerships or any other event the facts do not state.`;

const notReady = (game: number, innings: number, lastSeq: number): CatchUpDTO => ({
  game,
  innings,
  fromOver: 0,
  toOver: 0,
  battingTeam: '',
  score: '',
  headline: '',
  points: [],
  source: 'template',
  lastSeq,
});

/** "Catch me up": the last closed overs in three lines. At most one LLM call per match, game, innings and closed over, however many fans ask. */
export class CatchUpService {
  private readonly timeoutMs: number;
  private readonly ttlMs: number;
  private readonly done: TtlCache<CatchUpDTO>;
  /** Which done-key the newest ball of a match resolves to, so a repeat request costs one small query. */
  private readonly heads = new TtlCache<string | null>(500);
  private readonly loading = new Map<string, Promise<CatchUpDTO>>();
  private readonly rewriting = new Map<string, Promise<CatchUpDTO>>();
  private llmCalls = 0;
  private fromLlm = 0;
  private readonly rejected: Record<string, number> = {};

  constructor(
    private readonly deps: CatchUpDeps,
    opts: CatchUpOptions = {},
  ) {
    this.timeoutMs = opts.timeoutMs ?? 5000;
    this.ttlMs = opts.ttlMs ?? 30 * 60_000;
    this.done = new TtlCache(opts.maxEntries ?? 300);
  }

  async get(matchId: string): Promise<CatchUpDTO> {
    const { db } = this.deps;
    const { rows } = await db.query<{ seq: number; game_no: number; innings: number }>(
      'select seq, game_no, innings from balls where match_id = $1 order by seq desc limit 1',
      [matchId],
    );
    const head = rows[0];
    if (!head) return notReady(0, 0, 0);
    const headKey = `${matchId}:${head.seq}`;
    const known = this.heads.get(headKey);
    if (known === null) return notReady(head.game_no, head.innings, head.seq);
    const hit = known ? this.done.get(known) : undefined;
    if (hit) return hit;
    const pending = this.loading.get(headKey);
    if (pending) return pending;
    const run = this.build(matchId, head.game_no, head.seq, headKey).finally(() => this.loading.delete(headKey));
    this.loading.set(headKey, run);
    return run;
  }

  stats(): Record<string, unknown> {
    return { cached: this.done.size, llmCalls: this.llmCalls, llm: this.fromLlm, rejected: { ...this.rejected } };
  }

  private async build(matchId: string, game: number, headSeq: number, headKey: string): Promise<CatchUpDTO> {
    const { db, cfg } = this.deps;
    const { rows } = await db.query<{ overs_per_innings: number }>('select overs_per_innings from matches where id = $1', [matchId]);
    const balls = await ballsOfGame(db, matchId, game);
    const span = closedSpan(balls, rows[0]?.overs_per_innings || cfg.sim.oversPerInnings);
    if (!span) {
      this.heads.set(headKey, null, 10_000);
      return notReady(game, balls.at(-1)?.innings ?? 0, headSeq);
    }
    const key = `${matchId}:${game}:${span.innings}:${span.toOver}`;
    this.heads.set(headKey, key, 10_000);
    const cached = this.done.get(key);
    if (cached) return cached;
    const inFlight = this.rewriting.get(key);
    if (inFlight) return inFlight;
    const run = this.compose(span, game, key).finally(() => this.rewriting.delete(key));
    this.rewriting.set(key, run);
    return run;
  }

  private async compose(span: Span, game: number, key: string): Promise<CatchUpDTO> {
    const tpl = buildCatchUpTemplate(span);
    const last = span.balls[span.balls.length - 1]!;
    const better = await this.rewrite(tpl);
    const dto: CatchUpDTO = {
      game,
      innings: span.innings,
      fromOver: span.fromOver,
      toOver: span.toOver,
      battingTeam: last.battingTeam,
      score: `${last.score.runs}/${last.score.wickets} (${last.score.overs} ov)`,
      headline: better?.headline ?? tpl.headline,
      points: better?.highlights ?? [...tpl.points],
      source: better ? 'llm' : 'template',
      lastSeq: last.seq,
    };
    this.done.set(key, dto, this.ttlMs);
    if (better) this.fromLlm++;
    return dto;
  }

  private async rewrite(tpl: CatchUpTemplate): Promise<SummaryReply | null> {
    const { llm, log } = this.deps;
    if (!llm.enabled || !llm.canServe('summary')) return null;
    this.llmCalls++;
    try {
      const { value } = await llm.completeJson<SummaryReply>(
        {
          task: 'summary',
          system: CATCHUP_SYSTEM,
          user: `Rewrite this catch-up on the last few overs.\nFACTS\n${JSON.stringify(tpl.llmFacts)}`,
          json: { name: 'catch_up', schema: SUMMARY_SCHEMA },
          maxTokens: 600,
          temperature: 0.4,
          timeoutMs: this.timeoutMs,
        },
        parseSummaryReply,
      );
      const checked = validateSummary(tpl.facts, value);
      const verdict = checked.ok && addsEvent(tpl, value) ? { ok: false as const, reason: 'event_not_in_facts' } : checked;
      if (!verdict.ok) {
        const code = reasonCode(verdict.reason);
        this.rejected[code] = (this.rejected[code] ?? 0) + 1;
        log.debug({ reason: verdict.reason }, 'AI catch-up rejected, template kept');
        return null;
      }
      return { headline: value.headline.trim(), highlights: value.highlights.map((h) => h.trim()) };
    } catch (err) {
      if (!(err instanceof LlmUnavailableError)) log.warn({ err: err instanceof Error ? err.message : String(err) }, 'AI catch-up error');
      return null;
    }
  }
}
