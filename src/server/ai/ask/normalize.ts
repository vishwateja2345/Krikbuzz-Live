import { DEVANAGARI, NUMBER_WORDS, ORDINAL_WORDS } from './lexicon';

export const MAX_QUESTION_LENGTH = 300;

const DEVA_MAP = new Map(Object.entries(DEVANAGARI).map(([k, v]) => [k.normalize('NFKC'), v]));

/** "sooo" -> "so", but a standalone RRR (required run rate) stays. */
function collapseRun(run: string, letter: string, at: number, all: string): string {
  if (run === 'rrr' && !/[a-z0-9]/.test(at === 0 ? ' ' : all[at - 1]!) && !/[a-z0-9]/.test(all[at + 3] ?? ' ')) return run;
  return letter;
}

/** Strips control characters and collapses whitespace. Returns '' for anything that is not a string. */
export function cleanQuestion(input: unknown): string {
  if (typeof input !== 'string') return '';
  if (input.length > MAX_QUESTION_LENGTH * 4) return input.slice(0, MAX_QUESTION_LENGTH * 4);
  return input.replace(/[\u0000-\u001f\u007f\u200b-\u200f\u2028\u2029\u2060\ufeff]/g, ' ').replace(/\s+/g, ' ').trim();
}

/**
 * Lower-case ASCII words separated by single spaces. Decimals survive ("8.5"), possessives are dropped
 * ("Malhotra's" -> "malhotra") and Devanagari words from a small table become their Latin spelling.
 */
export function normalizeText(raw: string): string {
  let t = raw.normalize('NFKC');
  if (/[\u0900-\u097f]/.test(t)) {
    t = t.replace(/[\u0900-\u097f]+/g, (w) => ` ${DEVA_MAP.get(w) ?? ''} `);
  }
  t = t
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[\u2018\u2019\u02bc`]/g, "'")
    .replace(/'s\b/g, '')
    .replace(/'/g, '')
    .replace(/(\d)\.(?=\d)/g, '$1\u0001')
    .replace(/[^a-z0-9\u0001]+/g, ' ')
    .replace(/\u0001/g, '.')
    .replace(/([a-z])\1{2,}/g, collapseRun);
  return t.replace(/\s+/g, ' ').trim();
}

export function tokenize(text: string): string[] {
  return text === '' ? [] : text.split(' ');
}

export const isAlpha = (t: string): boolean => /^[a-z]+$/.test(t);

/** Optimal-string-alignment distance with an early exit: returns max + 1 as soon as it is clear the limit is exceeded. */
export function editDistance(a: string, b: string, max: number): number {
  if (a === b) return 0;
  if (Math.abs(a.length - b.length) > max) return max + 1;
  const la = a.length;
  const lb = b.length;
  let prev2: number[] = [];
  let prev: number[] = Array.from({ length: lb + 1 }, (_, j) => j);
  for (let i = 1; i <= la; i++) {
    const cur: number[] = [i];
    let rowMin = i;
    for (let j = 1; j <= lb; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let v = Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) v = Math.min(v, prev2[j - 2]! + 1);
      cur[j] = v;
      if (v < rowMin) rowMin = v;
    }
    if (rowMin > max) return max + 1;
    prev2 = prev;
    prev = cur;
  }
  return prev[lb]!;
}

/** How many typos a word of this length may contain and still be recognised. */
export function typoBudget(len: number): number {
  if (len >= 9) return 2;
  if (len >= 5) return 1;
  return 0;
}

/** "12", "5th", "twelve", "twelfth" -> number. Words that mean two things ("do", "second") are the caller's call. */
export function numberOf(tok: string | undefined): number | null {
  if (!tok) return null;
  if (/^\d{1,3}$/.test(tok)) return Number(tok);
  const m = /^(\d{1,3})(?:st|nd|rd|th)$/.exec(tok);
  if (m) return Number(m[1]);
  if (Object.hasOwn(ORDINAL_WORDS, tok)) return ORDINAL_WORDS[tok]!;
  if (Object.hasOwn(NUMBER_WORDS, tok)) return NUMBER_WORDS[tok]!;
  return null;
}
