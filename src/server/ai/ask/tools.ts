import { BALLS_PER_OVER, dismissalKindLabel, oversString, requiredRate } from '../../../shared/cricket';
import type { BatterLine, BowlerLine, InningsCard, OverLine } from '../../../shared/scoreboard';
import { TEAM_BY_CODE } from '../../../shared/teams';
import type { Ball } from '../../../shared/types';
import type {
  BallEntry,
  BatterEntry,
  BowlerEntry,
  ChaseFacts,
  DismissalEntry,
  Facts,
  GameCtx,
  InningsLine,
  OverEntry,
  Plan,
  PlanParams,
  Scope,
} from './types';

const tn = (ctx: GameCtx, code: string): string => ctx.roster.teamName(code);
const sum = (xs: number[]): number => xs.reduce((a, b) => a + b, 0);
const clamp = (n: number, lo: number, hi: number): number => Math.max(lo, Math.min(hi, n));

/** Which innings a team batted in (side 'bat') or bowled in (side 'bowl'). */
function inningsOfTeam(ctx: GameCtx, team: string, side: 'bat' | 'bowl'): number {
  return (side === 'bat') === (team === ctx.teams[0]) ? 1 : 2;
}

interface Selection {
  cards: InningsCard[];
  scope: Scope;
  pending: Extract<Facts, { kind: 'innings_not_started' }> | null;
}

/** The innings a question is about. A team filter wins over an innings filter that contradicts it. */
function select(ctx: GameCtx, p: { team?: string; innings?: number; side?: 'bat' | 'bowl' }): Selection {
  const side = p.side ?? 'bat';
  let want: number | null = p.innings ?? null;
  if (p.team) want = inningsOfTeam(ctx, p.team, side);
  let cards = ctx.state.innings;
  let pending: Selection['pending'] = null;
  if (want !== null) {
    cards = cards.filter((c) => c.innings === want);
    if (cards.length === 0) pending = { kind: 'innings_not_started', innings: want, teamName: p.team ? tn(ctx, p.team) : null };
  }
  const teamName = p.team ? tn(ctx, p.team) : null;
  return { cards, pending, scope: { innings: want, team: p.team ?? null, teamName, side } };
}

const ballsOf = (ctx: GameCtx, c: InningsCard): Ball[] => ctx.byInnings.get(c.innings) ?? [];

function line(ctx: GameCtx, c: InningsCard): InningsLine {
  return {
    innings: c.innings,
    team: c.battingTeam,
    teamName: tn(ctx, c.battingTeam),
    runs: c.runs,
    wickets: c.wickets,
    overs: c.overs,
    legalBalls: c.legalBalls,
    runRate: c.runRate,
    finished: c.finished,
  };
}

function chaseOf(ctx: GameCtx): ChaseFacts | null {
  const cards = ctx.state.innings;
  const first = cards[0];
  if (!first) return null;
  if (ctx.phase === 'second_innings' && ctx.state.chase && cards[1]) {
    const c = ctx.state.chase;
    const team = cards[1].battingTeam;
    return { team, teamName: tn(ctx, team), target: c.target, runsNeeded: c.runsNeeded, ballsLeft: c.ballsLeft, oversLeft: oversString(c.ballsLeft), requiredRate: c.requiredRate, notStarted: false };
  }
  if (ctx.phase === 'innings_break') {
    const total = ctx.oversPerInnings * BALLS_PER_OVER;
    const target = first.runs + 1;
    return {
      team: first.bowlingTeam,
      teamName: tn(ctx, first.bowlingTeam),
      target,
      runsNeeded: target,
      ballsLeft: total,
      oversLeft: oversString(total),
      requiredRate: requiredRate(target, total),
      notStarted: true,
    };
  }
  return null;
}

function batterEntry(ctx: GameCtx, c: InningsCard, b: BatterLine, rank = 0): BatterEntry {
  const atCrease = !c.finished && (c.striker === b.name || c.nonStriker === b.name);
  return {
    rank,
    name: b.name,
    team: c.battingTeam,
    teamName: tn(ctx, c.battingTeam),
    innings: c.innings,
    runs: b.runs,
    balls: b.balls,
    fours: b.fours,
    sixes: b.sixes,
    strikeRate: b.strikeRate,
    out: b.out,
    howOut: b.howOut,
    status: b.out ? 'out' : atCrease ? 'batting' : 'not_out',
  };
}

function findBatter(ctx: GameCtx, name: string): BatterEntry {
  for (const c of ctx.state.innings) {
    const b = c.batters.find((x) => x.name === name);
    if (b) return batterEntry(ctx, c, b);
  }
  const team = ctx.roster.get(name)?.team ?? '';
  const innings = team ? inningsOfTeam(ctx, team, 'bat') : 1;
  const card = ctx.state.innings.find((c) => c.innings === innings);
  return {
    rank: 0,
    name,
    team,
    teamName: team ? tn(ctx, team) : '',
    innings,
    runs: 0,
    balls: 0,
    fours: 0,
    sixes: 0,
    strikeRate: 0,
    out: false,
    howOut: null,
    status: card?.finished ? 'did_not_bat' : 'yet_to_bat',
  };
}

function bowlerEntry(ctx: GameCtx, c: InningsCard, b: BowlerLine, rank = 0): BowlerEntry {
  return {
    rank,
    name: b.name,
    team: c.bowlingTeam,
    teamName: tn(ctx, c.bowlingTeam),
    innings: c.innings,
    bowled: true,
    overs: b.overs,
    legalBalls: b.legalBalls,
    maidens: b.maidens,
    runs: b.runs,
    wickets: b.wickets,
    economy: b.economy,
    dots: b.dots,
    wides: b.wides,
    noBalls: b.noBalls,
  };
}

function findBowler(ctx: GameCtx, name: string): BowlerEntry {
  for (const c of ctx.state.innings) {
    const b = c.bowlers.find((x) => x.name === name);
    if (b) return bowlerEntry(ctx, c, b);
  }
  const team = ctx.roster.get(name)?.team ?? '';
  return {
    rank: 0,
    name,
    team,
    teamName: team ? tn(ctx, team) : '',
    innings: team ? inningsOfTeam(ctx, team, 'bowl') : 2,
    bowled: false,
    overs: '0.0',
    legalBalls: 0,
    maidens: 0,
    runs: 0,
    wickets: 0,
    economy: 0,
    dots: 0,
    wides: 0,
    noBalls: 0,
  };
}

function overEntry(ctx: GameCtx, c: InningsCard, o: OverLine): OverEntry {
  return {
    innings: c.innings,
    team: c.battingTeam,
    teamName: tn(ctx, c.battingTeam),
    over: o.over + 1,
    runs: o.runs,
    wickets: o.wickets,
    legalBalls: o.legalBalls,
    bowler: o.bowler,
    complete: o.complete,
    closed: o.closed,
  };
}

function dismissalEntry(ctx: GameCtx, c: InningsCard, b: Ball): DismissalEntry {
  const d = b.dismissal!;
  const bat = c.batters.find((x) => x.name === d.playerOut);
  return {
    innings: c.innings,
    team: c.battingTeam,
    teamName: tn(ctx, c.battingTeam),
    player: d.playerOut,
    kind: dismissalKindLabel(d.kind),
    bowler: d.bowlerCredited ? b.bowler : null,
    fielder: d.fielder,
    runs: bat?.runs ?? 0,
    balls: bat?.balls ?? 0,
    atScore: `${b.score.runs}/${b.score.wickets}`,
    over: b.score.overs,
  };
}

/** Rank 1 for the best entry; entries that tie share a rank. */
function ranked<T>(sorted: T[], better: (a: T, b: T) => boolean): Array<T & { rank: number }> {
  return sorted.map((e) => ({ ...e, rank: 1 + sorted.filter((x) => better(x, e)).length }));
}

function score(ctx: GameCtx, p: PlanParams, label: 'score' | 'total'): Facts {
  const sel = select(ctx, p);
  if (sel.pending) return sel.pending;
  const filtered = p.team !== undefined || p.innings !== undefined;
  let cards = sel.cards;
  if (!filtered && label === 'score' && ctx.phase !== 'completed' && ctx.state.current) cards = [ctx.state.current];
  return { kind: 'score', label, phase: ctx.phase, lines: cards.map((c) => line(ctx, c)), chase: chaseOf(ctx), result: ctx.state.result, focusTeamName: sel.scope.teamName };
}

function runRateFacts(ctx: GameCtx, p: PlanParams): Facts {
  const sel = select(ctx, p);
  if (sel.pending) return sel.pending;
  const filtered = p.team !== undefined || p.innings !== undefined;
  const cards = !filtered && ctx.phase !== 'completed' && ctx.state.current ? [ctx.state.current] : sel.cards;
  return { kind: 'run_rate', phase: ctx.phase, lines: cards.map((c) => line(ctx, c)), chase: chaseOf(ctx) };
}

function requiredRateFacts(ctx: GameCtx): Facts {
  const cur = ctx.state.current;
  return { kind: 'required_rate', phase: ctx.phase, lines: cur ? [line(ctx, cur)] : [], chase: chaseOf(ctx), result: ctx.state.result };
}

function topScorer(ctx: GameCtx, p: PlanParams): Facts {
  const sel = select(ctx, { ...p, side: 'bat' });
  if (sel.pending) return sel.pending;
  const all = sel.cards.flatMap((c) => c.batters.map((b) => batterEntry(ctx, c, b)));
  const sorted = [...all].sort((a, b) => b.runs - a.runs || a.balls - b.balls);
  const maxRuns = sorted[0]?.runs ?? 0;
  const n = clamp(p.n ?? 1, 1, 5);
  const threshold = p.threshold ?? null;
  const better = (a: BatterEntry, b: BatterEntry): boolean => a.runs > b.runs;
  if (threshold !== null) {
    const hit = ranked(sorted.filter((e) => e.runs >= threshold), better);
    const top = ranked(sorted.filter((e) => e.runs === maxRuns && maxRuns > 0), better).slice(0, 1);
    return { kind: 'top_scorer', scope: sel.scope, leaders: top, tie: false, others: 0, n: 1, maxRuns, threshold, reached: hit.slice(0, 5), reachedOthers: Math.max(hit.length - 5, 0) };
  }
  if (n > 1) {
    const list = ranked(sorted.filter((e) => e.runs > 0), better).slice(0, n);
    return { kind: 'top_scorer', scope: sel.scope, leaders: list, tie: false, others: 0, n, maxRuns, threshold: null, reached: [], reachedOthers: 0 };
  }
  const tied = ranked(sorted.filter((e) => e.runs === maxRuns && maxRuns > 0), better);
  return {
    kind: 'top_scorer',
    scope: sel.scope,
    leaders: tied.slice(0, 3),
    tie: tied.length > 1,
    others: Math.max(tied.length - 3, 0),
    n: 1,
    maxRuns,
    threshold: null,
    reached: [],
    reachedOthers: 0,
  };
}

const MIN_LEADER_OVERS = 2;
const MIN_LEADER_BALLS = 10;

function rateLeaders(ctx: GameCtx, p: PlanParams, metric: NonNullable<PlanParams['rankBy']>): Facts {
  const conceded = metric === 'runs_conceded';
  const economy = metric !== 'strike_rate';
  const minimum = conceded ? 0 : economy ? MIN_LEADER_OVERS : MIN_LEADER_BALLS;
  const sel = select(ctx, { ...p, side: economy ? 'bowl' : 'bat' });
  if (sel.pending) return sel.pending;
  // For runs conceded the mode is literal (most / least runs); for a rate it says which end is better.
  const best = conceded ? p.mode === 'least' : p.mode !== 'least';
  const all = economy
    ? sel.cards.flatMap((c) => c.bowlers.filter((b) => b.legalBalls >= minimum * 6).map((b) => ({ name: b.name, teamName: tn(ctx, c.bowlingTeam), value: conceded ? b.runs : b.economy, runs: b.runs, volume: b.overs })))
    : sel.cards.flatMap((c) => c.batters.filter((b) => b.balls >= minimum).map((b) => ({ name: b.name, teamName: tn(ctx, c.battingTeam), value: b.strikeRate, runs: b.runs, volume: String(b.balls) })));
  const lowWins = economy === best;
  const values = all.map((e) => e.value);
  const value = values.length === 0 ? 0 : lowWins ? Math.min(...values) : Math.max(...values);
  const tied = all.filter((e) => e.value === value);
  return { kind: 'rate_leaders', metric, best, scope: sel.scope, minimum, value, leaders: tied.slice(0, 3), others: Math.max(tied.length - 3, 0) };
}

function topBowler(ctx: GameCtx, p: PlanParams): Facts {
  const sel = select(ctx, { ...p, side: 'bowl' });
  if (sel.pending) return sel.pending;
  const all = sel.cards.flatMap((c) => c.bowlers.map((b) => bowlerEntry(ctx, c, b)));
  const sorted = [...all].sort((a, b) => b.wickets - a.wickets || a.runs - b.runs || b.legalBalls - a.legalBalls);
  const maxWickets = sorted[0]?.wickets ?? 0;
  const n = clamp(p.n ?? 1, 1, 5);
  const better = (a: BowlerEntry, b: BowlerEntry): boolean => a.wickets > b.wickets || (a.wickets === b.wickets && a.runs < b.runs);
  if (n > 1) {
    const list = ranked(sorted.filter((e) => e.wickets > 0), better).slice(0, n);
    return { kind: 'top_bowler', scope: sel.scope, leaders: list, tie: false, others: 0, n, maxWickets };
  }
  const tied = ranked(sorted.filter((e) => e.wickets === maxWickets && maxWickets > 0), (a, b) => a.wickets > b.wickets);
  return { kind: 'top_bowler', scope: sel.scope, leaders: tied.slice(0, 3), tie: tied.length > 1, others: Math.max(tied.length - 3, 0), n: 1, maxWickets };
}

function wickets(ctx: GameCtx, p: PlanParams): Facts {
  const side = p.side ?? 'bat';
  const sel = select(ctx, { team: p.team, innings: p.innings, side });
  if (sel.pending) return sel.pending;
  return {
    kind: 'wickets',
    side,
    lines: sel.cards.map((c) => {
      const size = TEAM_BY_CODE[c.battingTeam]?.players.length ?? 11;
      const team = side === 'bat' ? c.battingTeam : c.bowlingTeam;
      return { innings: c.innings, team, teamName: tn(ctx, team), wickets: c.wickets, inHand: Math.max(size - 1 - c.wickets, 0), finished: c.finished };
    }),
  };
}

function fallOfWickets(ctx: GameCtx, p: PlanParams): Facts {
  const sel = select(ctx, { team: p.team, innings: p.innings, side: 'bat' });
  if (sel.pending) return sel.pending;
  return {
    kind: 'fall_of_wickets',
    innings: sel.cards.map((c) => ({
      innings: c.innings,
      team: c.battingTeam,
      teamName: tn(ctx, c.battingTeam),
      wickets: c.wickets,
      fow: c.fow.map((f) => ({ wicket: f.wicket, runs: f.runs, player: f.player, over: f.over })),
    })),
  };
}

function boundaries(ctx: GameCtx, p: PlanParams): Facts {
  const metric = p.metric === 'fours' ? 'fours' : p.metric === 'sixes' ? 'sixes' : 'both';
  const side = p.side ?? 'bat';
  const sel = select(ctx, { team: p.team, innings: p.innings, side });
  if (sel.pending) return sel.pending;
  const inScope = sel.cards.flatMap((c) => ballsOf(ctx, c));
  const fours = inScope.filter((b) => b.isFour).length;
  const sixes = inScope.filter((b) => b.isSix).length;
  const byTeam = sel.cards.map((c) => {
    const bs = ballsOf(ctx, c);
    return { team: c.battingTeam, teamName: tn(ctx, c.battingTeam), fours: bs.filter((b) => b.isFour).length, sixes: bs.filter((b) => b.isSix).length };
  });
  const name = p.players?.[0];
  let player: Extract<Facts, { kind: 'boundaries' }>['player'] = null;
  if (name) {
    const role = p.role === 'bowl' ? 'bowl' : 'bat';
    const mine = ctx.balls.filter((b) => (role === 'bowl' ? b.bowler : b.batter) === name);
    const team = ctx.roster.get(name)?.team ?? '';
    player = { name, team, teamName: team ? tn(ctx, team) : '', role, fours: mine.filter((b) => b.isFour).length, sixes: mine.filter((b) => b.isSix).length };
  }
  let most: Extract<Facts, { kind: 'boundaries' }>['most'] = null;
  if (p.mode === 'most' && !name) {
    const counts = new Map<string, { team: string; count: number }>();
    for (const b of inScope) {
      const k = side === 'bowl' || p.role === 'bowl' ? b.bowler : b.batter;
      const add = metric === 'fours' ? Number(b.isFour) : metric === 'sixes' ? Number(b.isSix) : Number(b.isFour || b.isSix);
      if (add === 0) continue;
      const cur = counts.get(k);
      if (cur) cur.count += add;
      else counts.set(k, { team: side === 'bowl' || p.role === 'bowl' ? b.bowlingTeam : b.battingTeam, count: add });
    }
    const top = Math.max(0, ...[...counts.values()].map((v) => v.count));
    const entries = [...counts.entries()].filter(([, v]) => v.count === top && top > 0).map(([n, v]) => ({ name: n, team: v.team, teamName: tn(ctx, v.team), count: v.count }));
    most = { entries: entries.slice(0, 3), others: Math.max(entries.length - 3, 0), count: top };
  }
  let last: Extract<Facts, { kind: 'boundaries' }>['last'] = null;
  if (p.mode === 'last') {
    const mine = name ? (p.role === 'bowl' ? inScope.filter((b) => b.bowler === name) : inScope.filter((b) => b.batter === name)) : inScope;
    const hit = [...mine].reverse().find((b) => (metric === 'fours' ? b.isFour : metric === 'sixes' ? b.isSix : b.isFour || b.isSix));
    if (hit) last = { ball: `${hit.over}.${hit.ball}`, kind: hit.isSix ? 'six' : 'four', batter: hit.batter, bowler: hit.bowler, innings: hit.innings, teamName: tn(ctx, hit.battingTeam) };
  }
  return { kind: 'boundaries', metric, scope: sel.scope, fours, sixes, byTeam, player, most, lastQuery: p.mode === 'last', last };
}

function extras(ctx: GameCtx, p: PlanParams): Facts {
  const side = p.side ?? 'bat';
  const sel = select(ctx, { team: p.team, innings: p.innings, side });
  if (sel.pending) return sel.pending;
  const inScope = sel.cards.flatMap((c) => ballsOf(ctx, c));
  const bowlerName = p.players?.[0];
  let bowler: Extract<Facts, { kind: 'extras' }>['bowler'] = null;
  if (bowlerName) {
    const mine = ctx.balls.filter((b) => b.bowler === bowlerName);
    const team = ctx.roster.get(bowlerName)?.team ?? '';
    bowler = {
      name: bowlerName,
      team,
      teamName: team ? tn(ctx, team) : '',
      wides: sum(mine.filter((b) => b.extraType === 'wide').map((b) => b.extras)),
      wideBalls: mine.filter((b) => b.extraType === 'wide').length,
      noBalls: mine.filter((b) => b.extraType === 'noball').length,
    };
  }
  return {
    kind: 'extras',
    metric: p.metric && p.metric !== 'fours' && p.metric !== 'sixes' ? p.metric : 'all',
    scope: sel.scope,
    total: sum(sel.cards.map((c) => c.extras.total)),
    wides: sum(sel.cards.map((c) => c.extras.wides)),
    wideBalls: inScope.filter((b) => b.extraType === 'wide').length,
    noBalls: sum(sel.cards.map((c) => c.extras.noBalls)),
    byes: sum(sel.cards.map((c) => c.extras.byes)),
    legByes: sum(sel.cards.map((c) => c.extras.legByes)),
    byTeam: sel.cards.map((c) => ({
      team: c.battingTeam,
      teamName: tn(ctx, c.battingTeam),
      total: c.extras.total,
      wides: c.extras.wides,
      noBalls: c.extras.noBalls,
      byes: c.extras.byes,
      legByes: c.extras.legByes,
    })),
    bowler,
  };
}

function overRuns(ctx: GameCtx, p: PlanParams): Facts {
  const sel = select(ctx, { team: p.team, innings: p.innings, side: 'bat' });
  if (sel.pending) return sel.pending;
  const want = p.over ?? 'last';
  if (typeof want === 'number') {
    const entries = sel.cards.flatMap((c) => c.overLines.filter((o) => o.over === want - 1).map((o) => overEntry(ctx, c, o)));
    return { kind: 'over_runs', selector: 'number', entries, missing: entries.length === 0 ? { over: want, innings: sel.scope.innings } : null, requested: want };
  }
  if (want === 'current') {
    const c = sel.cards[sel.cards.length - 1];
    const o = c?.overLines[c.overLines.length - 1];
    return { kind: 'over_runs', selector: 'current', entries: c && o ? [overEntry(ctx, c, o)] : [], missing: null, requested: 1 };
  }
  const n = clamp(p.n ?? 1, 1, 5);
  const picked: OverEntry[] = [];
  for (let i = sel.cards.length - 1; i >= 0 && picked.length < n; i--) {
    const c = sel.cards[i]!;
    for (let j = c.overLines.length - 1; j >= 0 && picked.length < n; j--) {
      const o = c.overLines[j]!;
      if (o.closed) picked.unshift(overEntry(ctx, c, o));
    }
  }
  return { kind: 'over_runs', selector: 'last', entries: picked, missing: null, requested: n };
}

function bestOver(ctx: GameCtx, p: PlanParams): Facts {
  const sel = select(ctx, { team: p.team, innings: p.innings, side: 'bat' });
  if (sel.pending) return sel.pending;
  const mode = p.mode === 'least' ? 'least' : 'most';
  const closed = sel.cards.flatMap((c) => c.overLines.filter((o) => o.closed).map((o) => overEntry(ctx, c, o)));
  const target = closed.length === 0 ? 0 : mode === 'most' ? Math.max(...closed.map((e) => e.runs)) : Math.min(...closed.map((e) => e.runs));
  const entries = closed.filter((e) => e.runs === target);
  return { kind: 'best_over', mode, scope: sel.scope, entries: entries.slice(0, 3), tieCount: entries.length, runs: target };
}

function lastBalls(ctx: GameCtx, p: PlanParams): Facts {
  const entry = (b: Ball): BallEntry => ({
    ball: `${b.over}.${b.ball}`,
    innings: b.innings,
    bowler: b.bowler,
    batter: b.batter,
    runs: b.runs,
    extras: b.extras,
    extraType: b.extraType,
    total: b.total,
    isFour: b.isFour,
    isSix: b.isSix,
    wicket: b.wicket && b.dismissal ? { player: b.dismissal.playerOut, kind: dismissalKindLabel(b.dismissal.kind), fielder: b.dismissal.fielder } : null,
    scoreAfter: `${b.score.runs}/${b.score.wickets}`,
  });
  if (p.ball) {
    const hits = ctx.balls.filter((b) => `${b.over}.${b.ball}` === p.ball && (p.innings === undefined || b.innings === p.innings));
    return { kind: 'last_balls', n: hits.length, notation: p.ball, balls: hits.map(entry) };
  }
  const n = clamp(p.n ?? 1, 1, 12);
  const balls = ctx.balls.slice(-n).map(entry);
  return { kind: 'last_balls', n: balls.length, notation: null, balls };
}

function currentBatters(ctx: GameCtx): Facts {
  const c = ctx.state.current!;
  const finished = c.finished;
  const entry = (name: string | null): BatterEntry | null => {
    const b = name ? c.batters.find((x) => x.name === name) : undefined;
    return b ? batterEntry(ctx, c, b) : null;
  };
  return {
    kind: 'current_batters',
    innings: c.innings,
    team: c.battingTeam,
    teamName: tn(ctx, c.battingTeam),
    finished,
    striker: finished ? null : entry(c.striker),
    nonStriker: finished ? null : entry(c.nonStriker),
  };
}

function currentBowler(ctx: GameCtx): Facts {
  const c = ctx.state.current!;
  const last = ctx.balls[ctx.balls.length - 1]!;
  const b = c.bowlers.find((x) => x.name === c.bowler);
  return {
    kind: 'current_bowler',
    innings: c.innings,
    team: c.bowlingTeam,
    teamName: tn(ctx, c.bowlingTeam),
    finished: c.finished,
    overJustEnded: last.legal && last.ball === BALLS_PER_OVER,
    bowler: b ? bowlerEntry(ctx, c, b) : null,
  };
}

/** Runs between wickets, from the deliveries: the pair that batted together and what they added. */
function stands(ctx: GameCtx, c: InningsCard): Array<{ runs: number; balls: number; batters: string[]; wicket: number | null }> {
  const out: Array<{ runs: number; balls: number; batters: string[]; wicket: number | null }> = [];
  let cur: { runs: number; balls: number; batters: string[] } | null = null;
  let wk = 0;
  for (const b of ballsOf(ctx, c)) {
    if (!cur) cur = { runs: 0, balls: 0, batters: [b.batter, b.nonStriker] };
    cur.runs += b.total;
    if (b.legal) cur.balls += 1;
    if (b.wicket) {
      wk += 1;
      out.push({ ...cur, wicket: wk });
      cur = null;
    }
  }
  if (cur) out.push({ ...cur, wicket: null });
  return out;
}

function partnership(ctx: GameCtx, p: PlanParams): Facts {
  const sel = select(ctx, { team: p.team, innings: p.innings, side: 'bat' });
  if (sel.pending) return sel.pending;
  const empty = { innings: 1, team: '', teamName: '', finished: false, runs: 0, balls: 0, batters: [] as string[], wicket: null, found: false };
  if (p.mode === 'pair') {
    const wanted = p.players ?? [];
    let best: { c: InningsCard; s: ReturnType<typeof stands>[number] } | null = null;
    for (const c of ctx.state.innings) {
      for (const s of stands(ctx, c)) if (wanted.every((n) => s.batters.includes(n)) && (!best || s.runs > best.s.runs)) best = { c, s };
    }
    if (!best) return { kind: 'partnership', mode: 'pair', ...empty, batters: wanted };
    return { kind: 'partnership', mode: 'pair', innings: best.c.innings, team: best.c.battingTeam, teamName: tn(ctx, best.c.battingTeam), finished: best.c.finished, runs: best.s.runs, balls: best.s.balls, batters: best.s.batters, wicket: best.s.wicket, found: true };
  }
  if (p.mode === 'first') {
    const c = (p.team || p.innings ? sel.cards[sel.cards.length - 1] : ctx.state.current) ?? ctx.state.current!;
    const s = stands(ctx, c)[0];
    if (!s) return { kind: 'partnership', mode: 'first', ...empty, innings: c.innings, team: c.battingTeam, teamName: tn(ctx, c.battingTeam) };
    return {
      kind: 'partnership',
      mode: 'first',
      innings: c.innings,
      team: c.battingTeam,
      teamName: tn(ctx, c.battingTeam),
      finished: c.finished,
      runs: s.runs,
      balls: s.balls,
      batters: s.batters,
      wicket: s.wicket,
      found: true,
    };
  }
  if (p.mode === 'best') {
    let best: { c: InningsCard; s: ReturnType<typeof stands>[number] } | null = null;
    for (const c of sel.cards) for (const s of stands(ctx, c)) if (!best || s.runs > best.s.runs) best = { c, s };
    if (!best) return { kind: 'partnership', mode: 'best', ...empty };
    return {
      kind: 'partnership',
      mode: 'best',
      innings: best.c.innings,
      team: best.c.battingTeam,
      teamName: tn(ctx, best.c.battingTeam),
      finished: best.c.finished,
      runs: best.s.runs,
      balls: best.s.balls,
      batters: best.s.batters,
      wicket: best.s.wicket,
      found: true,
    };
  }
  const c = (p.team || p.innings ? sel.cards[sel.cards.length - 1] : ctx.state.current) ?? ctx.state.current!;
  const last = stands(ctx, c).at(-1);
  const open = last && last.wicket === null ? last : null;
  const batters = c.finished ? (open ? open.batters : []) : [c.striker, c.nonStriker].filter((x): x is string => !!x);
  return {
    kind: 'partnership',
    mode: 'current',
    innings: c.innings,
    team: c.battingTeam,
    teamName: tn(ctx, c.battingTeam),
    finished: c.finished,
    runs: open ? open.runs : 0,
    balls: open ? open.balls : 0,
    batters,
    wicket: null,
    found: true,
  };
}

function matchStatus(ctx: GameCtx, p: PlanParams): Facts {
  const chase = chaseOf(ctx);
  const cur = ctx.state.current;
  let ballsLeft: number | null = null;
  let inningsInPlay: number | null = null;
  if (ctx.phase === 'first_innings' && cur) {
    ballsLeft = Math.max(ctx.oversPerInnings * BALLS_PER_OVER - cur.legalBalls, 0);
    inningsInPlay = 1;
  } else if (ctx.phase === 'second_innings' && chase) {
    ballsLeft = chase.ballsLeft;
    inningsInPlay = 2;
  }
  return {
    kind: 'match_status',
    focus: p.focus ?? null,
    phase: ctx.phase,
    lines: ctx.state.innings.map((c) => line(ctx, c)),
    chase,
    result: ctx.state.result,
    ballsLeft,
    oversLeft: ballsLeft === null ? null : oversString(ballsLeft),
    inningsInPlay,
  };
}

function dotBalls(ctx: GameCtx, p: PlanParams): Facts {
  const side = p.side ?? 'bat';
  const sel = select(ctx, { team: p.team, innings: p.innings, side });
  if (sel.pending) return sel.pending;
  // Same definition as the scoreboard's bowler "dots": a legal delivery with nothing off the bat (byes count).
  const isDot = (b: Ball): boolean => b.legal && b.runs === 0;
  const count = (bs: Ball[]) => ({ dots: bs.filter(isDot).length, legalBalls: bs.filter((b) => b.legal).length });
  const inScope = sel.cards.flatMap((c) => ballsOf(ctx, c));
  const total = count(inScope);
  const name = p.players?.[0];
  let player: Extract<Facts, { kind: 'dot_balls' }>['player'] = null;
  if (name) {
    const role = p.role ?? (ctx.balls.some((b) => b.bowler === name) ? 'bowl' : 'bat');
    const mine = ctx.balls.filter((b) => (role === 'bowl' ? b.bowler : b.batter) === name);
    const team = ctx.roster.get(name)?.team ?? '';
    player = { name, team, teamName: team ? tn(ctx, team) : '', role, ...count(mine) };
  }
  return {
    kind: 'dot_balls',
    scope: sel.scope,
    dots: total.dots,
    legalBalls: total.legalBalls,
    percent: total.legalBalls > 0 ? Math.round((total.dots * 100) / total.legalBalls) : 0,
    byTeam: sel.cards.map((c) => {
      const team = side === 'bat' ? c.battingTeam : c.bowlingTeam;
      return { team, teamName: tn(ctx, team), ...count(ballsOf(ctx, c)) };
    }),
    player,
  };
}

function powerplay(ctx: GameCtx, p: PlanParams): Facts {
  const sel = select(ctx, { team: p.team, innings: p.innings, side: 'bat' });
  if (sel.pending) return sel.pending;
  const ppOvers = Math.min(6, ctx.oversPerInnings);
  return {
    kind: 'powerplay',
    scope: sel.scope,
    overs: ppOvers,
    lines: sel.cards.map((c) => {
      const bs = ballsOf(ctx, c).filter((b) => b.over < ppOvers);
      const legalBalls = bs.filter((b) => b.legal).length;
      return {
        innings: c.innings,
        team: c.battingTeam,
        teamName: tn(ctx, c.battingTeam),
        runs: sum(bs.map((b) => b.total)),
        wickets: bs.filter((b) => b.wicket).length,
        legalBalls,
        overs: oversString(legalBalls),
        complete: legalBalls >= ppOvers * BALLS_PER_OVER || c.finished,
      };
    }),
  };
}

function dismissal(ctx: GameCtx, p: PlanParams): Facts {
  const filtered = p.team !== undefined || p.innings !== undefined;
  const sel = select(ctx, { team: p.team, innings: p.innings, side: 'bat' });
  if (sel.pending) return sel.pending;
  const name = p.players?.[0];
  const scoped = filtered ? sel.cards : ctx.state.current ? [ctx.state.current] : [];
  const wicketBalls = (cards: InningsCard[]) => cards.flatMap((c) => ballsOf(ctx, c).filter((b) => b.wicket && b.dismissal).map((b) => ({ c, b })));
  if (name) {
    const hit = wicketBalls(ctx.state.innings).find(({ b }) => b.dismissal!.playerOut === name);
    return { kind: 'dismissal', mode: 'player', scope: sel.scope, entries: hit ? [dismissalEntry(ctx, hit.c, hit.b)] : [], player: findBatter(ctx, name), none: !hit };
  }
  const all = wicketBalls(scoped);
  if (p.mode === 'last') {
    const lastHit = wicketBalls(filtered ? sel.cards : ctx.state.innings).at(-1);
    return { kind: 'dismissal', mode: 'last', scope: sel.scope, entries: lastHit ? [dismissalEntry(ctx, lastHit.c, lastHit.b)] : [], player: null, none: !lastHit };
  }
  return { kind: 'dismissal', mode: 'all', scope: sel.scope, entries: all.map(({ c, b }) => dismissalEntry(ctx, c, b)), player: null, none: all.length === 0 };
}

function players(ctx: GameCtx, p: PlanParams): Facts {
  const codes = p.team ? [p.team] : ctx.teams;
  if (p.group === 'yet_to_bat') {
    return {
      kind: 'players',
      group: 'yet_to_bat',
      teams: codes.map((code) => {
        const card = ctx.state.innings.find((c) => c.battingTeam === code);
        const names = card ? card.yetToBat : ctx.roster.namesOf(code);
        return { code, name: tn(ctx, code), players: names };
      }),
    };
  }
  return { kind: 'players', group: 'all', teams: codes.map((code) => ({ code, name: tn(ctx, code), players: ctx.roster.namesOf(code) })) };
}

/** Runs the tool of a plan against one game. Every number in the result is computed here, in code. */
export function runTool(plan: Plan, ctx: GameCtx): Facts {
  const p = plan.params;
  if (plan.intent === 'players') return players(ctx, p);
  if (ctx.balls.length === 0) return { kind: 'no_balls', teams: ctx.teams.map((code) => ({ code, name: tn(ctx, code) })) };
  switch (plan.intent) {
    case 'score':
      return score(ctx, p, 'score');
    case 'team_total':
      return score(ctx, p, 'total');
    case 'run_rate':
      return runRateFacts(ctx, p);
    case 'required_rate':
      return requiredRateFacts(ctx);
    case 'top_scorer':
      return p.rankBy ? rateLeaders(ctx, p, p.rankBy) : topScorer(ctx, p);
    case 'top_bowler':
      return p.rankBy ? rateLeaders(ctx, p, p.rankBy) : topBowler(ctx, p);
    case 'batter_stats':
    case 'bowler_stats': {
      const names = p.players ?? [];
      if (names.length === 0) return { kind: 'refusal', reason: 'missing_player', name: null, candidates: [], examples: examples(ctx) };
      if (plan.intent === 'batter_stats') {
        return { kind: 'batter_stats', players: names.map((n) => findBatter(ctx, n)), bowling: p.role === 'bat' ? [] : names.map((n) => findBowler(ctx, n)).filter((b) => b.bowled) };
      }
      return {
        kind: 'bowler_stats',
        players: names.map((n) => findBowler(ctx, n)),
        batting: p.role === 'bowl' ? [] : names.map((n) => findBatter(ctx, n)).filter((b) => b.balls > 0 || b.status === 'batting'),
      };
    }
    case 'wickets':
      return wickets(ctx, p);
    case 'fall_of_wickets':
      return fallOfWickets(ctx, p);
    case 'boundaries':
      return boundaries(ctx, p);
    case 'extras':
      return extras(ctx, p);
    case 'over_runs':
      return overRuns(ctx, p);
    case 'best_over':
      return bestOver(ctx, p);
    case 'last_balls':
      return lastBalls(ctx, p);
    case 'current_batters':
      return currentBatters(ctx);
    case 'current_bowler':
      return currentBowler(ctx);
    case 'partnership':
      return partnership(ctx, p);
    case 'match_status':
      return matchStatus(ctx, p);
    case 'dot_balls':
      return dotBalls(ctx, p);
    case 'powerplay':
      return powerplay(ctx, p);
    case 'dismissal':
      return dismissal(ctx, p);
    case 'unanswerable':
      return { kind: 'refusal', reason: 'unsupported', name: null, candidates: [], examples: examples(ctx) };
  }
}

/** A few player names from this game, so a refusal can show what the roster looks like. */
export function examples(ctx: GameCtx): string[] {
  return ctx.teams.flatMap((code) => ctx.roster.namesOf(code).slice(0, 2));
}
