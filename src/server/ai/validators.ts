import type { DismissalKind } from '../../shared/types';
import { phaseOf } from '../../shared/cricket';
import { TEAMS } from '../../shared/teams';
import { findRoleMismatch } from './roles';
import { isOrdinaryStarter } from './starters';
import { allowedNumbers, type BallLike, type CommentaryContext } from './templates';

/** Grounding validators: the first violation is returned as a reason like `number_not_in_facts:57` (stable code before the colon). */
export type ValidationResult = { ok: true } | { ok: false; reason: string };

export const MAX_LINE_CHARS = 220;
export const MAX_HIGHLIGHT_CHARS = 200;
export const MAX_HEADLINE_CHARS = 120;

const OK: ValidationResult = { ok: true };
const fail = (reason: string): ValidationResult => ({ ok: false, reason });

/** `number_not_in_facts:57` -> `number_not_in_facts` (bounded set of keys for metrics). */
export const reasonCode = (reason: string): string => reason.split(':', 1)[0]!;

// ---------------------------------------------------------------------------------------------- text helpers

/** Lowercase, straight apostrophes, hyphens and dashes as spaces: "No-ball" -> "no ball". */
function normalise(text: string): string {
  return text
    .toLowerCase()
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u2010-\u2015\u2212-]+/g, ' ')
    .replace(/\s+/g, ' ');
}

interface Tok {
  raw: string;
  lower: string;
  start: number;
  end: number;
  num: boolean;
}

const TOKEN_RE = /\d+(?:\.\d+)?|\p{L}+(?:['\u2019]\p{L}+)*/gu;

function tokenize(text: string): Tok[] {
  const out: Tok[] = [];
  for (const m of text.matchAll(TOKEN_RE)) {
    const raw = m[0];
    const start = m.index ?? 0;
    const c = raw.charCodeAt(0);
    out.push({ raw, lower: raw.toLowerCase().replace(/\u2019/g, "'"), start, end: start + raw.length, num: c >= 48 && c <= 57 });
  }
  return out;
}

const stripPossessive = (w: string): string => w.replace(/'s$/, '');

// ---------------------------------------------------------------------------------------------- format

const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
const INVISIBLE = /[\u200b-\u200f\u202a-\u202e\u2060\ufeff]/;
const EMOJI = /[\p{Extended_Pictographic}\p{Emoji_Presentation}\u{1F1E6}-\u{1F1FF}\u20e3\ufe0f]/u;
const EMOTICON = /(?:^|\s)[:;=]['-]?[()dDpP](?=\s|$|[.!?,])/;
const MARKDOWN = /[*_~`|\\<>]|^\s*(?:[-+\u2022]\s|\d+[.)]\s)|\]\(/;
const JSON_ARTIFACT = /[{}[\]]/;
const URL_OR_HANDLE = /https?:\/\/|www\.|\b[a-z0-9-]+\.(?:com|net|org|io|in|co|app|ai)\b|(?:^|\s)@\w/i;
const META = /\b(?:as an ai|language model|i cannot|i can't|i am unable|i'm unable|i'm sorry|json|openai|chatgpt|gemini|llm)\b|\bhere (?:is|are) the\b/i;

function checkFormat(line: string, maxChars: number): ValidationResult {
  if (line.length === 0) return fail('empty');
  if (line.length > maxChars) return fail('too_long');
  if (/[\r\n\u2028\u2029]/.test(line)) return fail('multiline');
  if (CONTROL.test(line) || INVISIBLE.test(line)) return fail('control_chars');
  if (EMOJI.test(line) || EMOTICON.test(line)) return fail('emoji');
  if (line.includes('#')) return fail('hashtag');
  if (MARKDOWN.test(line)) return fail('markdown');
  if (JSON_ARTIFACT.test(line)) return fail('json_artifact');
  if (URL_OR_HANDLE.test(line)) return fail('url_or_handle');
  if (META.test(line)) return fail('meta_text');
  if (!/\p{L}/u.test(line)) return fail('no_letters');
  return OK;
}

// ---------------------------------------------------------------------------------------------- claims

type Claim = readonly [key: string, re: RegExp];

/** Statements no delivery's data can support. A key listed in the allow set (milestone, ...) lifts that one rule. */
const CLAIMS: Claim[] = [
  ['hat_trick', /\bhat trick\b/],
  ['maiden', /\bmaidens?\b/],
  ['record', /\brecords?\b/],
  ['career', /\bcareers?\b/],
  ['debut', /\bdebut(?:ant|ants|s)?\b/],
  ['streak', /\bstreaks?\b/],
  ['first_time', /\b(?:first|second|third|fourth|fifth) time\b/],
  ['fifty', /\bfifty\b(?! (?:one|two|three|four|five|six|seven|eight|nine)\b)|\bhalf century\b|\bhalf ton\b/],
  ['century', /\b(?:(?<!half )century|hundred|ton|three figures|triple figures)\b/],
  ['milestone', /\bmilestones?\b/],
  ['duck', /\bduck\b/],
  ['golden_duck', /\bgolden duck\b/],
  ['superlative', /\b(?:best|worst|highest|lowest|biggest|longest|fastest|quickest|slowest|farthest|furthest|most expensive|top scorer|top score|leading)\b/],
  [
    'crowd',
    /\b(?:crowds?|fans?|spectators?|supporters?|stadium|atmosphere|applause|ovation|cheers?|cheered|cheering|roars?|roared|roaring|chants?|chanting|erupt(?:s|ed|ion)?|deafening|sell ?out|packed house)\b/,
  ],
  [
    'weather',
    /\b(?:weather|rain(?:s|ing|y)?|drizzle|showers?|suns?|sunny|sunshine|sunlight|humid(?:ity)?|overcast|clouds?|cloudy|dew|windy|breeze|heat|floodlights?|under the lights|dusk|twilight)\b/,
  ],
  [
    'pitch',
    /\bpitch report\b|\b(?:pitch|surface|track|deck|wicket) (?:is|has|looks|seems|offers|offering|assists|assisting|helps|helping|conditions)\b|\bsticky\b|\bdusty\b|\bcrumbling\b|\btwo paced\b/,
  ],
  ['umpire_review', /\b(?:third umpire|tv umpire|drs|reviews?|reviewed|referral|replays?|snicko|hot ?spot|hawk ?eye|ultra ?edge|umpire's call|soft signal|overturned)\b/],
  ['appeal', /\bappeal(?:s|ed|ing)?\b/],
  [
    'history',
    /\b(?:previous|earlier) (?:ball|over|delivery|match|game|innings|season|year)\b|\blast (?:match|game|season|year)\b|\bearlier\b|\bbefore that\b|\bagain\b|\byet another\b|\bonce more\b|\bback to back\b|\bconsecutive\b|\bsuccessive\b|\bin a row\b|\bon the trot\b/,
  ],
  ['last_ball', /\blast (?:ball|over|delivery)\b/],
  ['tournament', /\b(?:season|tournament|series|league|ipl|bcci|icc|world cup|trophy|semi ?final|quarter ?final|playoffs?|points table|net run rate|nrr)\b/],
  [
    'player_profile',
    /\b(?:veteran|youngster|rookie|captain|skipper|legend|legendary|seasoned|experienced|all ?rounder|spinner|pacer|seamer|paceman|fast bowler|spin bowler|left arm|right arm|left hand(?:ed|er)?|right hand(?:ed|er)?|southpaw|lefty|opener|opening batter|finisher|tail ?ender|pace (?:bowler|attack|spearhead)|spin (?:attack|wizard)|strike bowler)\b/,
  ],
  ['stats', /\b(?:average|strike rate|economy|run rate|required rate|win probability|chances of winning|odds|percent|percentage)\b|%/],
  ['fielding_event', /\b(?:dropped|spill(?:s|ed)|put down|misfield(?:s|ed|ing)?|fumbl(?:e|es|ed|ing)|overthrows?|diving|dives|dived|slides|sliding)\b/],
];

function checkClaims(n: string, allowed: ReadonlySet<string>): ValidationResult {
  for (const [key, re] of CLAIMS) {
    if (allowed.has(key)) continue;
    const m = re.exec(n);
    if (m) return fail(`unsupported_claim:${m[0].trim()}`);
  }
  return OK;
}

function ballAllowances(b: BallLike, ctx: CommentaryContext): Set<string> {
  const s = new Set<string>();
  if (ctx.milestone === 50) s.add('fifty');
  if (ctx.milestone === 100) s.add('century');
  if (ctx.milestone) s.add('milestone');
  if (b.wicket) s.add('appeal');
  if (b.inningsEnd || b.matchEnd) s.add('last_ball');
  if (b.wicket && ctx.outRuns === 0) s.add('duck');
  if (b.wicket && ctx.outRuns === 0 && ctx.outBalls === 1) s.add('golden_duck');
  return s;
}

// ---------------------------------------------------------------------------------------------- numbers

export interface NumberFacts {
  all: ReadonlySet<string>;
  /** Number words up to ten that stand alone ("four!", "two") must equal a run, extra or wicket count, not just any fact. */
  small: ReadonlySet<string>;
  /** Numbers allowed next to "runs", "wickets", ...: a number that is a fact elsewhere may still be wrong there. */
  runs: ReadonlySet<string>;
  wickets: ReadonlySet<string>;
  balls: ReadonlySet<string>;
  overs: ReadonlySet<string>;
  innings: ReadonlySet<string>;
}

type UnitKey = 'runs' | 'wickets' | 'balls' | 'overs' | 'innings';

function numberFacts(b: BallLike, ctx: CommentaryContext): NumberFacts {
  const fromResult = b.result?.match(/\d+/g) ?? [];
  const mk = (xs: Array<number | string | null | undefined>): Set<string> => {
    const s = new Set<string>(fromResult);
    for (const x of xs) if (x !== null && x !== undefined) s.add(String(x));
    return s;
  };
  const need = b.target != null ? Math.max(b.target - b.score.runs, 0) : null;
  const ballsLeft = b.target != null && ctx.oversPerInnings ? Math.max(ctx.oversPerInnings * 6 - b.score.legalBalls, 0) : null;
  return {
    all: allowedNumbers(b, ctx),
    small: mk([b.runs, b.extras, b.total, b.extras > 1 ? b.extras - 1 : null, b.score.wickets, 10 - b.score.wickets, ctx.milestone]),
    runs: mk([
      b.runs,
      b.extras,
      b.total,
      b.extras > 1 ? b.extras - 1 : null,
      b.score.runs,
      b.target,
      need,
      b.inningsEnd && b.innings === 1 ? b.score.runs + 1 : null,
      ctx.batterRuns,
      ctx.outRuns,
      ctx.milestone,
    ]),
    wickets: mk([b.score.wickets, 10 - b.score.wickets]),
    balls: mk([ctx.batterBalls, ctx.outBalls, ballsLeft, b.ball]),
    overs: mk([b.over, b.over + 1, Math.floor(b.score.legalBalls / 6), b.score.overs, `${b.over}.${b.ball}`]),
    innings: mk([b.innings]),
  };
}

const CARDINALS = new Map<string, number>([
  ['zero', 0], ['one', 1], ['two', 2], ['three', 3], ['four', 4], ['five', 5], ['six', 6], ['seven', 7], ['eight', 8], ['nine', 9],
  ['ten', 10], ['eleven', 11], ['twelve', 12], ['thirteen', 13], ['fourteen', 14], ['fifteen', 15], ['sixteen', 16], ['seventeen', 17],
  ['eighteen', 18], ['nineteen', 19], ['hundred', 100], ['thousand', 1000], ['dozen', 12], ['twice', 2], ['thrice', 3], ['couple', 2],
]);
const TENS = new Map<string, number>([['twenty', 20], ['thirty', 30], ['forty', 40], ['fifty', 50], ['sixty', 60], ['seventy', 70], ['eighty', 80], ['ninety', 90]]);
const ORDINALS = new Map<string, number>([
  ['first', 1], ['second', 2], ['third', 3], ['fourth', 4], ['fifth', 5], ['sixth', 6], ['seventh', 7], ['eighth', 8], ['ninth', 9], ['tenth', 10],
  ['eleventh', 11], ['twelfth', 12], ['thirteenth', 13], ['fourteenth', 14], ['fifteenth', 15], ['sixteenth', 16], ['seventeenth', 17],
  ['eighteenth', 18], ['nineteenth', 19], ['twentieth', 20], ['thirtieth', 30], ['fortieth', 40], ['fiftieth', 50], ['hundredth', 100],
]);
const UNIT_OF = new Map<string, UnitKey>([
  ['wicket', 'wickets'], ['wickets', 'wickets'],
  ['run', 'runs'], ['runs', 'runs'], ['extra', 'runs'], ['extras', 'runs'], ['bye', 'runs'], ['byes', 'runs'], ['wides', 'runs'],
  ['ball', 'balls'], ['balls', 'balls'], ['delivery', 'balls'], ['deliveries', 'balls'],
  ['over', 'overs'], ['overs', 'overs'],
  ['innings', 'innings'],
]);
/** Counts of events ("two fours", "third boundary") are never in a single delivery's facts. */
const EVENT_NOUNS = new Set(['four', 'fours', 'six', 'sixes', 'boundary', 'boundaries', 'dot', 'dots', 'maximum', 'maximums', 'single', 'singles', 'time', 'times']);
/** After a count or a determiner "four" and "six" are boundary nouns ("a six", "1 four"), not numbers. */
const DETERMINERS = new Set(['a', 'an', 'the', 'his', 'her', 'their', 'its', 'another', 'each', 'every', 'that', 'this', 'one']);
const MODIFIERS = new Set(['more', 'additional', 'valuable', 'crucial', 'vital', 'precious', 'quick', 'handy', 'important', 'big', 'huge', 'easy']);
const ORDINAL_SUFFIX = /^(?:st|nd|rd|th)$/;
const JOINT = /^[\s-]$/;
const SPACES = /^[\s-]+$/;

interface NumberRef {
  value: string;
  ordinal: boolean;
  /** Tokens it spans: 2 for "4th" and "forty-five". */
  used: number;
  boundaryNoun: boolean;
}

/** Reads the number starting at token i: digits, a number word, a compound ("forty-five") or an ordinal ("4th", "third"). */
function readNumber(text: string, toks: Tok[], i: number): NumberRef | null {
  const t = toks[i]!;
  const prev = toks[i - 1];
  if (t.num) {
    if (prev && prev.end === t.start && !prev.num) return null; // T20
    const nx = toks[i + 1];
    const suffix = nx && !nx.num && nx.start === t.end ? nx.lower : '';
    const ordinal = ORDINAL_SUFFIX.test(suffix);
    return { value: t.raw.includes('.') ? t.raw : String(parseInt(t.raw, 10)), ordinal, used: ordinal || suffix === 's' ? 2 : 1, boundaryNoun: false };
  }
  const tens = TENS.get(t.lower);
  if (tens !== undefined) {
    const nx = toks[i + 1];
    if (nx && !nx.num && JOINT.test(text.slice(t.end, nx.start))) {
      const unit = CARDINALS.get(nx.lower);
      if (unit !== undefined && unit >= 1 && unit <= 9) return { value: String(tens + unit), ordinal: false, used: 2, boundaryNoun: false };
      const unitOrdinal = ORDINALS.get(nx.lower);
      if (unitOrdinal !== undefined && unitOrdinal >= 1 && unitOrdinal <= 9) return { value: String(tens + unitOrdinal), ordinal: true, used: 2, boundaryNoun: false };
    }
    return { value: String(tens), ordinal: false, used: 1, boundaryNoun: false };
  }
  const cardinal = CARDINALS.get(t.lower);
  if (cardinal !== undefined) {
    const noun = (t.lower === 'four' || t.lower === 'six') && !!prev && (prev.num || DETERMINERS.has(prev.lower)) && /^\s+$/.test(text.slice(prev.end, t.start));
    return { value: String(cardinal), ordinal: false, used: 1, boundaryNoun: noun };
  }
  const ordinal = ORDINALS.get(t.lower);
  return ordinal === undefined ? null : { value: String(ordinal), ordinal: true, used: 1, boundaryNoun: false };
}

/** The word right after token `from` (modifiers such as "more" skipped), if no punctuation sits between them. */
function unitAfter(text: string, toks: Tok[], from: number, ordinal: boolean): string | null {
  let j = from + 1;
  let prevEnd = toks[from]!.end;
  while (toks[j] && !toks[j]!.num && MODIFIERS.has(toks[j]!.lower) && SPACES.test(text.slice(prevEnd, toks[j]!.start))) {
    prevEnd = toks[j]!.end;
    j++;
  }
  const unit = toks[j];
  if (!unit || unit.num || !SPACES.test(text.slice(prevEnd, unit.start))) return null;
  if (unit.lower === 'leg' && /^byes?$/.test(toks[j + 1]?.lower ?? '')) return 'byes';
  // "SIX over long-on": a singular "over" is a unit only after an ordinal ("the 15th over").
  return unit.lower === 'over' && !ordinal ? null : unit.lower;
}

/**
 * Every number in the text must be a fact. "one" is a pronoun in cricket talk ("a slower one") so it only counts next
 * to a unit noun, and a number next to "runs", "wickets", "balls", "overs" or "innings" must match that kind of fact.
 */
function checkNumbers(text: string, nf: NumberFacts, strictCounts: boolean): ValidationResult {
  const toks = tokenize(text);
  for (let i = 0; i < toks.length; i++) {
    const ref = readNumber(text, toks, i);
    if (!ref) continue;
    const first = toks[i]!;
    const last = i + ref.used - 1;
    const label = text.slice(first.start, toks[last]!.end);
    const unit = unitAfter(text, toks, last, ref.ordinal);
    const unitIsNoun = unit !== null && (UNIT_OF.has(unit) || EVENT_NOUNS.has(unit));
    i = last;

    if (!first.num && ref.boundaryNoun && !strictCounts) continue;
    if (!first.num && ref.ordinal && !unitIsNoun) continue; // "at first", "third man"
    if (!first.num && first.lower === 'one' && ref.used === 1 && !unitIsNoun) continue; // pronoun: "a slower one"
    if (strictCounts && unit !== null && EVENT_NOUNS.has(unit)) return fail(`number_not_in_facts:${label}`);
    const key = unit !== null ? UNIT_OF.get(unit) : undefined;
    const standaloneWord = !first.num && !key && ref.used === 1 && !ref.ordinal && Number(ref.value) <= 10;
    if (!(key ? nf[key] : standaloneWord ? nf.small : nf.all).has(ref.value)) {
      return fail(key && nf.all.has(ref.value) ? `number_unit_mismatch:${label}:${key}` : `number_not_in_facts:${label}`);
    }
  }
  return OK;
}

// ---------------------------------------------------------------------------------------------- names and teams

const NAME_INDEX = new Set<string>();
for (const team of TEAMS) for (const p of team.players) for (const part of p.name.split(' ')) NAME_INDEX.add(part.toLowerCase());
/** First names that are also ordinary words ("harsh", "veer"): a full-name mention is still caught through the surname. */
const WORD_LIKE_NAMES = new Set(['harsh', 'veer']);
const TEAM_WORDS = TEAMS.map((t) => ({ code: t.code, words: t.name.toLowerCase().split(' ') }));

const nameTokens = (names: readonly string[]): Set<string> => new Set(names.flatMap((n) => n.toLowerCase().split(/\s+/)));

function checkNames(toks: Tok[], allowedNames: readonly string[]): ValidationResult {
  const allowed = nameTokens(allowedNames);
  for (const t of toks) {
    if (t.num) continue;
    const w = stripPossessive(t.lower);
    if (NAME_INDEX.has(w) && !allowed.has(w) && !WORD_LIKE_NAMES.has(w)) return fail(`name_not_in_facts:${t.raw}`);
  }
  return OK;
}

function checkTeams(toks: Tok[], allowedCodes: readonly string[]): ValidationResult {
  const allowed = new Set(allowedCodes);
  for (const t of toks) {
    if (t.num) continue;
    const w = stripPossessive(t.lower);
    for (const team of TEAM_WORDS) {
      if (allowed.has(team.code)) continue;
      if (t.raw === team.code || team.words.includes(w)) return fail(`team_not_in_facts:${t.raw}`);
    }
  }
  return OK;
}

/** Capitalised words that may appear mid-sentence without being a name. */
const CAPITAL_OK = new Set(['free', 'hit', 'powerplay', 'wide', 'no', 'ball', 'maximum', 'boundary', 'four', 'six', 'out', 'wicket', 'over', 'innings', 'yorker', 'bouncer', 'googly', 'krikbuzz']);

function isSentenceStart(text: string, idx: number): boolean {
  let i = idx - 1;
  let sawSpace = false;
  while (i >= 0 && /[\s"'\u201c\u201d\u2018\u2019(]/.test(text[i]!)) {
    if (/\s/.test(text[i]!)) sawSpace = true;
    i--;
  }
  if (i < 0) return true;
  const c = text[i]!;
  if ('.!?:;\u2026\u2014\u2013'.includes(c)) return true;
  return c === '-' && sawSpace;
}

const CAPITALISED = /^\p{Lu}\p{Ll}/u;
const SHOUTED = /^\p{Lu}{3,}$/u;

/**
 * A capitalised word that is not a known name is an invented person, place or team. Mid-sentence that is always so;
 * at the start of a sentence, or when shouted in capitals, it must also be an ordinary English word.
 */
function checkProperNouns(text: string, toks: Tok[], allowedWords: ReadonlySet<string>): ValidationResult {
  for (const t of toks) {
    if (t.num || t.raw.length < 2) continue;
    const shouted = SHOUTED.test(t.raw);
    if (!shouted && !CAPITALISED.test(t.raw)) continue;
    const w = stripPossessive(t.lower);
    if (allowedWords.has(w) || CAPITAL_OK.has(w) || NAME_INDEX.has(w)) continue;
    if ((shouted || isSentenceStart(text, t.start)) && isOrdinaryStarter(w)) continue;
    return fail(`unknown_proper_noun:${t.raw}`);
  }
  return OK;
}

function teamWords(codes: readonly string[]): string[] {
  return TEAM_WORDS.filter((t) => codes.includes(t.code)).flatMap((t) => [...t.words, t.code.toLowerCase()]);
}

// ---------------------------------------------------------------------------------------------- events

const DISMISSAL_VOCAB =
  /\b(?:out|dismiss(?:ed|al|es)?|wickets?|bowled|caught|lbw|leg before|stumped|stumping|run ?out|gone|departs?|departed|walks?|walked|trapped|castled|timber|plumb|falls?|fell|sent back|hit wicket|breakthrough|removed|removes|pavilion|snaffles?|pouch(?:es|ed)?|holds on|catch(?:es)?|bails|perish(?:es|ed)?|trudges|heads back|has to go|walking back)\b/;
const NON_WICKET_DISMISSAL =
  /\b(?:wickets?|dismiss(?:ed|al|es)?|caught|catch(?:es)?|lbw|leg before|stumped|stumping|run ?out|timber|castled|clean bowled|cleaned up|sent back|walks? back|departs?|departed|hit wicket|breakthrough|plumb|pavilion)\b/;
const BOWLED_AS_DISMISSAL = /(?:\b(?:is|are|was|were|gets|got|been|being)|'s) bowled\b|\bbowled ?[!.]|\bbowled (?:him|them|'em|neck|through|round|around|all|out|over)\b/;
const BOWLED_BY = /\bbowled by\b/;
const OUT_AS_DISMISSAL = /\b(?:(?:is|are|was|were|given|looks) out|(?:he|she|that)'s out)\b(?! (?:of|to|there|here|wide|on|in|for|side)\b)|(?:^|[.!?] )out ?[!.,]/;
const GONE_AS_DISMISSAL = /\bgone\b(?! (?:for|all|over|into|past|down|away|to|through|beyond|high|straight|flat|up|out of)\b)/;

const KIND_CONTRA: Record<DismissalKind, RegExp> = {
  bowled: /\b(?:caught|catch(?:es)?|lbw|leg before|stumped|stumping|run ?out|hit wicket)\b/,
  caught: /\b(?:lbw|leg before|stumped|stumping|run ?out|hit wicket|timber|castled|clean bowled|cleaned up|plumb|in front|caught and bowled|stumps (?:flying|rattled|cartwheeling))\b/,
  caught_bowled: /\b(?:lbw|leg before|stumped|stumping|run ?out|hit wicket|timber|castled|clean bowled|cleaned up|plumb|in front)\b/,
  lbw: /\b(?:caught|catch(?:es)?|stumped|stumping|run ?out|hit wicket|timber|castled|clean bowled|cleaned up|stumps (?:flying|rattled|cartwheeling))\b/,
  stumped: /\b(?:caught|catch(?:es)?|lbw|leg before|run ?out|hit wicket|timber|castled|clean bowled|cleaned up)\b/,
  runout: /\b(?:caught|catch(?:es)?|lbw|leg before|stumped|stumping|hit wicket|timber|castled|clean bowled|cleaned up)\b/,
  hitwicket: /\b(?:caught|catch(?:es)?|lbw|leg before|stumped|stumping|run ?out|timber|castled|clean bowled|cleaned up)\b/,
};

const NOT_A_COUNT = String.raw`(?!\s+(?:balls?|overs?|wickets?|deliveries|down))`;
const SIX_WORDS = new RegExp(String.raw`\b(?:sixes|six|maximums?)\b${NOT_A_COUNT}|\bover the (?:rope|boundary|fence)\b|\binto the stands\b|\bout of the (?:ground|park|stadium)\b|\bclears? the (?:rope|boundary|fence)\b`);
const FOUR_WORDS = new RegExp(String.raw`\bfours?\b${NOT_A_COUNT}|\bfour runs?\b|\balong the (?:ground|carpet|deck|turf)\b|\bon the carpet\b|\bto the fence\b|\brac(?:es|ed|ing) (?:away )?to the (?:rope|boundary|fence)\b`);
const BOUNDARY_WORDS = new RegExp(String.raw`\b(?:boundar(?:y|ies)|fours?|sixes|six|maximums?|fence|rope)\b${NOT_A_COUNT}`);
const DOT_WORDS = /\b(?:dot ball|dot|scoreless|no score)\b/;
const NO_RUNS_WORDS = /\b(?:no|zero|0) runs?\b(?! (?:off|from) the (?:bat|blade))/;

const OVER_END = /\b(?:end of (?:the |this )?over|over (?:is )?(?:over|complete|done|ends?)|that's the over|completes? the over|over comes to an end)\b/;
const INNINGS_END = /\b(?:end of (?:the |this )?innings|innings (?:is )?(?:over|complete|done|ends?|closes?)|innings break|completes? the innings)\b/;
const RESULT_WORDS = /\b(?:won(?!')|victory|victorious|triumphed|clinched|champions|defeated|match is over|game over)\b/;
const DEATH_PHASE = /\b(?:death overs?|death phase|slog overs?|final overs?|closing overs?)\b/;

function winnerOf(result: string | null): string | null {
  const m = result?.match(/^(.+?) won by\b/);
  return m ? (TEAMS.find((t) => t.name === m[1])?.code ?? null) : null;
}

type EventCheck = (b: BallLike, ctx: CommentaryContext, n: string, corpus: string) => ValidationResult;

const checkDismissal: EventCheck = (b, _ctx, n) => {
  if (b.wicket) {
    if (!DISMISSAL_VOCAB.test(n)) return fail('event_mismatch:wicket_not_mentioned');
    const kind = b.dismissal?.kind;
    const contra = kind ? KIND_CONTRA[kind].exec(n) : null;
    if (contra) return fail(`event_mismatch:dismissal_kind:${contra[0]}`);
    // Only a bowled or caught-and-bowled dismissal is "bowled by" the bowler.
    const bowledClaim = kind && kind !== 'bowled' && kind !== 'caught_bowled' ? (BOWLED_AS_DISMISSAL.exec(n) ?? BOWLED_BY.exec(n)) : null;
    return bowledClaim ? fail(`event_mismatch:dismissal_kind:${bowledClaim[0].trim()}`) : OK;
  }
  // "6 wickets down" or "won by 6 wickets" state a count (checked as a number); a fall of wicket is what is banned here.
  const withoutCounts = n.replace(/\b(?:\d+|one|two|three|four|five|six|seven|eight|nine|ten) wickets?\b/g, ' ');
  const m = NON_WICKET_DISMISSAL.exec(withoutCounts) ?? BOWLED_AS_DISMISSAL.exec(n) ?? OUT_AS_DISMISSAL.exec(n) ?? GONE_AS_DISMISSAL.exec(n);
  return m ? fail(`event_mismatch:dismissal_on_non_wicket:${m[0].trim()}`) : OK;
};

const checkRuns: EventCheck = (b, _ctx, n) => {
  const six = b.isFour ? SIX_WORDS.exec(n) : null;
  if (six) return fail(`event_mismatch:six_words_on_four:${six[0]}`);
  const four = b.isSix ? FOUR_WORDS.exec(n) : null;
  if (four) return fail(`event_mismatch:four_words_on_six:${four[0]}`);
  const boundary = !b.isFour && !b.isSix && !b.wicket && b.extras === 0 ? BOUNDARY_WORDS.exec(n) : null;
  if (boundary) return fail(`event_mismatch:boundary_words_without_boundary:${boundary[0]}`);
  const noRun = b.total > 0 ? (DOT_WORDS.exec(n) ?? NO_RUNS_WORDS.exec(n)) : null;
  if (noRun) return fail(`event_mismatch:no_run_words_on_scoring_ball:${noRun[0]}`);
  if (b.runs > 0 && /\b(?:no|zero|0) runs?\b/.test(n)) return fail('event_mismatch:no_run_words_on_scoring_ball:no runs');
  if (/\bsingle\b(?! ?(?:handed|handedly|minded|digit|figure))/.test(n) && b.total !== 1 && b.runs !== 1) return fail('event_mismatch:single');
  if (/\bcouple\b/.test(n) && b.total !== 2 && b.runs !== 2) return fail('event_mismatch:couple');
  return OK;
};

const checkExtras: EventCheck = (b, _ctx, n, corpus) => {
  const mentionsWide = /\bwides?\b/.test(n);
  if (b.extraType === 'wide' && !mentionsWide) return fail('event_mismatch:wide_not_mentioned');
  if (b.extraType !== 'wide' && mentionsWide && !/\bwide\b/.test(corpus)) return fail('event_mismatch:wide_on_non_wide');
  const mentionsNoBall = /\bno ball\b/.test(n);
  if (b.extraType === 'noball' && !mentionsNoBall) return fail('event_mismatch:no_ball_not_mentioned');
  if (b.extraType !== 'noball' && mentionsNoBall && !b.freeHit) return fail('event_mismatch:no_ball_on_legal_ball');
  const withoutLegBye = n.replace(/\bleg byes?\b/g, ' ');
  if (b.extraType !== 'legbye' && n !== withoutLegBye) return fail('event_mismatch:leg_bye_on_other_ball');
  if (b.extraType !== 'bye' && /\bbyes?\b/.test(withoutLegBye)) return fail('event_mismatch:bye_on_other_ball');
  if (/\bfree hit\b/.test(n) && !b.freeHit && b.extraType !== 'noball') return fail('event_mismatch:free_hit_not_in_facts');
  return OK;
};

const checkSituation: EventCheck = (b, ctx, n) => {
  if (OVER_END.test(n) && !(b.legal && b.ball === 6)) return fail('event_mismatch:over_not_over');
  if (INNINGS_END.test(n) && !b.inningsEnd) return fail('event_mismatch:innings_not_over');
  if (RESULT_WORDS.test(n) && !b.matchEnd) return fail('event_mismatch:result_not_final');
  if (/\bpower ?play\b/.test(n) && b.over >= 6) return fail('event_mismatch:powerplay');
  if (DEATH_PHASE.test(n) && phaseOf(b.over, ctx.oversPerInnings ?? 20) !== 'death') return fail('event_mismatch:death_overs');
  if (b.innings === 1 && !b.inningsEnd && /\bchas(?:e|es|ed|ing)\b|\brequired\b/.test(n)) return fail('event_mismatch:chase_in_first_innings');
  return OK;
};

const checkResult: EventCheck = (b, _ctx, n) => {
  if (!b.matchEnd || !b.result) return OK;
  const winner = winnerOf(b.result);
  if (winner && (winner === b.battingTeam || winner === b.bowlingTeam)) {
    const loser = winner === b.battingTeam ? b.bowlingTeam : b.battingTeam;
    const words = TEAM_WORDS.find((t) => t.code === loser)?.words ?? [];
    const wonRe = new RegExp(String.raw`\b(?:${[...words, loser.toLowerCase()].join('|')})\b(?:\W+\w+){0,3}?\W+(?:won|wins|victory|victorious|triumph(?:s|ed)?|clinch(?:es|ed)?|beat|beats|defeated)\b`);
    if (wonRe.test(n)) return fail('event_mismatch:wrong_winner');
  }
  if (/\btied\b/.test(b.result) && /\b(?:won(?!')|wins|victory|victorious|triumph\w*|clinch\w*)\b/.test(n)) return fail('event_mismatch:result_is_a_tie');
  return OK;
};

const EVENT_CHECKS: EventCheck[] = [checkDismissal, checkRuns, checkExtras, checkSituation, checkResult];

function checkEvents(b: BallLike, ctx: CommentaryContext, n: string, corpus: string): ValidationResult {
  for (const check of EVENT_CHECKS) {
    const verdict = check(b, ctx, n, corpus);
    if (!verdict.ok) return verdict;
  }
  return OK;
}

// ---------------------------------------------------------------------------------------------- shots, directions, deliveries

/** Where the ball went. Only allowed when the delivery's own `shot`/`direction`/`delivery` text says so. */
const PLACEMENTS: Claim[] = [
  ['third man', /\bthird man\b/],
  ['fine leg', /\bfine leg\b/],
  ['square leg', /\bsquare leg\b/],
  ['long leg', /\blong leg\b/],
  ['short leg', /\bshort leg\b/],
  ['midwicket', /\bmid ?wicket\b/],
  ['mid on', /\bmid ?on\b/],
  ['mid off', /\bmid ?off\b/],
  ['long on', /\blong ?on\b/],
  ['long off', /\blong ?off\b/],
  ['cow corner', /\bcow corner\b/],
  ['cover', /\b(?:extra )?covers?\b/],
  ['point', /\b(?:deep|backward|silly) point\b|\b(?:past|to|through|at|by|towards) point\b/],
  ['gully', /\bgully\b/],
  ['slip', /\b(?:at|to|past|through|in the|by the) (?:the )?slips?\b/],
  ['off side', /\boff ?side\b/],
  ['leg side', /\bleg ?side\b/],
  ['on side', /\bon ?side\b/],
  ['down the ground', /\bdown the ground\b/],
  ['over the bowler', /\bover the bowler\b/],
];

/** Named strokes. "pushes" or "defends" are generic, but a "pull" or a "sweep" is a specific claim about the shot. */
const SHOTS: Claim[] = [
  ['exotic', /\breverse (?:sweep|swing|scoop|ramp)\b|\bswitch hit\b|\bhelicopter\b/],
  ['drive', /\bdriv(?:e|es|ing|en)\b/],
  ['cut', /\bcuts?\b|\bcutting\b/],
  ['pull', /\bpull(?:s|ed|ing)?\b/],
  ['hook', /\bhook(?:s|ed|ing)?\b/],
  ['sweep', /\bsweep(?:s|ing)?\b|\bswept\b/],
  ['flick', /\bflick(?:s|ed|ing)?\b/],
  ['glance', /\bglanc(?:e|es|ed|ing)\b/],
  ['loft', /\bloft(?:s|ed|ing)?\b/],
  ['scoop', /\bscoop(?:s|ed|ing)?\b/],
  ['heave', /\bheav(?:e|es|ed|ing)\b/],
  ['slog', /\bslog(?:s|ged|ging)?\b/],
  ['punch', /\bpunch(?:es|ed|ing)?\b/],
  ['ramp', /\bramp(?:s|ed|ing)?\b/],
  ['edge', /\bedg(?:e|es|ed|ing)\b/],
  ['nick', /\b(?:nick|nicks|nicked|snick|snicks|snicked)\b/],
  ['paddle', /\bpaddl(?:e|es|ed|ing)\b/],
  ['dab', /\bdabs?\b|\bdabbed\b/],
];

/** What the bowler bowled. */
const DELIVERIES: Claim[] = [
  ['yorker', /\byorkers?\b/],
  ['bouncer', /\bbouncers?\b|\bbumpers?\b|\bshort ball\b/],
  ['full toss', /\bfull toss(?:es)?\b|\bbeamer\b/],
  ['googly', /\bgooglys?\b|\bgoogli(?:es)\b|\bwrong ?un\b/],
  ['arm ball', /\barm ball\b/],
  ['slower ball', /\bslower (?:ball|one|delivery)\b|\bslow ball\b/],
  ['good length', /\bgood length\b/],
  ['full length', /\bfull length\b/],
  ['short of a length', /\bshort of a length\b/],
  ['back of a length', /\bback of a length\b/],
  ['swing or seam', /\b(?:swing(?:s|ing)?|seam(?:s|ing)?|seamer|inswinger|outswinger|cutter|jagged|nipped)\b/],
  ['bounce', /\bbounc(?:e|es|ed|ing)\b/],
  ['turn', /\b(?:turn(?:s|ed|ing)? (?:sharply|square|away|in|back)|sharp turn|big turn)\b/],
  ['flight', /\bflight(?:ed|s)?\b/],
];

function checkPhrasing(n: string, corpus: string): ValidationResult {
  for (const [key, re] of PLACEMENTS) if (re.test(n) && !re.test(corpus)) return fail(`direction_not_in_facts:${key}`);
  for (const [key, re] of SHOTS) if (re.test(n) && !re.test(corpus)) return fail(`shot_not_in_facts:${key}`);
  for (const [key, re] of DELIVERIES) if (re.test(n) && !re.test(corpus)) return fail(`delivery_not_in_facts:${key}`);
  return OK;
}

// ---------------------------------------------------------------------------------------------- public API

/** Everything a line about this ball may name: who bats, bowls, fields and is out. */
export function factNames(b: BallLike): string[] {
  return [b.batter, b.nonStriker, b.bowler, b.dismissal?.playerOut, b.dismissal?.fielder].filter((x): x is string => !!x);
}

/**
 * Accepts a one-line commentary text for `ball` only if it is clean text and every number, name, claim and event in it
 * follows from the ball's facts (and the batter tallies in `ctx`).
 */
export function validateCommentaryLine(ball: BallLike, ctx: CommentaryContext, text: string): ValidationResult {
  const line = typeof text === 'string' ? text.trim() : '';
  if (/[\p{Cf}\u3164\uff00-\uffef\p{Script=Cyrillic}\p{Script=Greek}]/u.test(line)) return fail('control_chars');
  const format = checkFormat(line, MAX_LINE_CHARS);
  if (!format.ok) return format;

  const n = normalise(line);
  const claims = checkClaims(n, ballAllowances(ball, ctx));
  if (!claims.ok) return claims;
  const corpus = normalise([ball.shot, ball.direction, ball.delivery].filter(Boolean).join(' '));
  const events = checkEvents(ball, ctx, n, corpus);
  if (!events.ok) return events;
  const numbers = checkNumbers(line, numberFacts(ball, ctx), true);
  if (!numbers.ok) return numbers;

  const toks = tokenize(line);
  const names = factNames(ball);
  const teams = [ball.battingTeam, ball.bowlingTeam];
  const nameCheck = checkNames(toks, names);
  if (!nameCheck.ok) return nameCheck;
  const teamCheck = checkTeams(toks, teams);
  if (!teamCheck.ok) return teamCheck;
  const proper = checkProperNouns(line, toks, new Set([...nameTokens(names), ...teamWords(teams)]));
  if (!proper.ok) return proper;
  const misplaced = findRoleMismatch(ball, line);
  if (misplaced) return fail(`role_mismatch:${misplaced}`);

  return checkPhrasing(n, corpus);
}

/** What an innings summary may mention. Built by summaryTemplates.ts from the deterministic facts. */
export interface SummaryFacts {
  /** Digit strings that may appear (number words are mapped to digits before the check). */
  numbers: ReadonlySet<string>;
  /** Full player names that may be mentioned. */
  names: readonly string[];
  /** Team codes of the two sides. */
  teams: readonly string[];
  /** Claim keys the facts support ('fifty', 'century', 'milestone'). Superlatives and stat words are ranked from the data (numbers are checked separately) and always allowed. */
  allowClaims?: readonly string[];
  /** Lower-case words from the template highlights: each rewritten highlight must share a number, name or team with them. */
  anchors?: readonly string[];
}

/** Validates an LLM rewrite of an innings summary: exactly 3 short, distinct, grounded highlights plus a headline. */
export function validateSummary(facts: SummaryFacts, out: { headline: unknown; highlights: unknown }): ValidationResult {
  if (typeof out.headline !== 'string') return fail('headline_invalid');
  const headline = out.headline.trim();
  if (!Array.isArray(out.highlights) || out.highlights.length !== 3 || out.highlights.some((h) => typeof h !== 'string')) return fail('highlight_count');
  const highlights = (out.highlights as string[]).map((h) => h.trim());

  const nf: NumberFacts = { all: facts.numbers, small: facts.numbers, runs: facts.numbers, wickets: facts.numbers, balls: facts.numbers, overs: facts.numbers, innings: facts.numbers };
  const allow = new Set<string>(['superlative', 'stats', 'last_ball', ...(facts.allowClaims ?? [])]);
  const properWords = new Set([...nameTokens(facts.names), ...teamWords(facts.teams)]);
  const seen = new Set<string>();

  const texts: Array<{ label: string; text: string; max: number }> = [
    { label: 'headline', text: headline, max: MAX_HEADLINE_CHARS },
    ...highlights.map((text, i) => ({ label: `highlight_${i}`, text, max: MAX_HIGHLIGHT_CHARS })),
  ];
  for (const { label, text, max } of texts) {
    const format = checkFormat(text, max);
    if (!format.ok) return fail(`${label}_${format.reason}`);
    const claims = checkClaims(normalise(text), allow);
    if (!claims.ok) return fail(`${label}_${claims.reason}`);
    const numbers = checkNumbers(text, nf, false);
    if (!numbers.ok) return fail(`${label}_${numbers.reason}`);
    const toks = tokenize(text);
    const nameCheck = checkNames(toks, facts.names);
    if (!nameCheck.ok) return fail(`${label}_${nameCheck.reason}`);
    const teamCheck = checkTeams(toks, facts.teams);
    if (!teamCheck.ok) return fail(`${label}_${teamCheck.reason}`);
    const proper = checkProperNouns(text, toks, properWords);
    if (!proper.ok) return fail(`${label}_${proper.reason}`);
    if (label !== 'headline') {
      const key = normalise(text);
      if (seen.has(key)) return fail('duplicate_highlight');
      seen.add(key);
      if (facts.anchors && !toks.some((t) => facts.anchors!.includes(t.lower))) return fail(`highlight_ungrounded:${label.slice(10)}`);
    }
  }
  return OK;
}
