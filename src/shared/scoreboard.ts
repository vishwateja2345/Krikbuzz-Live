import type { Ball } from './types';
import {
  BALLS_PER_OVER,
  chipOf,
  dismissalText,
  economy,
  oversString,
  requiredRate,
  runRate,
  strikeRate,
  type Chip,
} from './cricket';
import { TEAM_BY_CODE } from './teams';

export interface BatterLine {
  name: string;
  order: number;
  runs: number;
  balls: number;
  fours: number;
  sixes: number;
  out: boolean;
  howOut: string | null;
  strikeRate: number;
}

export interface BowlerLine {
  name: string;
  legalBalls: number;
  overs: string;
  maidens: number;
  runs: number;
  wickets: number;
  wides: number;
  noBalls: number;
  dots: number;
  economy: number;
}

export interface OverLine {
  over: number;
  runs: number;
  wickets: number;
  legalBalls: number;
  /** Six legal balls were bowled. */
  complete: boolean;
  /** Complete, or the innings ended during it: nothing more will happen in this over. */
  closed: boolean;
  bowler: string;
  balls: Chip[];
}

export interface FowLine {
  wicket: number;
  runs: number;
  player: string;
  over: string;
  seq: number;
}

export interface InningsCard {
  innings: number;
  battingTeam: string;
  bowlingTeam: string;
  runs: number;
  wickets: number;
  legalBalls: number;
  overs: string;
  runRate: number;
  extras: { wides: number; noBalls: number; byes: number; legByes: number; total: number };
  batters: BatterLine[];
  yetToBat: string[];
  bowlers: BowlerLine[];
  fow: FowLine[];
  overLines: OverLine[];
  partnership: { runs: number; balls: number };
  striker: string | null;
  nonStriker: string | null;
  bowler: string | null;
  target: number | null;
  finished: boolean;
  lastSeq: number;
}

export type GameStatus = 'not_started' | 'in_progress' | 'completed';

export interface GameState {
  game: number;
  /** Team codes in batting order: [batted first, batted second]. */
  teams: string[];
  innings: InningsCard[];
  current: InningsCard | null;
  status: GameStatus;
  result: string | null;
  lastSeq: number;
  /** Chase maths for the second innings. */
  chase: { target: number; runsNeeded: number; ballsLeft: number; requiredRate: number | null } | null;
}

export function ballsOfLatestGame(balls: Ball[]): Ball[] {
  if (balls.length === 0) return [];
  let maxGame = 0;
  for (const b of balls) if (b.game > maxGame) maxGame = b.game;
  return balls.filter((b) => b.game === maxGame);
}

export function buildInnings(balls: Ball[], oversPerInnings = 20): InningsCard | null {
  if (balls.length === 0) return null;
  const first = balls[0]!;
  const batters = new Map<string, BatterLine>();
  const bowlers = new Map<string, BowlerLine>();
  const overs = new Map<number, { line: OverLine; charged: number }>();
  const fow: FowLine[] = [];
  const extras = { wides: 0, noBalls: 0, byes: 0, legByes: 0, total: 0 };
  let runs = 0;
  let wickets = 0;
  let legalBalls = 0;
  let pRuns = 0;
  let pBalls = 0;
  let last: Ball = first;

  const ensureBatter = (name: string): BatterLine => {
    let l = batters.get(name);
    if (!l) {
      l = { name, order: batters.size + 1, runs: 0, balls: 0, fours: 0, sixes: 0, out: false, howOut: null, strikeRate: 0 };
      batters.set(name, l);
    }
    return l;
  };
  const ensureBowler = (name: string): BowlerLine => {
    let l = bowlers.get(name);
    if (!l) {
      l = { name, legalBalls: 0, overs: '0.0', maidens: 0, runs: 0, wickets: 0, wides: 0, noBalls: 0, dots: 0, economy: 0 };
      bowlers.set(name, l);
    }
    return l;
  };

  for (const b of balls) {
    last = b;
    const bat = ensureBatter(b.batter);
    ensureBatter(b.nonStriker);
    const bw = ensureBowler(b.bowler);

    runs += b.total;
    if (b.legal) legalBalls += 1;

    // A wide is not a ball faced; a no-ball is.
    if (b.extraType !== 'wide') bat.balls += 1;
    bat.runs += b.runs;
    if (b.isFour) bat.fours += 1;
    if (b.isSix) bat.sixes += 1;

    // Byes and leg byes are not charged to the bowler; wides and no-balls are.
    const charged = b.runs + (b.extraType === 'wide' || b.extraType === 'noball' ? b.extras : 0);
    if (b.legal) bw.legalBalls += 1;
    bw.runs += charged;
    if (b.legal && charged === 0) bw.dots += 1;
    if (b.extraType === 'wide') {
      bw.wides += b.extras;
      extras.wides += b.extras;
    } else if (b.extraType === 'noball') {
      bw.noBalls += 1;
      extras.noBalls += b.extras;
    } else if (b.extraType === 'bye') {
      extras.byes += b.extras;
    } else if (b.extraType === 'legbye') {
      extras.legByes += b.extras;
    }

    let ov = overs.get(b.over);
    if (!ov) {
      ov = {
        line: { over: b.over, runs: 0, wickets: 0, legalBalls: 0, complete: false, closed: false, bowler: b.bowler, balls: [] },
        charged: 0,
      };
      overs.set(b.over, ov);
    }
    ov.line.runs += b.total;
    if (b.legal) ov.line.legalBalls += 1;
    if (b.wicket) ov.line.wickets += 1;
    ov.line.balls.push(chipOf(b));
    ov.charged += charged;

    pRuns += b.total;
    if (b.legal) pBalls += 1;
    if (b.wicket && b.dismissal) {
      wickets += 1;
      const out = ensureBatter(b.dismissal.playerOut);
      out.out = true;
      out.howOut = dismissalText(b.dismissal, b.bowler);
      if (b.dismissal.bowlerCredited) bw.wickets += 1;
      fow.push({ wicket: wickets, runs, player: b.dismissal.playerOut, over: b.score.overs, seq: b.seq });
      pRuns = 0;
      pBalls = 0;
    }
  }

  const finished = last.inningsEnd;
  for (const { line, charged } of overs.values()) {
    line.complete = line.legalBalls >= BALLS_PER_OVER;
    line.closed = line.complete;
    if (line.complete && charged === 0) {
      const bw = bowlers.get(line.bowler);
      if (bw) bw.maidens += 1;
    }
  }
  const lastOver = overs.get(last.over);
  if (finished && lastOver) lastOver.line.closed = true;

  if (!finished) {
    if (last.crease.striker) ensureBatter(last.crease.striker);
    if (last.crease.nonStriker) ensureBatter(last.crease.nonStriker);
  }

  for (const bt of batters.values()) bt.strikeRate = strikeRate(bt.runs, bt.balls);
  for (const bw of bowlers.values()) {
    bw.overs = oversString(bw.legalBalls);
    bw.economy = economy(bw.runs, bw.legalBalls);
  }
  extras.total = extras.wides + extras.noBalls + extras.byes + extras.legByes;

  const roster = TEAM_BY_CODE[first.battingTeam]?.players ?? [];
  const yetToBat = finished
    ? []
    : roster.map((pl) => pl.name).filter((n) => !batters.has(n));

  const overLines = [...overs.values()].map((o) => o.line).sort((a, b) => a.over - b.over);
  void oversPerInnings;

  return {
    innings: first.innings,
    battingTeam: first.battingTeam,
    bowlingTeam: first.bowlingTeam,
    runs,
    wickets,
    legalBalls,
    overs: oversString(legalBalls),
    runRate: runRate(runs, legalBalls),
    extras,
    batters: [...batters.values()],
    yetToBat,
    bowlers: [...bowlers.values()],
    fow,
    overLines,
    partnership: { runs: pRuns, balls: pBalls },
    striker: finished ? null : last.crease.striker,
    nonStriker: finished ? null : last.crease.nonStriker,
    bowler: last.bowler,
    target: last.target,
    finished,
    lastSeq: last.seq,
  };
}

/** Derives the full scoreboard of the most recent game from its deliveries. */
export function buildGameState(allBalls: Ball[], oversPerInnings = 20): GameState {
  const balls = ballsOfLatestGame(allBalls);
  if (balls.length === 0) {
    return { game: 0, teams: [], innings: [], current: null, status: 'not_started', result: null, lastSeq: 0, chase: null };
  }
  const byInnings = new Map<number, Ball[]>();
  for (const b of balls) {
    const arr = byInnings.get(b.innings);
    if (arr) arr.push(b);
    else byInnings.set(b.innings, [b]);
  }
  const cards: InningsCard[] = [];
  for (const n of [...byInnings.keys()].sort((a, b) => a - b)) {
    const card = buildInnings(byInnings.get(n)!, oversPerInnings);
    if (card) cards.push(card);
  }
  const lastBall = balls[balls.length - 1]!;
  const current = cards[cards.length - 1] ?? null;
  const completed = lastBall.matchEnd;
  let chase: GameState['chase'] = null;
  if (current && current.innings >= 2 && current.target != null) {
    const ballsLeft = Math.max(oversPerInnings * BALLS_PER_OVER - current.legalBalls, 0);
    const runsNeeded = Math.max(current.target - current.runs, 0);
    chase = { target: current.target, runsNeeded, ballsLeft, requiredRate: requiredRate(runsNeeded, ballsLeft) };
  }
  return {
    game: lastBall.game,
    teams: cards.map((c) => c.battingTeam),
    innings: cards,
    current,
    status: completed ? 'completed' : 'in_progress',
    result: completed ? lastBall.result : null,
    lastSeq: lastBall.seq,
    chase,
  };
}

/** "4.3 Pawar to Malhotra, FOUR" - used in fallbacks and answers. */
export function describeBall(b: Ball): string {
  const last = (n: string) => n.trim().split(/\s+/).pop() ?? n;
  const outcome = b.wicket && b.dismissal ? `OUT, ${b.dismissal.kind.replace('_', ' ')}` : b.isSix ? 'SIX' : b.isFour ? 'FOUR' : b.extraType === 'wide' ? `wide${b.extras > 1 ? ` + ${b.extras - 1}` : ''}` : b.extraType === 'noball' ? `no-ball${b.runs ? ` + ${b.runs}` : ''}` : b.extraType === 'bye' ? `${b.extras} bye${b.extras === 1 ? '' : 's'}` : b.extraType === 'legbye' ? `${b.extras} leg bye${b.extras === 1 ? '' : 's'}` : b.runs === 0 ? 'no run' : `${b.runs} run${b.runs === 1 ? '' : 's'}`;
  return `${b.over}.${b.ball} ${last(b.bowler)} to ${last(b.batter)}, ${outcome}`;
}
