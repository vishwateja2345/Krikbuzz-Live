import type { DismissalKind, ExtraType } from '../../shared/types';
import type { BallLike, CommentaryContext } from './templates';

/** One delivery as the LLM sees it. Absent fields do not apply (false and null values are dropped to save tokens). */
export interface DeliveryFacts {
  seq: number;
  /** Cricket notation over.ball: "4.3" is the 3rd ball of the 5th over. */
  over: string;
  innings: number;
  battingTeam: string;
  bowlingTeam: string;
  batter: string;
  nonStriker: string;
  bowler: string;
  /** Runs off the bat. */
  runs: number;
  extras: number;
  extraType?: ExtraType;
  total: number;
  isFour?: true;
  isSix?: true;
  wicket?: {
    kind: DismissalKind;
    playerOut: string;
    fielder?: string;
    playerOutTally?: { runs: number; balls: number };
  };
  freeHit?: true;
  shot?: string;
  direction?: string;
  delivery?: string;
  /** "38/1 after 4.3 overs". */
  scoreAfter: string;
  target?: number;
  runsNeeded?: number;
  ballsLeft?: number;
  batterTally: { runs: number; balls: number };
  milestone?: 50 | 100;
  endOfOver?: true;
  endOfInnings?: true;
  endOfMatch?: true;
  result?: string;
  /** Runs the chasing side needs, once the first innings is over. */
  targetSet?: number;
}

export function deliveryFacts(b: BallLike, ctx: CommentaryContext): DeliveryFacts {
  const f: DeliveryFacts = {
    seq: b.seq,
    over: `${b.over}.${b.ball}`,
    innings: b.innings,
    battingTeam: b.battingTeam,
    bowlingTeam: b.bowlingTeam,
    batter: b.batter,
    nonStriker: b.nonStriker,
    bowler: b.bowler,
    runs: b.runs,
    extras: b.extras,
    total: b.total,
    scoreAfter: `${b.score.runs}/${b.score.wickets} after ${b.score.overs} overs`,
    batterTally: { runs: ctx.batterRuns, balls: ctx.batterBalls },
  };
  if (b.extraType) f.extraType = b.extraType;
  if (b.isFour) f.isFour = true;
  if (b.isSix) f.isSix = true;
  if (b.wicket && b.dismissal) {
    f.wicket = { kind: b.dismissal.kind, playerOut: b.dismissal.playerOut };
    if (b.dismissal.fielder) f.wicket.fielder = b.dismissal.fielder;
    if (ctx.outRuns !== undefined && ctx.outBalls !== undefined) f.wicket.playerOutTally = { runs: ctx.outRuns, balls: ctx.outBalls };
  }
  if (b.freeHit) f.freeHit = true;
  if (b.shot) f.shot = b.shot;
  if (b.direction) f.direction = b.direction;
  if (b.delivery) f.delivery = b.delivery;
  if (b.target != null) {
    f.target = b.target;
    f.runsNeeded = Math.max(b.target - b.score.runs, 0);
    if (ctx.oversPerInnings) f.ballsLeft = Math.max(ctx.oversPerInnings * 6 - b.score.legalBalls, 0);
  }
  if (ctx.milestone) f.milestone = ctx.milestone;
  if (b.legal && b.ball === 6) f.endOfOver = true;
  if (b.inningsEnd) {
    f.endOfInnings = true;
    if (b.innings === 1) f.targetSet = b.score.runs + 1;
  }
  if (b.matchEnd) {
    f.endOfMatch = true;
    if (b.result) f.result = b.result;
  }
  return f;
}

export const COMMENTARY_SYSTEM = `You are the live commentator for Krikbuzz Live, a T20 cricket match centre. Write exactly ONE line of commentary for every delivery you are given.

Each delivery is a JSON object of verified facts; fields that are absent do not apply:
seq; over (over.ball, "4.3" is the 3rd ball of the 5th over); innings; battingTeam, bowlingTeam; batter (on strike), nonStriker, bowler; runs (off the bat), extras, extraType (wide, noball, bye, legbye), total; isFour, isSix; wicket {kind: bowled|caught|lbw|stumped|runout|hitwicket|caught_bowled, playerOut, fielder, playerOutTally}; freeHit; shot, direction, delivery; scoreAfter; target, runsNeeded, ballsLeft (chase only); targetSet (runs the chasing side needs); batterTally {runs, balls}; milestone (50 or 100, only when the batter has just reached it); endOfOver, endOfInnings, endOfMatch, result.

RULES. A program checks every line and throws away any line that breaks them:
1. Use ONLY facts in that delivery's JSON. Never invent or guess anything else.
2. Never invent statistics, milestones, records, career or player history, weather, crowd reactions, umpire decisions or reviews, partnerships, run rates, or any number that is not in the JSON. Write numbers as digits.
3. One sentence per line, at most 24 words. Plain text only: no emojis, hashtags, markdown, quotes or line breaks.
4. Name only players in that delivery's JSON (batter, nonStriker, bowler, wicket.fielder, wicket.playerOut). Surnames are fine.
5. Mention a shot, a direction, a fielding position or the type of delivery only if it is given in shot, direction or delivery.
6. A wicket line says who is out and how (kind) and credits the fielder only if one is given. A line for a delivery without a wicket must not use dismissal words.
7. Never call a four a six or the other way round. A delivery that scored no run must not mention a boundary. A wide or a no-ball must say so. Say "free hit" only when freeHit is present or the delivery is a no-ball.
8. Give the score only on a wicket or when endOfOver, endOfInnings or endOfMatch is present. Mention a milestone only when milestone is present.
9. Vary your wording. Be lively but factual.

Reply with JSON only: {"lines":[{"seq":<same seq>,"text":"<one line>"}]} with exactly one entry per delivery.`;

export const COMMENTARY_SCHEMA = {
  type: 'object',
  properties: {
    lines: {
      type: 'array',
      items: {
        type: 'object',
        properties: { seq: { type: 'integer' }, text: { type: 'string' } },
        required: ['seq', 'text'],
      },
    },
  },
  required: ['lines'],
};

export function buildCommentaryPrompt(items: ReadonlyArray<{ ball: BallLike; ctx: CommentaryContext }>): string {
  const facts = items.map(({ ball, ctx }) => JSON.stringify(deliveryFacts(ball, ctx)));
  return `Write one commentary line for each of these ${items.length} deliveries (oldest first).\nDELIVERIES\n[\n${facts.join(',\n')}\n]`;
}

export interface CommentaryReply {
  lines: Array<{ seq: number; text: string }>;
}

/** Structural parse only: it keeps whatever lines are well-formed; grounding is checked per line afterwards. */
export function parseCommentaryReply(value: unknown): CommentaryReply | undefined {
  const raw = Array.isArray(value) ? value : value && typeof value === 'object' ? (value as { lines?: unknown }).lines : undefined;
  if (!Array.isArray(raw)) return undefined;
  const lines: CommentaryReply['lines'] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const o = item as Record<string, unknown>;
    const seq = typeof o.seq === 'number' ? o.seq : typeof o.seq === 'string' ? Number(o.seq) : Number.NaN;
    if (Number.isInteger(seq) && typeof o.text === 'string') lines.push({ seq, text: o.text });
  }
  return lines.length > 0 ? { lines } : undefined;
}

export const SUMMARY_SYSTEM = `You write the innings summary for Krikbuzz Live, a live cricket match centre.
You receive verified facts as JSON: a headline and exactly three highlights written by a deterministic engine. Rewrite them in a lively, concise commentator voice.

RULES. A program checks your output and discards it if it breaks them:
1. Keep exactly the same facts: the same players, teams and numbers. Never add statistics, records, milestones, weather, crowd reactions, career or player history, or any number or name that is not in the JSON. Write numbers as digits.
2. Output exactly 3 highlights in the same order as the input. Each is ONE plain-text sentence of at most 25 words and under 200 characters: no emojis, hashtags, markdown or line breaks.
3. The headline is one short line of at most 12 words.

Reply with JSON only: {"headline":"...","highlights":["...","...","..."]}`;

export const SUMMARY_SCHEMA = {
  type: 'object',
  properties: {
    headline: { type: 'string' },
    highlights: { type: 'array', items: { type: 'string' }, minItems: 3, maxItems: 3 },
  },
  required: ['headline', 'highlights'],
};

export function buildSummaryPrompt(facts: Record<string, unknown>): string {
  return `Rewrite this innings summary.\nFACTS\n${JSON.stringify(facts)}`;
}

export interface SummaryReply {
  headline: string;
  highlights: string[];
}

/** Structural parse only: counts and grounding are checked by validateSummary. */
export function parseSummaryReply(value: unknown): SummaryReply | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const o = value as Record<string, unknown>;
  if (typeof o.headline !== 'string' || !Array.isArray(o.highlights)) return undefined;
  return { headline: o.headline, highlights: o.highlights.map((h) => (typeof h === 'string' ? h : '')) };
}
