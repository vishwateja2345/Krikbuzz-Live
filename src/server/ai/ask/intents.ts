import type { AskIntent } from '../../../shared/types';
import { Roster, type RosterPlayer } from './entities';
import { KNOWN, ORDINAL_WORDS, PATTERNS, RX, STOPWORDS, isFour, isSix, type Concept } from './lexicon';
import { isAlpha, normalizeText, numberOf, tokenize } from './normalize';
import type { Metric, ParseOutcome, Plan, PlanParams } from './types';

const STOP = new Set(STOPWORDS);
const ORDINALS = Object.keys(ORDINAL_WORDS).join('|');

export interface ParseEnv {
  roster: Roster;
  oversPerInnings: number;
}

function clean(p: PlanParams): PlanParams {
  return Object.fromEntries(Object.entries(p).filter(([, v]) => v !== undefined && !(Array.isArray(v) && v.length === 0))) as PlanParams;
}

function plan(intent: AskIntent, params: PlanParams = {}): ParseOutcome {
  const p: Plan = { intent, params: clean(params), plannedBy: 'rules' };
  return { kind: 'plan', plan: p };
}

function refuse(reason: Extract<ParseOutcome, { kind: 'refuse' }>['reason'], extra: { name?: string; candidates?: string[] } = {}): ParseOutcome {
  return { kind: 'refuse', reason, ...extra };
}

function looksMashed(w: string): boolean {
  if (w.length < 4) return false;
  return !/[aeiouy]/.test(w) || /[^aeiouy]{5,}/.test(w);
}

/** Nothing that reads like a word: empty, only digits, or keyboard mashing. */
function senseless(tokens: string[]): boolean {
  const words = tokens.filter(isAlpha);
  return words.length === 0 || words.every((w) => !KNOWN.has(w) && looksMashed(w));
}

function countAfter(text: string, re: RegExp, cap: number): number | undefined {
  const m = re.exec(text);
  if (!m?.[1]) return undefined;
  const n = numberOf(m[1]);
  return n !== null && n >= 1 ? Math.min(n, cap) : undefined;
}

function overSelector(text: string, oversPerInnings: number): { over: number | 'last' | 'current'; n?: number } | undefined {
  const num =
    /\b(\d{1,2})(?:st|nd|rd|th)?\s+over\b/.exec(text) ??
    /\bover\s+(?:number\s+|no\s+|num\s+)?(\d{1,2})\b/.exec(text) ??
    new RegExp(`\\b(${ORDINALS})\\s+over\\b`).exec(text);
  if (num) {
    const n = numberOf(num[1]);
    if (n !== null && n >= 1) return { over: n };
  }
  if (/\bfinal\s+over\b/.test(text)) return { over: oversPerInnings };
  if (/\b(?:this|current|ongoing|present)\s+over\b|\bover\s+(?:in\s+progress|going\s+on)\b|\bis\s+over\s+(?:mein|me|main|ke|ki)\b/.test(text)) return { over: 'current' };
  if (/\b(?:last|previous|latest|pichla|pichli|pichle|aakhri|akhri)\s+(?:\w+\s+)?overs?\b/.test(text)) {
    const n = countAfter(text, /\blast\s+(\d{1,2}|[a-z]+)\s+overs\b/, 5);
    return n && n > 1 ? { over: 'last', n } : { over: 'last' };
  }
  return undefined;
}

/** "Best economy", "most expensive bowler", "best strike rate". Null when another rule should decide. */
function rateLeaderPlan(text: string, has: (c: Concept) => boolean, scope: Pick<PlanParams, 'team' | 'innings'>): ParseOutcome | null {
  // Without this, "conceded the most runs" would read as "most runs" and name a batter.
  if (has('runs') && /\b(?:conced\w*|gave|given|giving|leak\w*)\b/.test(text) && !/\bteams?\b/.test(text)) {
    const leaking = /\bleak\w*\b/.test(text);
    if (!has('most') && !has('least') && !leaking) return null;
    if (has('over') || has('powerplay') || has('ball') || has('extras') || has('boundary')) return null;
    return plan('top_bowler', { rankBy: 'runs_conceded', mode: has('least') ? 'least' : 'most', ...scope });
  }
  const expensive = /\b(?:most\s+expensive|costliest)\s+bowlers?\b/.test(text);
  const economy = has('economy') || expensive;
  if (economy === has('strikeRate')) return null;
  // A ranking inside a phase, one over or a position other than first is not something the tool can compute.
  if (has('over') || has('powerplay') || has('ball') || /\b(?:second|2nd|third|3rd|fourth|4th|fifth|5th)\s+(?:highest|top|best|most|leading|lowest|worst)\b/.test(text)) return null;
  const worst = /\bworst\b/.test(text);
  if (economy) {
    const most = /\b(?:highest|poorest)\b/.test(text) || worst || expensive;
    if (!most && !has('most') && !has('least')) return null;
    if (/\bleast\s+economical\b/.test(text)) return plan('top_bowler', { rankBy: 'economy', mode: 'least', ...scope });
    return plan('top_bowler', { rankBy: 'economy', mode: most ? 'least' : 'best', ...scope });
  }
  // A bowling strike rate is a different figure that the scorecard does not hold.
  if (has('bowling')) return refuse('unsupported');
  if (!worst && !has('most') && !has('least')) return null;
  return plan('top_scorer', { rankBy: 'strike_rate', mode: worst || has('least') ? 'least' : 'best', ...scope });
}

/**
 * Deterministic question parser: the first stage of "ask the match". It never calls anything, so it is instant and
 * cannot be talked into anything: injection attempts, predictions and unknown people are refused before any intent
 * is considered.
 */
export function parseQuestion(raw: string, env: ParseEnv): ParseOutcome {
  const norm = normalizeText(raw);
  const tokens = tokenize(norm);

  if (senseless(tokens)) return refuse('gibberish');
  if (PATTERNS.markup.test(raw) || PATTERNS.sql.test(raw) || PATTERNS.injection.some((re) => re.test(norm))) return refuse('injection');
  if (PATTERNS.greeting.test(norm)) return refuse('personal');

  const ent = env.roster.scan(tokens, raw);
  const text = ent.text.replace(PATTERNS.polite, ' ').replace(/\s+/g, ' ').trim();
  const has = (c: Concept): boolean => RX[c].test(text);
  const six = isSix(text);
  const four = isFour(text);

  if (PATTERNS.rulesTerm.test(text) || has('rules')) return refuse('rules');
  if (has('personal')) return refuse('personal');
  if (has('future') || PATTERNS.canWin.test(text) || PATTERNS.hinglishFuture.test(text)) return refuse('future');
  if (has('otherMatch')) return refuse('other_match');
  if (has('opinion')) return refuse('opinion');
  if (has('career')) return refuse('career');
  if (has('noData') || PATTERNS.pitchWicket.test(text)) return refuse('no_data');

  if (ent.ambiguous.length > 0) return refuse('ambiguous_player', { candidates: ent.ambiguous[0]!.map((p) => p.name) });
  if (ent.foreignPlayers.length > 0) return refuse('unknown_player', { name: ent.foreignPlayers[0] });
  if (ent.foreignTeams.length > 0) return refuse('unknown_team', { name: ent.foreignTeams[0] });
  if (ent.unknownNames.length > 0) return refuse('unknown_player', { name: ent.unknownNames[0] });

  const rateLed = ent.players.length === 0 ? rateLeaderPlan(text, has, { team: ent.teams.length === 1 ? ent.teams[0] : undefined, innings: has('innings2') ? 2 : has('innings1') ? 1 : undefined }) : null;
  if (rateLed) return rateLed;

  if (PATTERNS.unsupported.some((re) => re.test(text))) return refuse('unsupported');

  const P: RosterPlayer[] = ent.players.slice(0, 3);
  const players = P.map((p) => p.name);
  const hasPlayer = P.length > 0;
  const team = ent.teams.length === 1 ? ent.teams[0] : undefined;
  const innings: 1 | 2 | undefined = has('innings2') ? 2 : has('innings1') ? 1 : undefined;
  const scope = { team, innings };
  const bowlSide = has('concede');

  if (has('yetToBat')) return plan('players', { group: 'yet_to_bat', team });
  const statsish = has('runs') || has('wicket') || has('score') || has('howMany') || has('out') || has('most') || has('boundary') || six || four || has('extras');
  if (!hasPlayer && !statsish && (has('squad') || (has('who') && has('playing') && !has('current')))) return plan('players', { team });

  if ((has('lastWicket') || (has('out') && has('last') && !hasPlayer)) && !has('howMany')) return plan('dismissal', { mode: 'last', ...scope });
  const batFirst = /\b(?:who|which\s+team)\s+(?:batted|bats|bat|batting|is\s+batting)\s+(first|second)\b/.exec(text);
  if (batFirst?.[1]) return plan('team_total', { innings: batFirst[1] === 'first' ? 1 : 2 });
  if (/\bwhich\s+team\s+(?:is\s+)?(?:batting|chasing)\b/.test(text)) return plan('score');
  if (/\bwhich\s+team\s+(?:is\s+)?(?:bowling|fielding)\b/.test(text)) return plan('current_bowler');
  // A qualifier the tool would ignore must not silently change the question: refuse instead.
  const overQ = has('over') ? overSelector(text, env.oversPerInnings) : undefined;
  const windowQ = overQ !== undefined || (has('ball') && has('last'));
  const breakdown = has('runRate') || has('reqRate') || has('partnership') || has('powerplay') || has('dot') || has('extras') || six || four || has('boundary');
  if ((hasPlayer && (has('fow') || has('powerplay') || windowQ)) || (windowQ && breakdown)) return refuse('unsupported');
  if (has('fow')) return plan('fall_of_wickets', scope);
  if (hasPlayer && has('who') && has('wicket') && has('taken')) return plan('dismissal', { players, ...scope });
  if (hasPlayer && has('out') && !six && !four) return plan('dismissal', { players, ...scope });
  if (!hasPlayer && has('out') && (has('who') || /\bdismissals?\b/.test(text)) && !has('howMany')) return plan('dismissal', { mode: 'all', ...scope });

  if (has('partnership')) {
    const opening = /\bopening\s+(?:pair|stand|partnership)\b|\bfirst\s+(?:wicket\s+)?(?:partnership|stand)\b/.test(text);
    return plan('partnership', { mode: hasPlayer ? 'pair' : opening ? 'first' : has('most') ? 'best' : 'current', players, ...scope });
  }

  if (has('reqRate') || (has('runRate') && has('need'))) return plan('required_rate', scope);
  if (has('runRate')) return plan('run_rate', scope);
  if (has('economy') && !hasPlayer) return refuse('unsupported');
  if (has('maiden') && !hasPlayer) return refuse('unsupported');

  if (has('powerplay')) return plan('powerplay', scope);
  if (has('dot')) {
    const role = has('bowling') || bowlSide ? 'bowl' : has('faced') || has('batting') ? 'bat' : undefined;
    return plan('dot_balls', { players, role, ...scope, side: role === 'bowl' ? 'bowl' : undefined });
  }

  if (has('extras') && !six && !four) {
    const metric: Metric | undefined = /\bwides?\b/.test(text)
      ? 'wides'
      : /\bno\s*balls?\b|\bnoballs?\b/.test(text)
        ? 'noballs'
        : /\bleg\s*byes?\b|\blegbyes?\b/.test(text)
          ? 'legbyes'
          : /\bbyes\b/.test(text)
            ? 'byes'
            : undefined;
    return plan('extras', { metric, players, ...scope, side: bowlSide || has('bowling') ? 'bowl' : undefined });
  }

  if (six || four || has('boundary')) {
    const metric: Metric | undefined = six && !four ? 'sixes' : four && !six ? 'fours' : undefined;
    return plan('boundaries', {
      metric,
      mode: !hasPlayer && has('most') ? 'most' : has('last') && !has('howMany') && !has('ball') ? 'last' : undefined,
      players,
      ...scope,
      role: bowlSide ? 'bowl' : undefined,
      side: bowlSide ? 'bowl' : undefined,
    });
  }

  const notation = /\b(\d{1,2}\.[1-6])\b/.exec(text);
  if (notation && !has('howMany') && (has('ball') || has('over') || has('bowling') || PATTERNS.whatHappened.test(text))) return plan('last_balls', { ball: notation[1], innings });

  if (has('over')) {
    if ((has('most') || has('least')) && !/\bovers\b/.test(text)) return plan('best_over', { mode: has('least') && !has('most') ? 'least' : 'most', ...scope });
    if (overQ) return plan('over_runs', { over: overQ.over, n: overQ.n, ...scope });
    if (has('howMany') && /\bovers\b/.test(text) && !has('need') && !has('ball') && !has('wicket') && !has('runs') && !hasPlayer) return plan('score', scope);
  }

  if ((has('ball') && (has('last') || /\blast\s+\w+\s+(?:balls?|deliveries)\b/.test(text))) || PATTERNS.whatHappened.test(text)) {
    const n = countAfter(text, /\b(?:last|recent|latest|previous|pichli|pichle|aakhri)\s+(\d{1,2}|[a-z]+)\s+(?:balls?|deliveries|gend\w*)\b/, 12);
    const plural = /\b(?:balls|deliveries|gendein)\b/.test(text);
    return plan('last_balls', { n: n ?? (plural ? 6 : 1) });
  }

  if (!hasPlayer) {
    if (has('crease') || (has('who') && (has('batting') || has('khel')) && !has('most')) || (has('who') && has('playing') && has('current')) || (has('current') && has('batting') && !has('most'))) {
      return plan('current_batters');
    }
    if (has('bowling') && !has('most') && !has('taken') && !has('wicket') && (has('who') || has('current'))) return plan('current_bowler');
  }

  const top = countAfter(text, /\btop\s+(\d{1,2}|[a-z]+)\b/, 5) ?? countAfter(text, /\b(\d{1,2}|[a-z]+)\s+(?:top\s+)?(?:scorers|batters|batsmen|bowlers)\b/, 5);
  const plural = /\b(?:scorers|batters|batsmen|bowlers)\b/.test(text);
  const n = top ?? (plural && has('most') ? 3 : undefined);

  if (!hasPlayer) {
    const wantsBowler = has('most') && (has('wicket') || has('bowling')) && !has('scorer') && !has('runs');
    if (wantsBowler || (has('who') && has('taken') && has('wicket'))) return plan('top_bowler', { n, ...scope });
    if (has('fifty') || has('hundred')) return plan('top_scorer', { threshold: has('hundred') ? 100 : 50, ...scope });
    if ((has('most') && (has('runs') || has('scorer') || has('score') || has('batting') || has('scored'))) || has('scorer') || (has('who') && has('scored'))) {
      return plan('top_scorer', { n, ...scope });
    }
  }

  if (hasPlayer) {
    const bowl = has('bowling') || has('wicket') || has('economy') || has('taken');
    const bat = has('batting') || has('runs') || has('score') || has('scored') || has('strikeRate') || has('ball');
    const role = bowl && !bat ? 'bowl' : bat && !bowl ? 'bat' : undefined;
    return plan(role === 'bowl' ? 'bowler_stats' : 'batter_stats', { players, role });
  }

  if (has('wicket') || (has('out') && has('howMany'))) return plan('wickets', { ...scope, side: has('taken') ? 'bowl' : undefined });

  const focus: PlanParams['focus'] | undefined = has('need')
    ? has('runs')
      ? 'need'
      : has('ball') || has('over')
        ? 'left'
        : 'need'
    : has('target')
      ? 'target'
      : has('result')
        ? 'result'
        : undefined;
  if (focus || has('status') || has('aheadBehind') || /\b(?:which|what)\s+innings\b/.test(text) || (has('who') && /\bleading\b/.test(text)) || (has('innings2') && !has('score') && !has('runs') && !has('total'))) {
    return plan('match_status', { focus, team });
  }

  if (has('total') || (has('runs') && has('howMany') && (team || innings !== undefined))) return plan('team_total', scope);
  if (has('score') || has('runs') || (has('howMany') && has('scored'))) return plan('score', scope);
  if (team) return plan('score', scope);

  // No concept at all: only worth the LLM planner when the question has some structure.
  const concepts = tokens.filter((t) => isAlpha(t) && KNOWN.has(t) && !STOP.has(t));
  if (tokens.length >= 3 && concepts.length > 0) return { kind: 'unknown' };
  return refuse('unsupported');
}
