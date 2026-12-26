import type { Ball } from '../../shared/types';
import { buildInnings, type InningsCard } from '../../shared/scoreboard';
import { oversString } from '../../shared/cricket';
import { TEAM_BY_CODE } from '../../shared/teams';
import type { SummaryFacts } from './validators';

export type HighlightKind =
  | 'chase'
  | 'result'
  | 'collapse'
  | 'top_scorer'
  | 'best_bowler'
  | 'partnership'
  | 'death_burst'
  | 'powerplay'
  | 'best_over'
  | 'boundaries'
  | 'extras'
  | 'pace'
  | 'filler';

interface Candidate {
  kind: HighlightKind;
  weight: number;
  text: string;
  names: string[];
}

export interface TemplateSummary {
  battingTeam: string;
  headline: string;
  /** "164/6 (20.0 ov)". */
  score: string;
  /** Exactly three non-empty highlights, most interesting first. */
  highlights: [string, string, string];
  kinds: HighlightKind[];
  /** What an LLM rewrite may mention. */
  facts: SummaryFacts;
  /** The JSON an LLM is given to rewrite. */
  llmFacts: Record<string, unknown>;
}

const plural = (n: number, word: string, many = `${word}s`) => `${n} ${n === 1 ? word : many}`;

function ordinal(n: number): string {
  const v = n % 100;
  const suffix = v >= 11 && v <= 13 ? 'th' : ({ 1: 'st', 2: 'nd', 3: 'rd' } as Record<number, string>)[n % 10] ?? 'th';
  return `${n}${suffix}`;
}

/** 120 legal balls -> "20", 106 -> "17.4". */
const oversLabel = (legalBalls: number): string => (legalBalls % 6 === 0 ? String(legalBalls / 6) : oversString(legalBalls));
const oversText = (legalBalls: number): string => `${oversLabel(legalBalls)} ${legalBalls === 6 ? 'over' : 'overs'}`;

interface Stand {
  runs: number;
  legalBalls: number;
  a: string;
  b: string;
  /** Wicket number that ended the stand, null for the stand still in progress. */
  endedBy: number | null;
}

function partnerships(balls: Ball[]): Stand[] {
  const stands: Stand[] = [];
  let cur: Stand | null = null;
  for (const b of balls) {
    if (!cur) cur = { runs: 0, legalBalls: 0, a: b.batter, b: b.nonStriker, endedBy: null };
    cur.runs += b.total;
    if (b.legal) cur.legalBalls += 1;
    if (b.wicket) {
      cur.endedBy = b.score.wickets;
      stands.push(cur);
      cur = null;
    }
  }
  if (cur) stands.push(cur);
  return stands;
}

interface Fall {
  runsBefore: number;
  wicketsBefore: number;
  runsAfter: number;
  wicketsAfter: number;
  legalBefore: number;
  legalAfter: number;
}

function falls(balls: Ball[]): Fall[] {
  return balls
    .filter((b) => b.wicket)
    .map((b) => ({
      runsBefore: b.score.runs - b.total,
      wicketsBefore: b.score.wickets - 1,
      runsAfter: b.score.runs,
      wicketsAfter: b.score.wickets,
      legalBefore: b.score.legalBalls - (b.legal ? 1 : 0),
      legalAfter: b.score.legalBalls,
    }));
}

function headlineOf(card: InningsCard, first: InningsCard | null, oversPerInnings: number): string {
  const team = card.battingTeam;
  if (card.innings < 2) {
    return card.wickets >= 10
      ? `${team} all out for ${card.runs} in ${oversText(card.legalBalls)}`
      : `${team} post ${card.runs}/${card.wickets} in ${oversText(card.legalBalls)}`;
  }
  const target = card.target ?? (first ? first.runs + 1 : null);
  if (target == null) return `${team} finish on ${card.runs}/${card.wickets} in ${oversText(card.legalBalls)}`;
  if (card.runs >= target) {
    const left = Math.max(oversPerInnings * 6 - card.legalBalls, 0);
    return left === 0 ? `${team} chase down ${target} on the last ball` : `${team} chase down ${target} with ${plural(left, 'ball')} to spare`;
  }
  if (card.runs === target - 1) return `${team} tie it on ${card.runs} chasing ${target}`;
  return card.wickets >= 10 ? `${team} bowled out for ${card.runs} chasing ${target}` : `${team} fall short on ${card.runs}/${card.wickets} chasing ${target}`;
}

function candidates(balls: Ball[], card: InningsCard, first: InningsCard | null, result: string | null, oversPerInnings: number): Candidate[] {
  const out: Candidate[] = [];
  const team = card.battingTeam;
  const bowlingTeam = card.bowlingTeam;

  if (card.innings >= 2) {
    const target = card.target ?? (first ? first.runs + 1 : null);
    if (target != null) {
      let text: string;
      if (card.runs >= target) {
        const left = Math.max(oversPerInnings * 6 - card.legalBalls, 0);
        text = `${team} chased down the target of ${target} for the loss of ${plural(card.wickets, 'wicket')}, ${left === 0 ? 'winning off the last ball' : `with ${plural(left, 'ball')} to spare`}`;
      } else if (card.runs === target - 1) {
        text = `${team} finished level on ${card.runs}/${card.wickets} against a target of ${target}`;
      } else {
        text = `${team} ${card.wickets >= 10 ? 'were bowled out for' : 'finished on'} ${card.runs}${card.wickets >= 10 ? '' : `/${card.wickets}`}, ${plural(target - card.runs, 'run')} short of the target of ${target}`;
      }
      out.push({ kind: 'chase', weight: 1000, text, names: [] });
    }
    if (result) out.push({ kind: 'result', weight: 900, text: `Result: ${result}`, names: [] });
  }

  const wk = falls(balls);
  let best: { count: number; runsLost: number; from: Fall; to: Fall } | null = null;
  for (let i = 0; i < wk.length; i++) {
    let j = i;
    while (j + 1 < wk.length && wk[j + 1]!.legalAfter - wk[i]!.legalBefore <= 24) j++;
    const count = j - i + 1;
    const runsLost = wk[j]!.runsAfter - wk[i]!.runsBefore;
    if (count >= 3 && (!best || count > best.count || (count === best.count && runsLost < best.runsLost))) best = { count, runsLost, from: wk[i]!, to: wk[j]! };
  }
  if (best) {
    const span = best.to.legalAfter - best.from.legalBefore;
    out.push({
      kind: 'collapse',
      // Three wickets for 12 runs is a collapse; three wickets for 40 is just a busy spell.
      weight: 45 + (best.count - 3) * 12 + Math.max(0, 14 - best.runsLost / best.count) * 3,
      text: `${team} lost ${best.count} wickets for ${plural(best.runsLost, 'run')} in ${oversText(span)}, from ${best.from.runsBefore}/${best.from.wicketsBefore} to ${best.to.runsAfter}/${best.to.wicketsAfter}`,
      names: [],
    });
  }

  const top = [...card.batters].sort((a, b) => b.runs - a.runs || a.balls - b.balls || a.order - b.order)[0];
  if (top && top.runs > 0) {
    const bounds = [top.fours > 0 ? plural(top.fours, 'four') : '', top.sixes > 0 ? plural(top.sixes, 'six', 'sixes') : ''].filter(Boolean).join(', ');
    out.push({
      kind: 'top_scorer',
      weight: 40 + Math.min(top.runs, 100) * 0.5 + (top.runs / Math.max(card.runs, 1)) * 20,
      text: `${top.name} top-scored with ${top.runs}${top.out ? '' : ' not out'} off ${plural(top.balls, 'ball')}${bounds ? ` (${bounds})` : ''}`,
      names: [top.name],
    });
  }

  const bowler = [...card.bowlers].filter((b) => b.legalBalls > 0).sort((a, b) => b.wickets - a.wickets || a.runs - b.runs || b.legalBalls - a.legalBalls)[0];
  if (bowler) {
    const figures = `${bowler.wickets}/${bowler.runs} in ${oversText(bowler.legalBalls)}`;
    out.push({
      kind: 'best_bowler',
      weight: 35 + bowler.wickets * 12 - bowler.runs / 8,
      text: bowler.wickets > 0 ? `${bowler.name} was the pick of the ${bowlingTeam} bowlers with ${figures}` : `${bowler.name} kept it tight with ${figures}`,
      names: [bowler.name],
    });
  }

  const stand = partnerships(balls).sort((a, b) => b.runs - a.runs || b.legalBalls - a.legalBalls)[0];
  if (stand && stand.runs > 0) {
    const text =
      stand.endedBy === null
        ? `${stand.a} and ${stand.b} shared an unbroken stand of ${stand.runs} off ${plural(stand.legalBalls, 'ball')}`
        : `${stand.a} and ${stand.b} added ${stand.runs} for the ${ordinal(stand.endedBy)} wicket off ${plural(stand.legalBalls, 'ball')}`;
    out.push({ kind: 'partnership', weight: 30 + stand.runs * 0.7, text, names: [stand.a, stand.b] });
  }

  if (oversPerInnings >= 10) {
    const death = balls.filter((b) => b.over >= oversPerInnings - 5);
    if (death.length > 0) {
      const runs = death.reduce((n, b) => n + b.total, 0);
      const lost = death.filter((b) => b.wicket).length;
      const lastOver = death[death.length - 1]!.over + 1;
      const window = lastOver === oversPerInnings - 4 ? `over ${lastOver}` : `overs ${oversPerInnings - 4} to ${lastOver}`;
      out.push({
        kind: 'death_burst',
        weight: runs >= 40 ? 35 + (runs - 40) * 1.5 : 20 + runs / 4,
        text: `${team} scored ${runs} in ${window}${lost > 0 ? `, losing ${plural(lost, 'wicket')}` : ''}`,
        names: [],
      });
    }
  }

  if (card.legalBalls >= 36) {
    const pp = balls.filter((b) => b.over < 6);
    const runs = pp.reduce((n, b) => n + b.total, 0);
    const lost = pp.filter((b) => b.wicket).length;
    out.push({ kind: 'powerplay', weight: 30 + Math.max(0, runs - 36), text: `${team} made ${runs}/${lost} in the powerplay`, names: [] });
  }

  const overLine = [...card.overLines].filter((o) => o.legalBalls > 0).sort((a, b) => b.runs - a.runs || a.over - b.over)[0];
  if (overLine) {
    out.push({
      kind: 'best_over',
      weight: 30 + Math.max(0, overLine.runs - 10) * 2.5,
      text: `The ${ordinal(overLine.over + 1)} over, from ${overLine.bowler}, produced ${overLine.runs} runs${overLine.wickets > 0 ? ` and ${plural(overLine.wickets, 'wicket')}` : ''}`,
      names: [overLine.bowler],
    });
  }

  const fours = card.batters.reduce((n, b) => n + b.fours, 0);
  const sixes = card.batters.reduce((n, b) => n + b.sixes, 0);
  if (fours + sixes > 0) {
    out.push({
      kind: 'boundaries',
      weight: 28 + (fours * 4 + sixes * 6) * 0.15,
      text: `${team} hit ${plural(fours, 'four')} and ${plural(sixes, 'six', 'sixes')}, worth ${fours * 4 + sixes * 6} of their ${card.runs} runs`,
      names: [],
    });
  }

  const ex = card.extras;
  const parts = [
    ex.wides > 0 ? plural(ex.wides, 'wide') : '',
    ex.noBalls > 0 ? plural(ex.noBalls, 'no-ball') : '',
    ex.byes > 0 ? plural(ex.byes, 'bye') : '',
    ex.legByes > 0 ? plural(ex.legByes, 'leg bye') : '',
  ].filter(Boolean);
  out.push({
    kind: 'extras',
    weight: 20 + (ex.total >= 10 ? (ex.total - 10) * 3 + 15 : 0),
    text: ex.total === 0 ? `${bowlingTeam} did not concede a single extra` : `${bowlingTeam} conceded ${ex.total} extras (${parts.join(', ')})`,
    names: [],
  });

  out.push({ kind: 'pace', weight: 25, text: `${team} scored at ${card.runRate} runs an over`, names: [] });
  return out;
}

/** Overs-related candidates are variations on one theme: at most one of them makes the cut. */
const FAMILY: Partial<Record<HighlightKind, string>> = { powerplay: 'overs', best_over: 'overs', death_burst: 'overs', boundaries: 'filler', extras: 'filler', pace: 'filler' };

function choose(cands: Candidate[], fallback: Candidate[]): Candidate[] {
  const sorted = [...cands].sort((a, b) => b.weight - a.weight);
  const chosen: Candidate[] = [];
  const families = new Set<string>();
  for (const c of sorted) {
    if (chosen.length === 3) break;
    const family = FAMILY[c.kind] ?? c.kind;
    if (families.has(family)) continue;
    families.add(family);
    chosen.push(c);
  }
  for (const c of sorted) {
    if (chosen.length === 3) break;
    if (!chosen.includes(c)) chosen.push(c);
  }
  for (const c of fallback) {
    if (chosen.length === 3) break;
    chosen.push(c);
  }
  return chosen.sort((a, b) => b.weight - a.weight);
}

const numbersIn = (text: string): string[] => text.match(/\d+(?:\.\d+)?/g) ?? [];

/** Headline plus exactly three highlights ranked from the stored balls: the fallback for, and the only facts of, an LLM rewrite. Never throws. */
export function buildTemplateSummary(gameBalls: Ball[], innings: number, oversPerInnings = 20, fallbackBall?: Ball): TemplateSummary {
  const own = gameBalls.filter((b) => b.innings === innings);
  const balls = own.length > 0 ? own : fallbackBall ? [fallbackBall] : [];
  const card = buildInnings(balls, oversPerInnings);
  const first = innings >= 2 ? buildInnings(gameBalls.filter((b) => b.innings === 1), oversPerInnings) : null;

  if (!card) {
    const text = [`Innings ${innings} is complete`, 'The scorecard is available in the match centre', 'Full ball-by-ball commentary is available'] as [string, string, string];
    return {
      battingTeam: '',
      headline: `Innings ${innings} complete`,
      score: '',
      highlights: text,
      kinds: ['filler', 'filler', 'filler'],
      facts: { numbers: new Set(numbersIn(text.join(' '))), names: [], teams: [], anchors: [] },
      llmFacts: { innings, headline: `Innings ${innings} complete`, highlights: text },
    };
  }

  const last = balls[balls.length - 1]!;
  const result = last.matchEnd ? last.result : null;
  const headline = headlineOf(card, first, oversPerInnings);
  const score = `${card.runs}/${card.wickets} (${oversString(card.legalBalls)} ov)`;
  const team = card.battingTeam;
  const generic: Candidate[] = [
    { kind: 'filler', weight: 3, text: `${team} finished on ${card.runs}/${card.wickets} after ${oversText(card.legalBalls)}`, names: [] },
    { kind: 'filler', weight: 2, text: `${card.bowlingTeam} took ${plural(card.wickets, 'wicket')}`, names: [] },
    { kind: 'filler', weight: 1, text: `${team} faced ${plural(card.legalBalls, 'legal ball')}`, names: [] },
  ];
  const chosen = choose(candidates(balls, card, first, result, oversPerInnings), generic);
  const highlights = chosen.map((c) => c.text) as [string, string, string];

  const names = [...new Set(chosen.flatMap((c) => c.names))];
  const numbers = new Set(numbersIn([headline, score, result ?? '', ...highlights].join(' ')));
  const allowClaims: string[] = [];
  if (card.batters.some((b) => b.runs >= 50)) allowClaims.push('fifty');
  if (card.batters.some((b) => b.runs >= 100)) allowClaims.push('century');
  const teams = [card.battingTeam, card.bowlingTeam];
  const teamWords = teams.flatMap((code) => [code.toLowerCase(), ...(TEAM_BY_CODE[code]?.name.toLowerCase().split(' ') ?? [])]);
  const anchors = [...numbers, ...names.flatMap((n) => n.toLowerCase().split(' ')), ...teamWords];
  // "Match tied" has no number, name or team to anchor a rewrite to: its own words do.
  if (result && !/\d/.test(result)) anchors.push(...(result.toLowerCase().match(/[a-z]{3,}/g) ?? []));

  return {
    battingTeam: card.battingTeam,
    headline,
    score,
    highlights,
    kinds: chosen.map((c) => c.kind),
    facts: { numbers, names, teams, allowClaims, anchors },
    llmFacts: { innings, battingTeam: card.battingTeam, bowlingTeam: card.bowlingTeam, score, headline, highlights, ...(result ? { result } : {}) },
  };
}
