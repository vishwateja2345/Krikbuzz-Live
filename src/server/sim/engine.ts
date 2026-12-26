import type { Ball, Dismissal, DismissalKind, ExtraType, ScoreSnap } from '../../shared/types';
import { oversString, phaseOf, requiredRate, resultText, runRate, type Phase } from '../../shared/cricket';
import { fixtureFor, teamByCode, type Player, type Team } from '../../shared/teams';
import { Rng, fnv1a } from './rng';

/** Everything the simulator needs to produce the next delivery. It is persisted as JSON with every ball. */
export interface SimState {
  v: 1;
  matchId: string;
  game: number;
  rng: number;
  oversPerInnings: number;
  home: string;
  away: string;
  battingFirst: string;
  /** 0 = not started, 1 or 2 = the innings that will receive the next delivery. */
  innings: 0 | 1 | 2;
  status: 'in_progress' | 'completed';
  batting: string;
  bowling: string;
  order: string[];
  nextIn: number;
  striker: string | null;
  nonStriker: string | null;
  bowler: string | null;
  lastOverBowler: string | null;
  /** The current over already has a delivery, so its bowler is fixed and predictions for it are locked. */
  bowlerLocked: boolean;
  bowlerOvers: Record<string, number>;
  runs: number;
  wickets: number;
  legalBalls: number;
  freeHit: boolean;
  target: number | null;
  first: { runs: number; wickets: number; legalBalls: number } | null;
  stats: Record<string, { runs: number; balls: number }>;
}

export type ForcedEvent = 'dot' | 'single' | 'two' | 'three' | 'four' | 'six' | 'wicket' | 'wide' | 'noball' | 'bye' | 'legbye';
export const FORCED_EVENTS: ForcedEvent[] = ['dot', 'single', 'two', 'three', 'four', 'six', 'wicket', 'wide', 'noball', 'bye', 'legbye'];

export type Delivery = Omit<Ball, 'type' | 'matchId' | 'seq' | 'ts' | 'commentary' | 'commentarySource'>;

export interface StepMeta {
  /** Striker's tally after the delivery. */
  batterRuns: number;
  batterBalls: number;
  /** Tally of the batter who was dismissed, if any. */
  outRuns?: number;
  outBalls?: number;
  milestone: 50 | 100 | null;
}

export interface StepResult {
  state: SimState;
  delivery: Delivery;
  meta: StepMeta;
}

/** Tunables that were calibrated against ~160 runs / 6 wickets per T20 innings (see scripts/calibrate-sim.ts). */
export const MODEL = {
  base: { dot: 0.355, one: 0.322, two: 0.068, three: 0.006, four: 0.104, six: 0.05, wicket: 0.046 },
  pWide: 0.028,
  pWideDeath: 0.04,
  pNoBall: 0.007,
  pBye: 0.005,
  pLegBye: 0.011,
};

const MAX_OVERS_PER_BOWLER = 4;

export function newGame(matchId: string, game: number, oversPerInnings = 20): SimState {
  const { home, away } = fixtureFor(game);
  const rng = new Rng(fnv1a(`${matchId}#${game}`) ^ 0x9e3779b9);
  const battingFirst = rng.chance(0.5) ? home : away;
  return {
    v: 1,
    matchId,
    game,
    rng: rng.state,
    oversPerInnings,
    home,
    away,
    battingFirst,
    innings: 0,
    status: 'in_progress',
    batting: battingFirst,
    bowling: battingFirst === home ? away : home,
    order: [],
    nextIn: 0,
    striker: null,
    nonStriker: null,
    bowler: null,
    lastOverBowler: null,
    bowlerLocked: false,
    bowlerOvers: {},
    runs: 0,
    wickets: 0,
    legalBalls: 0,
    freeHit: false,
    target: null,
    first: null,
    stats: {},
  };
}

function otherTeam(s: SimState, code: string): string {
  return code === s.home ? s.away : s.home;
}

function beginInnings(s: SimState, n: 1 | 2): void {
  s.innings = n;
  s.batting = n === 1 ? s.battingFirst : otherTeam(s, s.battingFirst);
  s.bowling = otherTeam(s, s.batting);
  const team = teamByCode(s.batting);
  s.order = team.players.map((p) => p.name);
  s.nextIn = 2;
  s.striker = s.order[0]!;
  s.nonStriker = s.order[1]!;
  s.bowler = null;
  s.lastOverBowler = null;
  s.bowlerLocked = false;
  s.bowlerOvers = {};
  s.runs = 0;
  s.wickets = 0;
  s.legalBalls = 0;
  s.freeHit = false;
  s.target = n === 2 ? (s.first?.runs ?? 0) + 1 : null;
  s.stats = {};
}

function findPlayer(team: Team, name: string): Player {
  const p = team.players.find((x) => x.name === name);
  if (!p) throw new Error(`Unknown player ${name} in ${team.code}`);
  return p;
}

function chooseBowler(s: SimState, rng: Rng, overIdx: number): string {
  const team = teamByCode(s.bowling);
  const phase = phaseOf(overIdx, s.oversPerInnings);
  const eligibleBase = team.players.filter((p) => p.bowl >= 50 && (s.bowlerOvers[p.name] ?? 0) < MAX_OVERS_PER_BOWLER);
  let pool = eligibleBase.filter((p) => p.name !== s.lastOverBowler);
  if (pool.length === 0) pool = eligibleBase;
  if (pool.length === 0) pool = team.players.filter((p) => p.bowl > 0);
  const styleFactor: Record<Phase, { pace: number; spin: number }> = {
    powerplay: { pace: 1.35, spin: 0.75 },
    middle: { pace: 0.9, spin: 1.3 },
    death: { pace: 1.45, spin: 0.65 },
  };
  const weighted = pool.map((p) => {
    const used = s.bowlerOvers[p.name] ?? 0;
    const quota = (MAX_OVERS_PER_BOWLER - used) / MAX_OVERS_PER_BOWLER + 0.35;
    const style = p.style === 'spin' ? styleFactor[phase].spin : styleFactor[phase].pace;
    return [p.name, Math.max(p.bowl - 35, 5) * quota * style] as const;
  });
  return rng.weighted(weighted);
}

type Outcome = 0 | 1 | 2 | 3 | 4 | 6 | 'W';

interface BatContext {
  bat: number;
  bowl: number;
  phase: Phase;
  intent: number;
  settling: number;
  freeHit: boolean;
  noWicket: boolean;
}

function intentFor(s: SimState, phase: Phase, batterBalls: number): number {
  let intent = phase === 'powerplay' ? 1.08 : phase === 'death' ? 1.32 : 0.95;
  if (s.innings === 2 && s.target != null) {
    const ballsLeft = Math.max(s.oversPerInnings * 6 - s.legalBalls, 1);
    const rrr = requiredRate(s.target - s.runs, ballsLeft) ?? 0;
    const rel = rrr / 8.4;
    intent *= Math.min(Math.max(Math.pow(Math.max(rel, 0.05), 0.75), 0.8), 1.75);
  } else if (s.wickets >= 7) {
    intent *= 0.92;
  }
  if (batterBalls < 6) intent *= 0.93;
  return intent;
}

function batWeights(c: BatContext): Array<readonly [Outcome, number]> {
  const b = MODEL.base;
  const bf = (c.bat - 55) / 45;
  const wf = c.bowl > 0 ? (c.bowl - 60) / 30 : -0.5;
  const pb = c.phase === 'powerplay' ? 1.1 : c.phase === 'death' ? 1.12 : 0.95;
  const pw = c.phase === 'powerplay' ? 0.92 : c.phase === 'death' ? 1.22 : 1.0;
  const fh = c.freeHit ? 1.4 : 1;
  const dot = b.dot * (1 - 0.22 * bf) * (1 + 0.12 * wf) * Math.pow(c.intent, -0.8);
  const one = b.one * (1 + 0.05 * bf);
  const two = b.two * (1 + 0.1 * bf);
  const three = b.three;
  const four = b.four * (1 + 0.45 * bf) * (1 - 0.18 * wf) * pb * c.intent * c.settling * fh;
  const six = b.six * (1 + 0.7 * bf) * (1 - 0.15 * wf) * pb * Math.pow(c.intent, 1.25) * c.settling * fh;
  let wk = b.wicket * (1 - 0.4 * bf) * (1 + 0.35 * wf) * pw * (0.8 + 0.4 * c.intent) * (c.settling < 1 ? 1.15 : 1);
  if (c.freeHit) wk *= 0.16;
  if (c.noWicket) wk = 0;
  return [
    [0, Math.max(dot, 0.01)],
    [1, one],
    [2, two],
    [3, three],
    [4, four],
    [6, six],
    ['W', wk],
  ];
}

type Pair = readonly [string, string];
const PAIRS: Record<'dot' | 'run' | 'four' | 'six', ReadonlyArray<Pair>> = {
  dot: [
    ['defends', 'back to the bowler'],
    ['leaves', 'outside off'],
    ['plays and misses', 'at one outside off'],
    ['blocks', 'on the front foot'],
    ['pushes', 'straight to cover'],
    ['gets beaten', 'by the movement'],
    ['swings and misses', 'at a slower one'],
  ],
  run: [
    ['pushes', 'to mid-off'],
    ['flicks', 'to square leg'],
    ['dabs', 'down to third man'],
    ['drives', 'to long-on'],
    ['glances', 'down to fine leg'],
    ['cuts', 'to deep point'],
    ['nudges', 'into the gap at midwicket'],
    ['sweeps', 'to deep square leg'],
  ],
  four: [
    ['cover drive', 'through the covers'],
    ['straight drive', 'down the ground'],
    ['square cut', 'past point'],
    ['pull', 'through midwicket'],
    ['flick', 'through square leg'],
    ['late cut', 'down to third man'],
    ['sweep', 'to the fine leg boundary'],
    ['edge', 'past the keeper'],
    ['punch', 'through extra cover'],
  ],
  six: [
    ['lofted drive', 'over long-on'],
    ['slog sweep', 'over deep midwicket'],
    ['pull', 'over deep square leg'],
    ['straight hit', 'back over the bowler\'s head'],
    ['heave', 'over cow corner'],
    ['scoop', 'over fine leg'],
    ['lofted drive', 'over extra cover'],
  ],
};

const WICKET_SHOT: Record<DismissalKind, string> = {
  bowled: 'beaten all ends up',
  caught: 'mistimes it in the air',
  lbw: 'trapped on the pads',
  stumped: 'beaten in flight and out of the crease',
  runout: 'sent back by the partner',
  hitwicket: 'clips the stumps with the bat',
  caught_bowled: 'chips it back to the bowler',
};

const PACE_DELIVERIES: Record<Phase, ReadonlyArray<readonly [string, number]>> = {
  powerplay: [['full length', 3], ['good length', 4], ['short of a length', 2], ['bouncer', 1], ['back of a length', 2]],
  middle: [['good length', 4], ['full length', 2], ['short of a length', 2], ['slower ball', 2], ['back of a length', 2]],
  death: [['yorker', 4], ['slower ball', 3], ['full toss', 1], ['wide yorker', 1], ['good length', 1], ['bouncer', 1]],
};
const SPIN_DELIVERIES: ReadonlyArray<readonly [string, number]> = [
  ['flighted delivery', 3],
  ['googly', 2],
  ['arm ball', 2],
  ['quicker one', 2],
  ['good length ball', 3],
];

function pickDelivery(rng: Rng, bowler: Player, phase: Phase): string {
  return bowler.style === 'spin' ? rng.weighted(SPIN_DELIVERIES) : rng.weighted(PACE_DELIVERIES[phase]);
}

function rollDismissal(rng: Rng, s: SimState, bowler: Player, forceRunOut: boolean): { kind: DismissalKind; fielder: string | null } {
  const bowling = teamByCode(s.bowling);
  const keeper = bowling.players.find((p) => p.role === 'wk') ?? bowling.players[0]!;
  const others = bowling.players.filter((p) => p.name !== bowler.name);
  let kind: DismissalKind;
  if (forceRunOut) {
    kind = 'runout';
  } else {
    const spin = bowler.style === 'spin';
    kind = rng.weighted<DismissalKind>([
      ['bowled', spin ? 0.22 : 0.2],
      ['caught', spin ? 0.47 : 0.52],
      ['lbw', spin ? 0.14 : 0.11],
      ['runout', 0.07],
      ['stumped', spin ? 0.07 : 0.01],
      ['caught_bowled', 0.035],
      ['hitwicket', 0.005],
    ]);
  }
  switch (kind) {
    case 'caught': {
      const behind = rng.chance(0.28);
      return { kind, fielder: behind ? keeper.name : rng.pick(others.filter((p) => p.name !== keeper.name)).name };
    }
    case 'caught_bowled':
      return { kind, fielder: bowler.name };
    case 'stumped':
      return { kind, fielder: keeper.name };
    case 'runout':
      return { kind, fielder: rng.pick(others).name };
    default:
      return { kind, fielder: null };
  }
}

function computeResult(s: SimState): string {
  const first = s.first!;
  const chasing = teamByCode(s.batting);
  const defending = teamByCode(s.bowling);
  if (s.target != null && s.runs >= s.target) {
    return resultText({
      winner: chasing.code,
      winnerName: chasing.name,
      by: 'wickets',
      margin: s.order.length - 1 - s.wickets,
      ballsLeft: s.oversPerInnings * 6 - s.legalBalls,
    });
  }
  if (s.runs === first.runs) return resultText({ winner: null, winnerName: null, by: 'tie', margin: 0 });
  return resultText({ winner: defending.code, winnerName: defending.name, by: 'runs', margin: first.runs - s.runs });
}

/**
 * Produces the next delivery and the state that follows it. Pure and deterministic for a given (state, force):
 * the RNG state is part of `state`, so replaying from a stored state reproduces the same ball.
 */
export function nextDelivery(prev: SimState, force?: ForcedEvent): StepResult {
  if (prev.status === 'completed') throw new Error('The game is already completed');
  const s: SimState = structuredClone(prev);
  const rng = new Rng(s.rng);
  if (s.innings === 0) beginInnings(s, 1);

  const batting = teamByCode(s.batting);
  const bowling = teamByCode(s.bowling);
  const overIdx = Math.floor(s.legalBalls / 6);
  if (!s.bowlerLocked) {
    const name = chooseBowler(s, rng, overIdx);
    s.bowler = name;
    s.bowlerOvers[name] = (s.bowlerOvers[name] ?? 0) + 1;
    s.bowlerLocked = true;
  }
  const striker = s.striker!;
  const nonStriker = s.nonStriker!;
  const bowlerName = s.bowler!;
  const batP = findPlayer(batting, striker);
  const bowlP = findPlayer(bowling, bowlerName);
  const phase = phaseOf(overIdx, s.oversPerInnings);
  const wasFreeHit = s.freeHit;
  const ballNo = (s.legalBalls % 6) + 1;
  const st = s.stats[striker] ?? { runs: 0, balls: 0 };
  const intent = intentFor(s, phase, st.balls);
  const settling = st.balls < 5 ? 0.8 : st.balls < 10 ? 0.92 : 1;

  // ---- what kind of delivery is it?
  let kind: 'wide' | 'noball' | 'bye' | 'legbye' | 'bat';
  if (force) {
    kind = force === 'wide' ? 'wide' : force === 'noball' ? 'noball' : force === 'bye' ? 'bye' : force === 'legbye' ? 'legbye' : 'bat';
  } else {
    const pWide = (phase === 'death' ? MODEL.pWideDeath : MODEL.pWide) * (bowlP.style === 'spin' ? 0.7 : 1);
    const r = rng.next();
    if (r < pWide) kind = 'wide';
    else if (r < pWide + MODEL.pNoBall) kind = 'noball';
    else if (r < pWide + MODEL.pNoBall + MODEL.pBye) kind = 'bye';
    else if (r < pWide + MODEL.pNoBall + MODEL.pBye + MODEL.pLegBye) kind = 'legbye';
    else kind = 'bat';
  }

  let runsBat = 0;
  let extras = 0;
  let extraType: ExtraType | null = null;
  let legal = true;
  let dismissal: Dismissal | null = null;
  let shot: string | null = null;
  let direction: string | null = null;
  let delivery: string | null = null;

  const outcomeFromForce = (f: ForcedEvent): Outcome => (f === 'dot' ? 0 : f === 'single' ? 1 : f === 'two' ? 2 : f === 'three' ? 3 : f === 'four' ? 4 : f === 'six' ? 6 : 'W');

  const makeWicket = (forceRunOut: boolean): Dismissal => {
    const d = rollDismissal(rng, s, bowlP, forceRunOut);
    const playerOut = d.kind === 'runout' && rng.chance(0.4) ? nonStriker : striker;
    return { kind: d.kind, playerOut, fielder: d.fielder, bowlerCredited: d.kind !== 'runout' };
  };

  if (kind === 'wide') {
    legal = false;
    extraType = 'wide';
    const extra = rng.weighted<number>([[0, 0.89], [1, 0.04], [2, 0.01], [4, 0.06]]);
    extras = 1 + extra;
    delivery = rng.pick(['down the leg side', 'wide outside off', 'well wide of off stump']);
    if (extra === 0 && force !== 'wide' && rng.chance(wasFreeHit ? 0.004 : 0.012)) {
      const stumped = !wasFreeHit && rng.chance(0.7);
      if (stumped) {
        const keeper = bowling.players.find((p) => p.role === 'wk') ?? bowling.players[0]!;
        dismissal = { kind: 'stumped', playerOut: striker, fielder: keeper.name, bowlerCredited: true };
      } else {
        dismissal = makeWicket(true);
      }
      shot = WICKET_SHOT[dismissal.kind];
    }
  } else if (kind === 'bye' || kind === 'legbye') {
    extraType = kind;
    extras = kind === 'bye' ? rng.weighted<number>([[1, 0.62], [2, 0.18], [3, 0.02], [4, 0.18]]) : rng.weighted<number>([[1, 0.7], [2, 0.15], [4, 0.15]]);
    delivery = pickDelivery(rng, bowlP, phase);
  } else {
    delivery = pickDelivery(rng, bowlP, phase);
    if (kind === 'noball') {
      legal = false;
      extraType = 'noball';
      extras = 1;
    }
    const ctx: BatContext = { bat: batP.bat, bowl: bowlP.bowl, phase, intent, settling, freeHit: wasFreeHit, noWicket: kind === 'noball' };
    // A forced no-ball scores nothing off the bat (outcomeFromForce would turn it into a run out).
    const outcome: Outcome = force ? (force === 'noball' ? 0 : outcomeFromForce(force)) : rng.weighted(batWeights(ctx));
    if (outcome === 'W') {
      dismissal = makeWicket(wasFreeHit || kind === 'noball');
      shot = WICKET_SHOT[dismissal.kind];
      if (dismissal.kind === 'runout') runsBat = rng.weighted<number>([[0, 0.5], [1, 0.4], [2, 0.1]]);
    } else if (kind === 'noball' && !force && rng.chance(0.012)) {
      dismissal = makeWicket(true);
      shot = WICKET_SHOT[dismissal.kind];
      runsBat = rng.weighted<number>([[0, 0.5], [1, 0.4], [2, 0.1]]);
    } else {
      runsBat = outcome;
      const group = outcome === 0 ? PAIRS.dot : outcome === 4 ? PAIRS.four : outcome === 6 ? PAIRS.six : PAIRS.run;
      const [sh, dir] = rng.pick(group);
      shot = sh;
      direction = dir;
    }
  }

  // ---- update the innings
  const total = runsBat + extras;
  const isFour = runsBat === 4 && !dismissal;
  const isSix = runsBat === 6 && !dismissal;
  s.runs += total;
  if (legal) s.legalBalls += 1;
  if (extraType !== 'wide') {
    st.balls += 1;
  }
  st.runs += runsBat;
  s.stats[striker] = st;
  const meta: StepMeta = { batterRuns: st.runs, batterBalls: st.balls, milestone: null };
  if (st.runs - runsBat < 50 && st.runs >= 50 && st.runs < 100) meta.milestone = 50;
  if (st.runs - runsBat < 100 && st.runs >= 100) meta.milestone = 100;

  // Runs the batters physically ran decide whether they cross; boundaries are always even.
  const runsRun = extraType === 'wide' ? extras - 1 : extraType === 'bye' || extraType === 'legbye' ? extras : runsBat;
  let newStriker: string | null = striker;
  let newNon: string | null = nonStriker;
  if (runsRun % 2 === 1) [newStriker, newNon] = [newNon, newStriker];
  if (dismissal) {
    const out = dismissal.playerOut;
    const outTally = s.stats[out] ?? { runs: 0, balls: 0 };
    meta.outRuns = outTally.runs;
    meta.outBalls = outTally.balls;
    const replacement = s.nextIn < s.order.length ? s.order[s.nextIn++]! : null;
    if (newStriker === out) newStriker = replacement;
    else if (newNon === out) newNon = replacement;
    s.wickets += 1;
  }
  const overDone = legal && s.legalBalls % 6 === 0;
  if (overDone) [newStriker, newNon] = [newNon, newStriker];
  if (overDone) {
    s.lastOverBowler = bowlerName;
    s.bowlerLocked = false;
  }
  s.freeHit = extraType === 'noball' ? true : legal ? false : wasFreeHit;

  const allOut = s.wickets >= s.order.length - 1;
  const oversDone = s.legalBalls >= s.oversPerInnings * 6;
  const chased = s.innings === 2 && s.target != null && s.runs >= s.target;
  const inningsEnd = allOut || oversDone || chased;

  const score: ScoreSnap = {
    runs: s.runs,
    wickets: s.wickets,
    legalBalls: s.legalBalls,
    overs: oversString(s.legalBalls),
    runRate: runRate(s.runs, s.legalBalls),
  };
  const target = s.innings === 2 ? s.target : null;
  const innings = s.innings;
  let matchEnd = false;
  let result: string | null = null;
  const crease = inningsEnd ? { striker: null, nonStriker: null } : { striker: newStriker, nonStriker: newNon };
  s.striker = newStriker;
  s.nonStriker = newNon;

  if (inningsEnd) {
    if (s.innings === 1) {
      s.first = { runs: s.runs, wickets: s.wickets, legalBalls: s.legalBalls };
      beginInnings(s, 2);
    } else {
      matchEnd = true;
      result = computeResult(s);
      s.status = 'completed';
    }
  }
  s.rng = rng.state;

  const out: Delivery = {
    game: s.game,
    innings,
    over: overIdx,
    ball: ballNo,
    legal,
    battingTeam: batting.code,
    bowlingTeam: bowling.code,
    batter: striker,
    nonStriker,
    bowler: bowlerName,
    runs: runsBat,
    extras,
    extraType,
    total,
    isFour,
    isSix,
    wicket: dismissal != null,
    dismissal,
    freeHit: wasFreeHit,
    shot,
    direction,
    delivery,
    score,
    target,
    crease,
    inningsEnd,
    matchEnd,
    result,
  };
  return { state: s, delivery: out, meta };
}

/** Where the next delivery will be bowled, and which over a fan may still predict. */
export interface Position {
  game: number;
  innings: number;
  over: number;
  /** The over already has at least one delivery. */
  started: boolean;
}

export function positionOf(s: SimState): Position {
  const innings = s.innings === 0 ? 1 : s.innings;
  return { game: s.game, innings, over: s.innings === 0 ? 0 : Math.floor(s.legalBalls / 6), started: s.innings === 0 ? false : s.bowlerLocked };
}

/** True when (innings, over) of the current game has already started (or finished). */
export function isOverStarted(s: SimState, innings: number, over: number): boolean {
  const pos = positionOf(s);
  if (innings < pos.innings) return true;
  if (innings > pos.innings) return false;
  if (over < pos.over) return true;
  if (over > pos.over) return false;
  return pos.started;
}

/** The first over that fans can still predict. null if the game has no more overs. */
export function nextOpenOver(s: SimState): { innings: number; over: number } | null {
  if (s.status === 'completed') return null;
  const pos = positionOf(s);
  let { innings, over } = pos;
  if (pos.started) over += 1;
  if (over >= s.oversPerInnings) {
    if (innings >= 2) return null;
    innings += 1;
    over = 0;
  }
  return { innings, over };
}
