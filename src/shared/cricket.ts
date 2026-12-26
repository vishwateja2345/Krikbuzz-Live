import type { Ball, Bucket, Dismissal, ExtraType, PredictionWindow } from './types';

export const BALLS_PER_OVER = 6;
export const BUCKETS: Bucket[] = ['0-5', '6-10', '11+'];

/**
 * The first over fans may still predict, derived from the latest delivery. Mirrors the server's nextOpenOver():
 * once any ball of over N is bowled, over N+1 is the next open one (null when the game has no overs left).
 */
export function predictionWindowAfter(last: Ball | undefined, oversPerInnings = 20): PredictionWindow | null {
  if (!last || last.matchEnd) return { innings: 1, over: 0 };
  if (last.inningsEnd) return last.innings === 1 ? { innings: 2, over: 0 } : null;
  if (last.over + 1 < oversPerInnings) return { innings: last.innings, over: last.over + 1 };
  return last.innings === 1 ? { innings: 2, over: 0 } : null;
}

export function isBucket(x: unknown): x is Bucket {
  return x === '0-5' || x === '6-10' || x === '11+';
}

/** 0 legal balls -> "0.0", 98 -> "16.2". Only legal deliveries are counted. */
export function oversString(legalBalls: number): string {
  return `${Math.floor(legalBalls / BALLS_PER_OVER)}.${legalBalls % BALLS_PER_OVER}`;
}

/** Runs per over using legal balls (so 38 off 4.3 overs is 38 / (27/6) = 8.44). Rounded to 2 places. */
export function runRate(runs: number, legalBalls: number): number {
  if (legalBalls <= 0) return 0;
  return Math.round(((runs * BALLS_PER_OVER) / legalBalls) * 100) / 100;
}

export function requiredRate(runsNeeded: number, ballsLeft: number): number | null {
  if (ballsLeft <= 0) return null;
  return Math.round(((Math.max(runsNeeded, 0) * BALLS_PER_OVER) / ballsLeft) * 100) / 100;
}

export function strikeRate(runs: number, balls: number): number {
  return balls > 0 ? Math.round((runs / balls) * 10000) / 100 : 0;
}

export function economy(runs: number, legalBalls: number): number {
  return runRate(runs, legalBalls);
}

export function bucketOf(runs: number): Bucket {
  if (runs <= 5) return '0-5';
  if (runs <= 10) return '6-10';
  return '11+';
}

/** 10 for the right bucket, 3 for the adjacent one, otherwise 0. */
export function scorePrediction(predicted: Bucket, actual: Bucket): number {
  const d = Math.abs(BUCKETS.indexOf(predicted) - BUCKETS.indexOf(actual));
  if (d === 0) return 10;
  if (d === 1) return 3;
  return 0;
}

export const POINTS_EXACT = 10;
export const POINTS_ADJACENT = 3;

/** Wides and no-balls are not legal deliveries: they do not count towards the over. */
export function isLegalDelivery(extraType: ExtraType | null): boolean {
  return extraType !== 'wide' && extraType !== 'noball';
}

export type Phase = 'powerplay' | 'middle' | 'death';
export function phaseOf(over: number, oversPerInnings = 20): Phase {
  if (over < 6) return 'powerplay';
  if (over >= oversPerInnings - 5) return 'death';
  return 'middle';
}

export function surname(name: string): string {
  const parts = name.trim().split(/\s+/);
  return parts[parts.length - 1] ?? name;
}

export function shortName(name: string): string {
  const parts = name.trim().split(/\s+/);
  if (parts.length < 2) return name;
  return `${parts[0]![0]}. ${parts[parts.length - 1]}`;
}

export function ballNotation(b: Pick<Ball, 'over' | 'ball'>): string {
  return `${b.over}.${b.ball}`;
}

const KIND_LABEL: Record<Dismissal['kind'], string> = {
  bowled: 'bowled',
  caught: 'caught',
  lbw: 'lbw',
  stumped: 'stumped',
  runout: 'run out',
  hitwicket: 'hit wicket',
  caught_bowled: 'caught and bowled',
};

export function dismissalKindLabel(kind: Dismissal['kind']): string {
  return KIND_LABEL[kind];
}

/** Scorecard text such as "c Rawat b Negi" or "run out (Bajwa)". */
export function dismissalText(d: Dismissal, bowler: string): string {
  const bw = surname(bowler);
  switch (d.kind) {
    case 'bowled':
      return `b ${bw}`;
    case 'caught':
      return `c ${d.fielder ? surname(d.fielder) : '?'} b ${bw}`;
    case 'caught_bowled':
      return `c & b ${bw}`;
    case 'lbw':
      return `lbw b ${bw}`;
    case 'stumped':
      return `st ${d.fielder ? surname(d.fielder) : '?'} b ${bw}`;
    case 'runout':
      return `run out (${d.fielder ? surname(d.fielder) : '?'})`;
    case 'hitwicket':
      return `hit wicket b ${bw}`;
  }
}

export type ChipKind = 'dot' | 'run' | 'four' | 'six' | 'wicket' | 'wide' | 'noball' | 'bye';

export interface Chip {
  seq: number;
  label: string;
  kind: ChipKind;
  /** Screen-reader friendly description. */
  title: string;
}

/** Short outcome label for the "this over" strip. */
export function chipOf(b: Ball): Chip {
  const base = { seq: b.seq };
  if (b.wicket) {
    const w = b.total > 0 ? `${b.total}W` : 'W';
    return { ...base, label: w, kind: 'wicket', title: `Wicket${b.total > 0 ? ` and ${b.total} run${b.total === 1 ? '' : 's'}` : ''}` };
  }
  if (b.extraType === 'wide') {
    return { ...base, label: b.extras > 1 ? `${b.extras}Wd` : 'Wd', kind: 'wide', title: `Wide, ${b.extras} run${b.extras === 1 ? '' : 's'}` };
  }
  if (b.extraType === 'noball') {
    return {
      ...base,
      label: b.runs > 0 ? `${b.runs}+Nb` : 'Nb',
      kind: 'noball',
      title: `No ball${b.runs > 0 ? `, ${b.runs} off the bat` : ''}`,
    };
  }
  if (b.extraType === 'bye' || b.extraType === 'legbye') {
    const tag = b.extraType === 'bye' ? 'B' : 'Lb';
    return { ...base, label: `${b.extras}${tag}`, kind: 'bye', title: `${b.extras} ${b.extraType === 'bye' ? 'bye' : 'leg bye'}${b.extras === 1 ? '' : 's'}` };
  }
  if (b.isSix) return { ...base, label: '6', kind: 'six', title: 'Six' };
  if (b.isFour) return { ...base, label: '4', kind: 'four', title: 'Four' };
  if (b.runs === 0) return { ...base, label: '0', kind: 'dot', title: 'Dot ball' };
  return { ...base, label: String(b.runs), kind: 'run', title: `${b.runs} run${b.runs === 1 ? '' : 's'}` };
}

/** Plain-English outcome used in logs, templates and fallbacks, e.g. "FOUR", "no run", "WICKET (bowled)". */
export function describeOutcome(b: Ball): string {
  if (b.wicket && b.dismissal) return `WICKET (${dismissalKindLabel(b.dismissal.kind)})`;
  if (b.extraType === 'wide') return b.extras > 1 ? `wide plus ${b.extras - 1}` : 'wide';
  if (b.extraType === 'noball') return b.runs > 0 ? `no-ball plus ${b.runs}` : 'no-ball';
  if (b.extraType === 'bye') return `${b.extras} bye${b.extras === 1 ? '' : 's'}`;
  if (b.extraType === 'legbye') return `${b.extras} leg bye${b.extras === 1 ? '' : 's'}`;
  if (b.isSix) return 'SIX';
  if (b.isFour) return 'FOUR';
  if (b.runs === 0) return 'no run';
  return `${b.runs} run${b.runs === 1 ? '' : 's'}`;
}

export function resultText(args: {
  winner: string | null;
  winnerName: string | null;
  by: 'runs' | 'wickets' | 'tie';
  margin: number;
  ballsLeft?: number;
}): string {
  if (args.by === 'tie' || !args.winnerName) return 'Match tied';
  if (args.by === 'runs') return `${args.winnerName} won by ${args.margin} run${args.margin === 1 ? '' : 's'}`;
  const left = args.ballsLeft && args.ballsLeft > 0 ? ` (${args.ballsLeft} ball${args.ballsLeft === 1 ? '' : 's'} left)` : '';
  return `${args.winnerName} won by ${args.margin} wicket${args.margin === 1 ? '' : 's'}${left}`;
}
