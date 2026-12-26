import type { Ball } from './types';
import { BALLS_PER_OVER, requiredRate, runRate } from './cricket';
import type { GameState } from './scoreboard';

export interface WormPoint {
  /** 1-based over number: the point is the total after this over. */
  over: number;
  runs: number;
  /** Wickets down after this over. */
  wickets: number;
  /** Wickets that fell during this over. */
  overWickets: number;
  /** The over is still being bowled. */
  partial: boolean;
}

export interface WormLine {
  innings: number;
  team: string;
  points: WormPoint[];
}

export interface PhaseDef {
  key: 'powerplay' | 'middle' | 'death';
  label: string;
  /** 1-based, inclusive. */
  fromOver: number;
  toOver: number;
}

export interface PhaseStat {
  runs: number;
  wickets: number;
  legalBalls: number;
  runRate: number;
}

export interface PhaseRow {
  innings: number;
  team: string;
  /** Same order as `phases`; null when the innings never reached that phase. */
  stats: (PhaseStat | null)[];
}

export interface Partnership {
  /** Which wicket this partnership was for: 1 for the opening pair. */
  wicket: number;
  runs: number;
  balls: number;
  /** The two batters seen at the crease; fewer than two only if the data is missing. */
  batters: string[];
  /** A wicket ended it. False while it is still going, or when the innings ended unbroken. */
  ended: boolean;
}

export interface PartnershipInnings {
  innings: number;
  team: string;
  partnerships: Partnership[];
}

export type ChaseState = 'live' | 'won' | 'lost' | 'tied';

export interface ChaseEstimate {
  chasingTeam: string;
  defendingTeam: string;
  state: ChaseState;
  /** 0..100, whole numbers; they add up to 100. */
  chasePct: number;
  defendPct: number;
  inputs: { runsNeeded: number; ballsLeft: number; wicketsInHand: number; requiredRate: number | null };
}

export interface MatchInsights {
  oversPerInnings: number;
  worm: WormLine[];
  phases: PhaseDef[];
  phaseRows: PhaseRow[];
  partnerships: PartnershipInnings[];
  chase: ChaseEstimate | null;
}

export function worm(balls: Ball[]): WormPoint[] {
  const byOver = new Map<number, { runs: number; wickets: number }>();
  let runs = 0;
  let wickets = 0;
  for (const b of balls) {
    runs += b.total;
    const o = byOver.get(b.over) ?? { runs: 0, wickets: 0 };
    if (b.wicket) {
      wickets += 1;
      o.wickets += 1;
    }
    o.runs = runs;
    byOver.set(b.over, o);
  }
  const last = balls[balls.length - 1];
  const open = last && !last.inningsEnd && !(last.legal && last.ball >= BALLS_PER_OVER) ? last.over : -1;
  let totalWickets = 0;
  return [...byOver.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([over, o]) => {
      totalWickets += o.wickets;
      return { over: over + 1, runs: o.runs, wickets: totalWickets, overWickets: o.wickets, partial: over === open };
    });
}

/** Powerplay is the first 30% of the overs and death the last 25% (6 and 5 of 20). Under 10 overs the split means little. */
export function phaseDefs(oversPerInnings: number): PhaseDef[] {
  if (oversPerInnings < 10) return [];
  const pp = Math.round(oversPerInnings * 0.3);
  const death = Math.round(oversPerInnings * 0.25);
  return [
    { key: 'powerplay', label: 'Powerplay', fromOver: 1, toOver: pp },
    { key: 'middle', label: 'Middle overs', fromOver: pp + 1, toOver: oversPerInnings - death },
    { key: 'death', label: 'Death overs', fromOver: oversPerInnings - death + 1, toOver: oversPerInnings },
  ];
}

function phaseStats(balls: Ball[], def: PhaseDef): PhaseStat | null {
  let runs = 0;
  let wickets = 0;
  let legalBalls = 0;
  let seen = false;
  for (const b of balls) {
    if (b.over + 1 < def.fromOver || b.over + 1 > def.toOver) continue;
    seen = true;
    runs += b.total;
    if (b.legal) legalBalls += 1;
    if (b.wicket) wickets += 1;
  }
  return seen ? { runs, wickets, legalBalls, runRate: runRate(runs, legalBalls) } : null;
}

export function partnerships(balls: Ball[]): Partnership[] {
  const out: Partnership[] = [];
  let seg: { runs: number; balls: number; batters: string[] } | null = null;
  let wickets = 0;
  for (const b of balls) {
    seg ??= { runs: 0, balls: 0, batters: [] };
    for (const n of [b.batter, b.nonStriker]) if (!seg.batters.includes(n)) seg.batters.push(n);
    seg.runs += b.total;
    if (b.legal) seg.balls += 1;
    if (b.wicket && b.dismissal) {
      wickets += 1;
      out.push({ wicket: wickets, runs: seg.runs, balls: seg.balls, batters: seg.batters.slice(0, 2), ended: true });
      seg = null;
    }
  }
  if (seg) out.push({ wicket: wickets + 1, runs: seg.runs, balls: seg.balls, batters: seg.batters.slice(0, 2), ended: false });
  return out;
}

/** Typical T20 scoring rate used as the "par" pace of a fresh pair of batters. */
const PAR_RATE = 8.5;

/**
 * Chase win chance in percent (1..99) from the runs needed, balls left and wickets lost.
 *
 * Projected runs = balls left x par rate x sqrt(wickets in hand / 10). Fewer wickets in hand shrink the projection.
 * The chance is a logistic function of (projected - needed) over a spread that only depends on balls left (and closes as they
 * run out, so 6 off the last ball is a long shot), so more
 * runs needed or more wickets lost can never raise it. It is an estimate, not a model fitted to results.
 */
export function chaseWinPct(runsNeeded: number, ballsLeft: number, wicketsLost: number): number {
  const inHand = Math.max(0, Math.min(10, 10 - wicketsLost));
  if (runsNeeded <= 0) return 99;
  if (inHand === 0 || ballsLeft <= 0) return 1;
  // Out of reach even with a six off every ball left (extras aside).
  if (runsNeeded > ballsLeft * 6) return 1;
  const projected = (ballsLeft / BALLS_PER_OVER) * PAR_RATE * Math.sqrt(inHand / 10);
  const spread = Math.sqrt(ballsLeft) + 0.04 * ballsLeft;
  const p = 1 / (1 + Math.exp(-(projected - runsNeeded) / spread));
  return Math.min(99, Math.max(1, Math.round(p * 100)));
}

export function chaseEstimate(game: GameState, oversPerInnings: number): ChaseEstimate | null {
  const second = game.innings.find((c) => c.innings === 2);
  if (!second || second.target == null) return null;
  const first = game.innings.find((c) => c.innings === 1);
  const base = { chasingTeam: second.battingTeam, defendingTeam: second.bowlingTeam };
  const ballsLeft = Math.max(oversPerInnings * BALLS_PER_OVER - second.legalBalls, 0);
  const runsNeeded = Math.max(second.target - second.runs, 0);
  const inputs = { runsNeeded, ballsLeft, wicketsInHand: Math.max(10 - second.wickets, 0), requiredRate: requiredRate(runsNeeded, ballsLeft) };
  if (game.status === 'completed') {
    const tied = second.runs === second.target - 1 && first != null && second.runs === first.runs;
    const won = second.runs >= second.target;
    if (tied) return { ...base, state: 'tied', chasePct: 50, defendPct: 50, inputs };
    return { ...base, state: won ? 'won' : 'lost', chasePct: won ? 100 : 0, defendPct: won ? 0 : 100, inputs };
  }
  const chasePct = chaseWinPct(runsNeeded, ballsLeft, second.wickets);
  return { ...base, state: 'live', chasePct, defendPct: 100 - chasePct, inputs };
}

export function buildInsights(game: GameState, balls: Ball[], oversPerInnings = 20): MatchInsights {
  const mine = game.game > 0 ? balls.filter((b) => b.game === game.game) : [];
  const phases = phaseDefs(oversPerInnings);
  const lines = game.innings.map((card) => ({ card, balls: mine.filter((b) => b.innings === card.innings) }));
  return {
    oversPerInnings,
    worm: lines.map(({ card, balls: bs }) => ({ innings: card.innings, team: card.battingTeam, points: worm(bs) })),
    phases,
    phaseRows: lines.map(({ card, balls: bs }) => ({
      innings: card.innings,
      team: card.battingTeam,
      stats: phases.map((def) => phaseStats(bs, def)),
    })),
    partnerships: lines.map(({ card, balls: bs }) => ({ innings: card.innings, team: card.battingTeam, partnerships: partnerships(bs) })),
    chase: chaseEstimate(game, oversPerInnings),
  };
}
