import type { AskResponse } from '../../../shared/types';

export const SUGGESTIONS = [
  'Who is the top scorer?',
  'What is the run rate?',
  'How many sixes so far?',
  'Who has taken the most wickets?',
  'Who is batting?',
  'Who will win?',
];

export const MAX_QUESTION_LENGTH = 300;

export interface AskEntry {
  id: number;
  question: string;
  state: 'pending' | 'done' | 'error';
  response?: AskResponse;
  error?: string;
}

const MAX_ITEMS = 8;

/** "top_scorer" and "topScorer" both become "Top scorer". */
export function humanizeKey(key: string): string {
  const spaced = key
    .replace(/[_-]+/g, ' ')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .trim()
    .toLowerCase();
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

export function formatFact(value: unknown, depth = 0): string {
  if (value === null || value === undefined) return 'none';
  if (typeof value === 'string') return value;
  if (typeof value === 'number') return Number.isInteger(value) ? String(value) : String(Math.round(value * 100) / 100);
  if (typeof value === 'boolean') return value ? 'yes' : 'no';
  if (Array.isArray(value)) {
    if (value.length === 0) return 'none';
    const shown = value.slice(0, MAX_ITEMS).map((v) => formatFact(v, depth + 1));
    const more = value.length > MAX_ITEMS ? ` (+${value.length - MAX_ITEMS} more)` : '';
    return shown.join(depth === 0 ? '; ' : ', ') + more;
  }
  if (typeof value === 'object') {
    const entries = Object.entries(value);
    if (entries.length === 0) return 'none';
    if (depth >= 2) return JSON.stringify(value).slice(0, 120);
    return entries
      .slice(0, MAX_ITEMS)
      .map(([k, v]) => `${humanizeKey(k)}: ${formatFact(v, depth + 1)}`)
      .join(', ');
  }
  return String(value);
}

export function factRows(facts: Record<string, unknown> | undefined): Array<{ label: string; value: string }> {
  return Object.entries(facts ?? {}).map(([key, value]) => ({ label: humanizeKey(key), value: formatFact(value) }));
}
