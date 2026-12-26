const NUMBER = /\d+(?:\.\d+)?/g;

/** Every numeric value in a facts object: numbers themselves and digits inside strings ("16.2", "won by 5 wickets"). */
export function numbersInFacts(facts: unknown): Set<number> {
  const out = new Set<number>();
  const walk = (v: unknown, depth: number): void => {
    if (depth > 8) return;
    if (typeof v === 'number') {
      if (Number.isFinite(v)) out.add(v);
    } else if (typeof v === 'string') {
      for (const m of v.matchAll(NUMBER)) out.add(Number(m[0]));
    } else if (Array.isArray(v)) {
      for (const x of v) walk(x, depth + 1);
    } else if (v && typeof v === 'object') {
      for (const x of Object.values(v)) walk(x, depth + 1);
    }
  };
  walk(facts, 0);
  return out;
}

export function numberTokens(text: string): number[] {
  return [...text.matchAll(NUMBER)].map((m) => Number(m[0]));
}

/** The safety net: an answer is only returned when each number in it is one of the facts' numbers. */
export function answerIsGrounded(answer: string, facts: unknown): boolean {
  const allowed = numbersInFacts(facts);
  return numberTokens(answer).every((n) => allowed.has(n));
}

const NUMBER_WORDS =
  /\b(?:zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand|dozen|half|double|triple|twice|thrice|couple|first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth)\b/gi;

/** Words that make a claim the template did not make: records, predictions, who is winning, superlatives. */
const CLAIM_WORDS =
  /\b(?:centur(?:y|ies)|hundred(?:th|s)?|ton(?:s)?|dozens?|lakhs?|course|heading|closing|crowd|fans|record|records|ever|history|historic|career|lifetime|season|tournament|series|ranking|ranked|all-time|will|shall|gonna|expected|likely|probably|predict|predicted|forecast|chance|chances|odds|favourite|favorite|win|wins|winning|won|lose|loses|losing|lost|victory|victorious|defeat|defeated|beat|ahead|behind|leading|trailing|dominating|dominant|dominate|best|worst|greatest|fastest|slowest|longest|shortest|highest|lowest|most|least|never|always|already|still|only)\b/gi;

const NEGATIONS = /\b(?:no|not|none|nobody|nothing|never|without|yet|zero|nor|neither|isn't|hasn't|haven't|didn't|can't|doesn't|won't|aren't|wasn't|weren't|didnt)\b/gi;

const GENERIC_CAPS = new Set(
  `i a an the it its they their he his she her we so and but now currently right with at after in on for of to that this there here looks overall meanwhile still yes well as just over out not no is are has have was were also then while when if so`.split(
    ' ',
  ),
);

const words = (s: string, re: RegExp): Set<string> => new Set((s.replace(/[\u2018\u2019]/g, "'").match(re) ?? []).map((w) => w.toLowerCase()));

function namesIn(facts: unknown): string[] {
  const out = new Set<string>();
  const walk = (v: unknown, depth: number): void => {
    if (depth > 8) return;
    if (typeof v === 'string') {
      if (/^[A-Z][a-zA-Z'.-]+(?: [A-Z][a-zA-Z'.-]+)+$/.test(v)) out.add(v);
    } else if (Array.isArray(v)) {
      for (const x of v) walk(x, depth + 1);
    } else if (v && typeof v === 'object') {
      for (const x of Object.values(v)) walk(x, depth + 1);
    }
  };
  walk(facts, 0);
  return [...out];
}

export type PolishVerdict = { ok: true } | { ok: false; reason: string };

/**
 * An LLM may rephrase a template answer, never add to it. The rephrasing is accepted only when it keeps exactly the
 * numbers of the template (all of which come from the facts), introduces no name that the template did not use,
 * keeps the names it did use, adds no claim words or number words and keeps the same negations.
 */
export function verifyPolish(polished: string, template: string, facts: unknown): PolishVerdict {
  const text = polished.trim();
  if (text.length < 10 || text.length > Math.max(260, template.length * 1.6)) return { ok: false, reason: 'length' };
  if (/[\r\n]/.test(text) || /[<>{}[\]`*#@\\|]|https?:|www\./i.test(text)) return { ok: false, reason: 'markup' };
  if (!/^[\x20-\x7e\u2018\u2019\u201c\u201d\u2013\u2014]+$/.test(text)) return { ok: false, reason: 'characters' };

  const allowed = numbersInFacts(facts);
  const expected = numberTokens(template);
  const actual = numberTokens(text);
  for (const n of actual) if (!allowed.has(n)) return { ok: false, reason: `number ${n}` };
  // Same numbers in the same order: a model that swaps "62 off 44" for "44 off 62" is caught here.
  if (actual.length !== expected.length || actual.some((n, i) => n !== expected[i])) return { ok: false, reason: 'numbers changed' };

  const templateWords = words(template, /[A-Za-z'-]+/g);
  for (const w of words(text, NUMBER_WORDS)) if (!templateWords.has(w)) return { ok: false, reason: `number word ${w}` };
  for (const w of words(text, CLAIM_WORDS)) if (!templateWords.has(w)) return { ok: false, reason: `claim word ${w}` };

  const neg = (s: string): string => [...words(s, NEGATIONS)].sort().join(',');
  if (neg(text) !== neg(template)) return { ok: false, reason: 'negation changed' };

  const capKey = (w: string): string => w.toLowerCase().replace(/'s$/, '');
  const templateCaps = new Set((template.match(/\b[A-Z][A-Za-z'-]*/g) ?? []).map(capKey));
  for (const w of text.replace(/[\u2018\u2019]/g, "'").match(/\b[A-Z][A-Za-z'-]*/g) ?? []) {
    const lw = capKey(w);
    if (!templateCaps.has(lw) && !GENERIC_CAPS.has(lw)) return { ok: false, reason: `name ${w}` };
  }

  const lower = text.toLowerCase();
  for (const full of namesIn(facts)) {
    if (!template.includes(full)) continue;
    if (!full.split(' ').some((part) => lower.includes(part.toLowerCase()))) return { ok: false, reason: `dropped name ${full}` };
  }
  return { ok: true };
}
