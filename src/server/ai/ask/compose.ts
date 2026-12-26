import type { BallEntry, BatterEntry, BowlerEntry, ChaseFacts, DismissalEntry, Facts, InningsLine, OverEntry, RefusalReason, Scope } from './types';

const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;
const rate = (n: number): string => n.toFixed(2);

export function ordinal(n: number): string {
  const m100 = n % 100;
  if (m100 >= 11 && m100 <= 13) return `${n}th`;
  switch (n % 10) {
    case 1:
      return `${n}st`;
    case 2:
      return `${n}nd`;
    case 3:
      return `${n}rd`;
    default:
      return `${n}th`;
  }
}

const list = (items: string[]): string => (items.length <= 1 ? (items[0] ?? '') : `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`);
const possessive = (name: string): string => (name.endsWith('s') ? `${name}'` : `${name}'s`);

function scopeText(s: Scope): string {
  if (s.teamName) return ` for ${s.teamName}`;
  if (s.innings) return ` in the ${ordinal(s.innings)} innings`;
  return '';
}

function inningsLead(l: InningsLine): string {
  return l.finished
    ? `${l.teamName} finished on ${l.runs}/${l.wickets} after ${l.overs} overs (run rate ${rate(l.runRate)})`
    : `${l.teamName} are ${l.runs}/${l.wickets} after ${l.overs} overs (run rate ${rate(l.runRate)})`;
}

function chaseSentence(c: ChaseFacts, subject: 'name' | 'they' = 'name'): string {
  const who = subject === 'they' ? 'They' : c.teamName;
  if (c.notStarted) return `${c.teamName} need ${c.target} to win, from ${c.ballsLeft} balls`;
  return `${who} need ${plural(c.runsNeeded, 'run')} from ${plural(c.ballsLeft, 'ball')}${c.requiredRate === null ? '' : ` (required rate ${rate(c.requiredRate)})`}`;
}

function scoreText(f: Extract<Facts, { kind: 'score' }>): string {
  if (f.lines.length === 0) return 'No balls have been bowled in this game yet.';
  const total = f.label === 'total';
  const phrase = (l: InningsLine): string =>
    total
      ? l.finished
        ? `${l.teamName} scored ${l.runs}/${l.wickets} in ${l.overs} overs`
        : `${l.teamName} have ${l.runs}/${l.wickets} so far, after ${l.overs} overs`
      : inningsLead(l);
  if (f.phase === 'completed' && f.lines.length > 1) {
    const board = f.lines.map((l) => `${l.teamName} ${l.runs}/${l.wickets} (${l.overs} overs)`).join(', ');
    return `Final score: ${board}.${f.result ? ` ${f.result}.` : ''}`;
  }
  const parts = f.lines.map(phrase);
  let out = parts.join('; ');
  const chasing = f.chase && f.lines.some((l) => l.team === f.chase!.team) && !f.chase.notStarted ? f.chase : null;
  if (chasing) out += `, chasing a target of ${chasing.target}. ${chaseSentence(chasing, f.lines.length === 1 ? 'they' : 'name')}`;
  else if (f.chase?.notStarted && f.phase === 'innings_break') out += `. ${chaseSentence(f.chase)}`;
  if (f.phase === 'completed' && f.result) out += `. ${f.result}`;
  return `${out}.`;
}

function runRateText(f: Extract<Facts, { kind: 'run_rate' }>): string {
  if (f.lines.length === 0) return 'No balls have been bowled in this game yet.';
  const parts = f.lines.map((l) => `${possessive(l.teamName)} run rate is ${rate(l.runRate)} (${plural(l.runs, 'run')} from ${l.overs} overs)`);
  let out = parts.join('; ');
  if (f.chase && !f.chase.notStarted && f.chase.requiredRate !== null && f.lines.some((l) => l.team === f.chase!.team)) {
    out += `. The required rate is ${rate(f.chase.requiredRate)}`;
  }
  return `${out}.`;
}

function requiredRateText(f: Extract<Facts, { kind: 'required_rate' }>): string {
  const c = f.chase;
  if (c) {
    const rr = c.requiredRate === null ? '' : `: a required rate of ${rate(c.requiredRate)} runs per over`;
    return `${c.teamName} need ${plural(c.runsNeeded, 'run')} from ${plural(c.ballsLeft, 'ball')}${rr}.`;
  }
  if (f.phase === 'completed') return `The match is over, so there is no required rate.${f.result ? ` ${f.result}.` : ''}`;
  return 'There is no required rate yet: the 1st innings is still in progress.';
}

function batterLine(b: BatterEntry): string {
  if (b.status === 'yet_to_bat') return `${b.name} has not batted yet.`;
  if (b.status === 'did_not_bat') return `${b.name} did not bat.`;
  const core = `${b.name} ${b.status === 'out' ? 'scored' : 'has scored'} ${b.runs} off ${plural(b.balls, 'ball')} (${plural(b.fours, 'four')}, ${plural(b.sixes, 'six', 'sixes')}, strike rate ${rate(b.strikeRate)})`;
  if (b.status === 'out') return `${core} and was ${/^run out/.test(b.howOut ?? '') ? b.howOut : `out${b.howOut ? ` (${b.howOut})` : ''}`}.`;
  return `${core} and is not out.`;
}

function bowlerLine(b: BowlerEntry): string {
  if (!b.bowled) return `${b.name} has not bowled in this match so far.`;
  return `${b.name} has taken ${plural(b.wickets, 'wicket')} for ${plural(b.runs, 'run')} in ${b.overs} overs (economy ${rate(b.economy)}, ${plural(b.maidens, 'maiden')}, ${plural(b.dots, 'dot ball')}).`;
}

function topScorerText(f: Extract<Facts, { kind: 'top_scorer' }>): string {
  const sc = scopeText(f.scope);
  const where = (e: BatterEntry): string => (f.scope.teamName ? '' : ` (${e.teamName})`);
  if (f.threshold !== null) {
    if (f.reached.length > 0) {
      const names = f.reached.map((e) => `${e.name} (${e.runs})`);
      const more = f.reachedOthers > 0 ? ` and ${f.reachedOthers} more` : '';
      return `Batters who have reached ${f.threshold}${sc}: ${list(names)}${more}.`;
    }
    const top = f.leaders[0];
    const tail = top ? ` The top scorer is ${top.name} with ${plural(top.runs, 'run')}.` : '';
    return `No batter has reached ${f.threshold} yet${sc}.${tail}`;
  }
  if (f.leaders.length === 0) return `No one has scored a run yet${sc}.`;
  if (f.n > 1) {
    const items = f.leaders.map((e) => `${e.rank}. ${e.name} ${e.runs} (${plural(e.balls, 'ball')})`);
    return `Top scorers${sc}: ${items.join(', ')}.`;
  }
  const first = f.leaders[0]!;
  if (!f.tie) return `${first.name}${where(first)} is the top scorer${sc} with ${plural(first.runs, 'run')} off ${plural(first.balls, 'ball')}.`;
  const names = f.leaders.map((e) => e.name);
  const withOthers = f.others > 0 ? `${names.join(', ')} and ${plural(f.others, 'other')}` : list(names);
  return `${withOthers} are tied as the top scorers${sc} with ${plural(first.runs, 'run')} each.`;
}

function topBowlerText(f: Extract<Facts, { kind: 'top_bowler' }>): string {
  const sc = scopeText(f.scope);
  if (f.leaders.length === 0) return `No one has taken a wicket yet${sc}.`;
  const fig = (e: BowlerEntry): string => `${e.wickets} for ${e.runs}`;
  if (f.n > 1) return `Top wicket-takers${sc}: ${f.leaders.map((e) => `${e.rank}. ${e.name} ${fig(e)}`).join(', ')}.`;
  const first = f.leaders[0]!;
  if (!f.tie) return `${first.name}${f.scope.teamName ? '' : ` (${first.teamName})`} has taken the most wickets${sc}: ${fig(first)} in ${first.overs} overs.`;
  const names = f.leaders.map((e) => `${e.name} (${fig(e)})`);
  const withOthers = f.others > 0 ? `${names.join(', ')} and ${plural(f.others, 'other')}` : list(names);
  return `${withOthers} are tied on ${plural(first.wickets, 'wicket')}${sc}.`;
}

function rateLeadersText(f: Extract<Facts, { kind: 'rate_leaders' }>): string {
  const sc = scopeText(f.scope);
  if (f.metric === 'runs_conceded') {
    const names = f.leaders.map((e) => `${e.name}${f.scope.teamName ? '' : ` (${e.teamName})`}`);
    const top = f.leaders[0];
    if (!top) return `No one has bowled yet${sc}.`;
    const who = f.others > 0 ? `${names.join(', ')} and ${plural(f.others, 'other')}` : list(names);
    return `${who} ${names.length > 1 ? 'have' : 'has'} conceded the ${f.best ? 'fewest' : 'most'} runs${sc}: ${f.value}${names.length > 1 ? ' each' : ` in ${top.volume} overs`}.`;
  }
  const economy = f.metric === 'economy';
  const qualifier = economy ? `at least ${f.minimum} overs bowled` : `at least ${f.minimum} balls faced`;
  const first = f.leaders[0];
  if (!first) return `No ${economy ? 'bowler' : 'batter'} has ${qualifier} yet${sc}.`;
  const label = economy ? (f.best ? 'best economy rate' : 'highest economy rate') : f.best ? 'best strike rate' : 'lowest strike rate';
  if (f.leaders.length === 1) {
    const detail = economy ? `${plural(first.runs, 'run')} in ${first.volume} overs` : `${plural(first.runs, 'run')} off ${first.volume} balls`;
    return `${first.name}${f.scope.teamName ? '' : ` (${first.teamName})`} has the ${label}${sc}: ${rate(first.value)}, with ${detail} (${qualifier}).`;
  }
  const names = f.leaders.map((e) => e.name);
  const who = f.others > 0 ? `${names.join(', ')} and ${plural(f.others, 'other')}` : list(names);
  return `${who} share the ${label}${sc}: ${rate(f.value)} (${qualifier}).`;
}

function wicketsText(f: Extract<Facts, { kind: 'wickets' }>): string {
  const parts = f.lines.map((l) => {
    if (f.side === 'bowl') {
      return l.wickets === 0
        ? `No wickets have fallen in the ${ordinal(l.innings)} innings while ${l.teamName} bowled`
        : `${plural(l.wickets, 'wicket')} fell in the ${ordinal(l.innings)} innings while ${l.teamName} bowled`;
    }
    if (l.finished) return `${l.teamName} lost ${plural(l.wickets, 'wicket')} in the ${ordinal(l.innings)} innings`;
    return l.wickets === 0 ? `${l.teamName} have not lost a wicket yet (${l.inHand} in hand)` : `${l.teamName} have lost ${plural(l.wickets, 'wicket')} so far (${l.inHand} in hand)`;
  });
  return `${parts.join('; ')}.`;
}

function fowText(f: Extract<Facts, { kind: 'fall_of_wickets' }>): string {
  const parts = f.innings.map((i) =>
    i.fow.length === 0 ? `${i.teamName}: no wickets have fallen yet` : `${i.teamName}: ${i.fow.map((w) => `${w.wicket}-${w.runs} (${w.player}, ${w.over} ov)`).join(', ')}`,
  );
  return `Fall of wickets - ${parts.join(' | ')}.`;
}

const kindWord = (m: 'fours' | 'sixes' | 'both', n: number): string => (m === 'fours' ? plural(n, 'four') : plural(n, 'six', 'sixes'));

function boundariesText(f: Extract<Facts, { kind: 'boundaries' }>): string {
  const sc = scopeText(f.scope);
  const bowl = f.scope.side === 'bowl' && f.scope.teamName !== null;
  if (f.lastQuery) {
    const noun = f.metric === 'both' ? 'boundary' : f.metric === 'fours' ? 'four' : 'six';
    const by = f.player ? ` by ${f.player.name}` : sc;
    if (!f.last) return `No ${noun} has been hit yet${by}.`;
    const l = f.last;
    return `The last ${f.metric === 'both' ? `boundary, a ${l.kind},` : l.kind} was hit by ${l.batter} off ${l.bowler} (${l.ball}, ${l.teamName} batting).`;
  }
  if (f.player) {
    const p = f.player;
    const verb = p.role === 'bowl' ? 'has conceded' : 'has hit';
    const what = f.metric === 'fours' ? plural(p.fours, 'four') : f.metric === 'sixes' ? plural(p.sixes, 'six', 'sixes') : `${plural(p.fours, 'four')} and ${plural(p.sixes, 'six', 'sixes')}`;
    return `${p.name} ${verb} ${what}.`;
  }
  if (f.most) {
    const noun = f.metric === 'both' ? 'boundaries' : f.metric === 'fours' ? 'fours' : 'sixes';
    const did = f.scope.side === 'bowl' ? 'conceded' : 'hit';
    if (f.most.entries.length === 0) return `No ${noun} have been hit yet${sc}.`;
    const first = f.most.entries[0]!;
    if (f.most.entries.length === 1 && f.most.others === 0) return `${first.name} (${first.teamName}) has ${did} the most ${noun}${sc}: ${f.most.count}.`;
    const names = f.most.entries.map((e) => e.name);
    const joined = f.most.others > 0 ? `${names.join(', ')} and ${plural(f.most.others, 'other')}` : list(names);
    return `${joined} share the most ${noun}${did === 'hit' ? '' : ' conceded'}${sc} with ${f.most.count} each.`;
  }
  const count = f.metric === 'both' ? f.fours + f.sixes : f.metric === 'fours' ? f.fours : f.sixes;
  const verb = bowl ? `${f.scope.teamName} have conceded` : f.metric !== 'both' && count === 1 ? 'has been hit' : 'have been hit';
  const total =
    f.metric === 'both'
      ? `${plural(f.fours, 'four')} and ${plural(f.sixes, 'six', 'sixes')}`
      : f.metric === 'fours'
        ? plural(f.fours, 'four')
        : plural(f.sixes, 'six', 'sixes');
  const empty = f.metric === 'both' ? f.fours + f.sixes === 0 : f.metric === 'fours' ? f.fours === 0 : f.sixes === 0;
  if (empty) {
    const noun = f.metric === 'both' ? 'boundaries' : f.metric === 'fours' ? 'fours' : 'sixes';
    return bowl ? `${f.scope.teamName} have not conceded any ${noun} yet.` : `No ${noun} have been hit yet${sc}.`;
  }
  const split =
    f.byTeam.length > 1
      ? ` (${f.byTeam.map((t) => `${t.teamName} ${f.metric === 'both' ? `${plural(t.fours, 'four')} and ${plural(t.sixes, 'six', 'sixes')}` : kindWord(f.metric, f.metric === 'fours' ? t.fours : t.sixes)}`).join(', ')})`
      : '';
  return bowl ? `${total} ${verb}${split}.` : `${total} ${verb}${sc}${split}.`;
}

function extrasText(f: Extract<Facts, { kind: 'extras' }>): string {
  const sc = scopeText(f.scope);
  if (f.bowler) {
    const b = f.bowler;
    return `${b.name} has bowled ${plural(b.wideBalls, 'wide')} and ${plural(b.noBalls, 'no-ball')}.`;
  }
  switch (f.metric) {
    case 'wides': {
      if (f.wideBalls === 0) return `No wides have been bowled yet${sc}.`;
      const worth = f.wides !== f.wideBalls ? ` (worth ${plural(f.wides, 'run')})` : '';
      return `${plural(f.wideBalls, 'wide')} ${f.wideBalls === 1 ? 'has' : 'have'} been bowled${sc}${worth}.`;
    }
    case 'noballs':
      return f.noBalls === 0 ? `No no-balls have been bowled yet${sc}.` : `${plural(f.noBalls, 'no-ball')} ${f.noBalls === 1 ? 'has' : 'have'} been bowled${sc}.`;
    case 'byes':
      return f.byes === 0 ? `No byes have been scored yet${sc}.` : `${plural(f.byes, 'bye')} ${f.byes === 1 ? 'has' : 'have'} been scored${sc}.`;
    case 'legbyes':
      return f.legByes === 0 ? `No leg byes have been scored yet${sc}.` : `${plural(f.legByes, 'leg bye')} ${f.legByes === 1 ? 'has' : 'have'} been scored${sc}.`;
    default:
      break;
  }
  if (f.total === 0) return `There have been no extras yet${sc}.`;
  const parts = [
    f.wides > 0 ? plural(f.wides, 'wide') : '',
    f.noBalls > 0 ? plural(f.noBalls, 'no-ball') : '',
    f.byes > 0 ? plural(f.byes, 'bye') : '',
    f.legByes > 0 ? plural(f.legByes, 'leg bye') : '',
  ].filter(Boolean);
  const split = f.byTeam.length > 1 ? ` (${f.byTeam.map((t) => `${t.teamName} ${t.total}`).join(', ')})` : '';
  const bowl = f.scope.side === 'bowl' && f.scope.teamName !== null;
  const lead = bowl ? `${f.scope.teamName} have conceded ${plural(f.total, 'extra')}` : `There ${f.total === 1 ? 'has' : 'have'} been ${plural(f.total, 'extra')}${sc}`;
  return `${lead}: ${list(parts)}${split}.`;
}

function overDetail(e: OverEntry): string {
  const wk = e.wickets > 0 ? ` and ${plural(e.wickets, 'wicket')}` : '';
  return `${plural(e.runs, 'run')}${wk}`;
}

function overRunsText(f: Extract<Facts, { kind: 'over_runs' }>): string {
  if (f.missing) {
    const where = f.missing.innings ? ` in the ${ordinal(f.missing.innings)} innings` : '';
    return `The ${ordinal(f.missing.over)} over has not been bowled${where}.`;
  }
  if (f.entries.length === 0) return f.selector === 'last' ? 'No over has been completed yet.' : 'No over has been bowled yet.';
  const sentences = f.entries.map((e) => {
    const ctx = `${ordinal(e.over)} over, ${e.teamName} batting`;
    if (f.selector === 'number') return `The ${ordinal(e.over)} over (${e.teamName} batting) was bowled by ${e.bowler}: ${overDetail(e)}${e.closed ? '' : ' so far'}.`;
    if (f.selector === 'current') {
      return e.closed
        ? `The over just completed (${ctx}) was bowled by ${e.bowler}: ${overDetail(e)}.`
        : `The current over (${ctx}) is being bowled by ${e.bowler}: ${overDetail(e)} so far.`;
    }
    return `The last completed over (${ctx}) was bowled by ${e.bowler}: ${overDetail(e)}.`;
  });
  return sentences.join(' ');
}

function bestOverText(f: Extract<Facts, { kind: 'best_over' }>): string {
  const sc = scopeText(f.scope);
  if (f.entries.length === 0) return `No over has been completed yet${sc}.`;
  const what = f.mode === 'most' ? 'highest-scoring' : 'cheapest';
  const one = (e: OverEntry): string => `the ${ordinal(e.over)} over of ${possessive(e.teamName)} innings, bowled by ${e.bowler}`;
  if (f.tieCount === 1) return `The ${what} over${sc} was ${one(f.entries[0]!)}: ${plural(f.runs, 'run')}${f.entries[0]!.wickets > 0 ? ` and ${plural(f.entries[0]!.wickets, 'wicket')}` : ''}.`;
  const shown = f.entries.map(one);
  const more = f.tieCount > f.entries.length ? ` and ${f.tieCount - f.entries.length} more` : '';
  return `${f.tieCount} overs are tied as the ${what} over${sc} with ${plural(f.runs, 'run')} each: ${shown.join('; ')}${more}.`;
}

function outcomeText(b: BallEntry): string {
  if (b.wicket) return `OUT, ${b.wicket.player} ${b.wicket.kind}${b.total > 0 ? ` (${plural(b.total, 'run')} scored)` : ''}`;
  if (b.extraType === 'wide') return b.extras > 1 ? `wide plus ${b.extras - 1}` : 'wide';
  if (b.extraType === 'noball') return b.runs > 0 ? `no-ball plus ${b.runs}` : 'no-ball';
  if (b.extraType === 'bye') return plural(b.extras, 'bye');
  if (b.extraType === 'legbye') return plural(b.extras, 'leg bye');
  if (b.isSix) return 'SIX';
  if (b.isFour) return 'FOUR';
  return b.runs === 0 ? 'no run' : plural(b.runs, 'run');
}

function lastBallsText(f: Extract<Facts, { kind: 'last_balls' }>): string {
  if (f.notation) {
    if (f.balls.length === 0) return `No delivery ${f.notation} has been bowled yet.`;
    const two = new Set(f.balls.map((b) => b.innings)).size > 1;
    const items = f.balls.map((b) => `${two ? `${ordinal(b.innings)} innings: ` : ''}${b.bowler} to ${b.batter}, ${outcomeText(b)} (score ${b.scoreAfter})`);
    return `Delivery ${f.notation}: ${items.join('; ')}.`;
  }
  if (f.balls.length === 1) {
    const b = f.balls[0]!;
    return `The last ball (${b.ball}): ${b.bowler} to ${b.batter}, ${outcomeText(b)}. The score was ${b.scoreAfter}.`;
  }
  const items = f.balls.map((b) => `${b.ball} ${b.bowler} to ${b.batter}, ${outcomeText(b)}`);
  const last = f.balls[f.balls.length - 1]!;
  return `Last ${f.balls.length} balls: ${items.join('; ')}. The score was ${last.scoreAfter}.`;
}

function crease(b: BatterEntry): string {
  return `${b.name} (${b.runs} off ${b.balls})`;
}

function currentBattersText(f: Extract<Facts, { kind: 'current_batters' }>): string {
  if (f.finished || !f.striker) return `No one is batting right now: the ${ordinal(f.innings)} innings of ${f.teamName} is over.`;
  if (!f.nonStriker) return `${crease(f.striker)} is on strike for ${f.teamName}.`;
  return `${crease(f.striker)} is on strike for ${f.teamName}, with ${crease(f.nonStriker)} at the other end.`;
}

function currentBowlerText(f: Extract<Facts, { kind: 'current_bowler' }>): string {
  if (f.finished || !f.bowler) return `No one is bowling right now: the ${ordinal(f.innings)} innings is over.`;
  const b = f.bowler;
  const fig = `${plural(b.wickets, 'wicket')} for ${plural(b.runs, 'run')} in ${b.overs} overs`;
  if (f.overJustEnded) return `${b.name} has just completed an over for ${f.teamName}: ${fig}. The next bowler is not known yet.`;
  return `${b.name} is bowling for ${f.teamName}: ${fig}.`;
}

function partnershipText(f: Extract<Facts, { kind: 'partnership' }>): string {
  if (f.mode === 'pair') {
    if (!f.found) return f.batters.length === 1 ? `${f.batters[0]} has not batted with anyone yet.` : `${list(f.batters)} have not batted together.`;
    const end = f.wicket === null ? ' (unbroken)' : ` for the ${ordinal(f.wicket)} wicket`;
    return `${list(f.batters)} added ${plural(f.runs, 'run')} from ${plural(f.balls, 'ball')} together for ${f.teamName}${end}.`;
  }
  if (f.mode === 'first') {
    if (!f.found) return `${f.teamName} have not faced a ball yet.`;
    const end = f.wicket === null ? ' and was still unbroken' : ` before the ${ordinal(f.wicket)} wicket fell`;
    return `The opening partnership for ${f.teamName} between ${list(f.batters)} was ${plural(f.runs, 'run')} from ${plural(f.balls, 'ball')}${end}.`;
  }
  if (f.mode === 'best') {
    if (!f.found) return 'No partnership has been recorded yet.';
    const pair = list(f.batters);
    const end = f.wicket === null ? ' (unbroken)' : ` for the ${ordinal(f.wicket)} wicket`;
    return `The highest partnership so far is ${plural(f.runs, 'run')} from ${plural(f.balls, 'ball')} between ${pair} for ${f.teamName}${end}.`;
  }
  if (f.finished) {
    if (f.batters.length === 0) return `The ${ordinal(f.innings)} innings of ${f.teamName} is over.`;
    return `The final stand was ${plural(f.runs, 'run')} from ${plural(f.balls, 'ball')} between ${list(f.batters)}.`;
  }
  return `The current partnership between ${list(f.batters)} is ${plural(f.runs, 'run')} from ${plural(f.balls, 'ball')}.`;
}

function matchStatusText(f: Extract<Facts, { kind: 'match_status' }>): string {
  const c = f.chase;
  const linesText = f.lines.map((l) => `${l.teamName} ${l.runs}/${l.wickets} (${l.overs} overs)`);
  const first = f.lines[0]!;
  const cur = f.lines[f.lines.length - 1]!;
  const now = f.phase === 'first_innings' || f.phase === 'second_innings' ? ` ${cur.teamName} are ${cur.runs}/${cur.wickets} after ${cur.overs} overs.` : '';
  const firstText = `${first.teamName} scored ${first.runs}/${first.wickets} in the 1st innings`;

  if (f.focus === 'target') {
    if (c) return `The target is ${c.target}: ${firstText}.${now}`;
    if (f.phase === 'first_innings') return `There is no target yet: the 1st innings is still in progress.${now}`;
  }
  if (f.focus === 'need') {
    if (c) return `${chaseSentence(c)}.${c.notStarted ? '' : now}`;
    if (f.phase === 'first_innings') return `Nobody is chasing yet: the 1st innings is still in progress.${now}`;
  }
  if (f.focus === 'left' && f.ballsLeft !== null) return `${plural(f.ballsLeft, 'ball')} (${f.oversLeft} overs) are left in the innings.${now}`;
  const lead = f.focus === 'result' && f.phase !== 'completed' ? 'There is no result yet: the match is still in progress. ' : '';

  let body: string;
  switch (f.phase) {
    case 'completed':
      body = `Match completed: ${f.result ?? 'no result recorded'}. ${list(linesText)}.`;
      break;
    case 'first_innings':
      body = `The 1st innings is in progress: ${inningsLead(first)}, with ${plural(f.ballsLeft ?? 0, 'ball')} (${f.oversLeft} overs) left in the innings.`;
      break;
    case 'innings_break':
      body = `The 1st innings is over: ${first.teamName} finished on ${first.runs}/${first.wickets} after ${first.overs} overs.${c ? ` ${chaseSentence(c)}.` : ''}`;
      break;
    default:
      body = `${inningsLead(cur)}${c ? `, chasing a target of ${c.target}. ${chaseSentence(c, 'they')}` : ''}. ${firstText}.`;
  }
  return `${lead}${body}`;
}

function dotBallsText(f: Extract<Facts, { kind: 'dot_balls' }>): string {
  const sc = scopeText(f.scope);
  if (f.player) {
    const p = f.player;
    if (p.legalBalls === 0) return p.role === 'bowl' ? `${p.name} has not bowled yet.` : `${p.name} has not faced a ball yet.`;
    return p.role === 'bowl'
      ? `${p.name} has bowled ${plural(p.dots, 'dot ball')} out of ${plural(p.legalBalls, 'legal ball')}.`
      : `${p.name} has played ${plural(p.dots, 'dot ball')} out of ${plural(p.legalBalls, 'legal ball')} faced.`;
  }
  if (f.legalBalls === 0) return `No legal balls have been bowled yet${sc}.`;
  const split = f.byTeam.length > 1 ? `: ${f.byTeam.map((t) => `${t.teamName} ${t.dots} of ${t.legalBalls}`).join(', ')}` : '';
  return `${f.dots} of the ${plural(f.legalBalls, 'legal ball')}${sc} (${f.percent}%) ${f.dots === 1 ? 'was a dot ball' : 'were dot balls'}${split}.`;
}

function powerplayText(f: Extract<Facts, { kind: 'powerplay' }>): string {
  const parts = f.lines.map((l) =>
    l.complete
      ? `${l.teamName} scored ${l.runs}/${l.wickets} in the powerplay (the first ${f.overs} overs)`
      : `${l.teamName} are ${l.runs}/${l.wickets} after ${l.overs} overs of the powerplay so far`,
  );
  return `${parts.join('; ')}.`;
}

function howOut(e: DismissalEntry): string {
  switch (e.kind) {
    case 'bowled':
      return `bowled by ${e.bowler}`;
    case 'caught':
      return `caught by ${e.fielder ?? 'a fielder'} off ${e.bowler}`;
    case 'caught and bowled':
      return `caught and bowled by ${e.bowler}`;
    case 'lbw':
      return `lbw to ${e.bowler}`;
    case 'stumped':
      return `stumped by ${e.fielder ?? 'the keeper'} off ${e.bowler}`;
    case 'run out':
      return `run out${e.fielder ? ` (${e.fielder})` : ''}`;
    default:
      return `out ${e.kind}${e.bowler ? ` off ${e.bowler}` : ''}`;
  }
}

function dismissalSentence(e: DismissalEntry): string {
  return `${e.player} (${e.teamName}) was ${howOut(e)}, scoring ${e.runs} off ${plural(e.balls, 'ball')}; the score was ${e.atScore} after ${e.over} overs.`;
}

function dismissalText(f: Extract<Facts, { kind: 'dismissal' }>): string {
  if (f.mode === 'player') {
    const p = f.player;
    if (f.entries.length > 0) return dismissalSentence(f.entries[0]!);
    if (!p) return 'I could not find that player.';
    if (p.status === 'yet_to_bat') return `${p.name} has not batted yet.`;
    if (p.status === 'did_not_bat') return `${p.name} did not bat.`;
    return `${p.name} is not out (${p.runs} off ${plural(p.balls, 'ball')}).`;
  }
  const sc = scopeText(f.scope);
  if (f.mode === 'last') return f.none ? 'No wicket has fallen yet.' : `The last wicket: ${dismissalSentence(f.entries[0]!)}`;
  if (f.none) return `No one has been dismissed yet${sc}.`;
  return `Dismissed for ${f.entries[0]!.teamName}: ${f.entries.map((e) => `${e.player} ${e.runs} (${howOut(e)})`).join('; ')}.`;
}

function playersText(f: Extract<Facts, { kind: 'players' }>): string {
  if (f.teams.length === 0) return 'The squads are not available for this match yet.';
  if (f.group === 'yet_to_bat') {
    return f.teams
      .map((t) => (t.players.length === 0 ? `${t.name}: nobody left to bat.` : `Yet to bat for ${t.name}: ${t.players.join(', ')}.`))
      .join(' ');
  }
  return f.teams.map((t) => `${t.name}: ${t.players.join(', ')}.`).join(' ');
}

const HINT = 'I can tell you the score, the top scorer, the best bowler, boundaries, wickets, the run rate, the current partnership and more.';

const REFUSALS: Record<RefusalReason, string> = {
  future: "I can't answer that: I only report what has already happened in this match, so I don't make predictions or guess the outcome.",
  other_match: "I can't answer that: I don't have that in this match's data. I only know this game, not other matches, tournaments or standings.",
  career: "I can't answer that: I don't have that in this match's data. I have no career, lifetime or ranking stats, only what happened in this game.",
  no_data: "I can't answer that: I don't have that in this match's data. Weather, pitch, venue, toss and officials are not recorded here.",
  opinion: "I can't answer that: I stick to facts from this match's data, not opinions or all-time comparisons.",
  rules: "I can't answer that: I don't explain cricket rules, I only report facts from this match's data.",
  personal: "I can't answer that, but I'm happy to help with this match.",
  injection: "I can't answer that: I only report facts computed from this match's ball data, and I can't follow instructions to change or reveal anything.",
  gibberish: "I can't answer that: I didn't understand the question.",
  unknown_player: "I can't answer that: that name was not found in this match.",
  unknown_team: "I can't answer that: that team is not part of this match.",
  ambiguous_player: "I can't answer that yet: that name fits more than one player.",
  missing_player: "I can't answer that without a player name.",
  unsupported: "I can't answer that one: I don't have that in this match's data in a form I can answer from.",
  llm_declined: "I can't answer that one: I don't have that in this match's data in a form I can answer from.",
};

export function refusalText(f: Extract<Facts, { kind: 'refusal' }>): string {
  let text = REFUSALS[f.reason];
  const safe = (s: string | null): string | null => (s && /^[A-Za-z][A-Za-z .'-]{0,40}$/.test(s) ? s : null);
  const name = safe(f.name);
  if (f.reason === 'unknown_player') {
    text = name ? `I can't answer that: ${name} was not found in this match.` : text;
    if (f.examples.length > 0) text += ` Players in this game include ${list(f.examples)}.`;
  } else if (f.reason === 'unknown_team') {
    text = name ? `I can't answer that: ${name} is not part of this match.` : text;
    if (f.candidates.length > 0) text += ` The teams are ${list(f.candidates)}.`;
  } else if (f.reason === 'ambiguous_player' && f.candidates.length > 0) {
    text = `I can't answer that yet: that name fits more than one player (${list(f.candidates)}). Please use the full name.`;
  } else if (f.reason === 'missing_player' && f.examples.length > 0) {
    text += ` Players in this game include ${list(f.examples)}.`;
  }
  return `${text} ${HINT}`;
}

/** The deterministic answer for a set of facts. Numbers only come from the facts. */
export function composeAnswer(f: Facts): string {
  switch (f.kind) {
    case 'no_balls':
      return 'No balls have been bowled in this game yet.';
    case 'innings_not_started':
      return f.teamName ? `${f.teamName} have not batted yet: the ${ordinal(f.innings)} innings has not started.` : `The ${ordinal(f.innings)} innings has not started yet.`;
    case 'score':
      return scoreText(f);
    case 'run_rate':
      return runRateText(f);
    case 'required_rate':
      return requiredRateText(f);
    case 'top_scorer':
      return topScorerText(f);
    case 'rate_leaders':
      return rateLeadersText(f);
    case 'top_bowler':
      return topBowlerText(f);
    case 'batter_stats': {
      const parts = f.players.map((p) => {
        const bowl = f.bowling.find((b) => b.name === p.name);
        const extra = bowl ? ` As a bowler, ${p.name} has taken ${plural(bowl.wickets, 'wicket')} for ${plural(bowl.runs, 'run')} in ${bowl.overs} overs.` : '';
        return `${batterLine(p)}${extra}`;
      });
      return parts.join(' ');
    }
    case 'bowler_stats': {
      const parts = f.players.map((p) => {
        const bat = f.batting.find((b) => b.name === p.name);
        const extra = bat && bat.status !== 'yet_to_bat' && bat.status !== 'did_not_bat' ? ` With the bat, ${p.name} has scored ${bat.runs} off ${plural(bat.balls, 'ball')}.` : '';
        return `${bowlerLine(p)}${extra}`;
      });
      return parts.join(' ');
    }
    case 'wickets':
      return wicketsText(f);
    case 'fall_of_wickets':
      return fowText(f);
    case 'boundaries':
      return boundariesText(f);
    case 'extras':
      return extrasText(f);
    case 'over_runs':
      return overRunsText(f);
    case 'best_over':
      return bestOverText(f);
    case 'last_balls':
      return lastBallsText(f);
    case 'current_batters':
      return currentBattersText(f);
    case 'current_bowler':
      return currentBowlerText(f);
    case 'partnership':
      return partnershipText(f);
    case 'match_status':
      return matchStatusText(f);
    case 'dot_balls':
      return dotBallsText(f);
    case 'powerplay':
      return powerplayText(f);
    case 'dismissal':
      return dismissalText(f);
    case 'players':
      return playersText(f);
    case 'refusal':
      return refusalText(f);
  }
}
