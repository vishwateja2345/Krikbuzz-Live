import type { MatchSummary } from '../../../shared/types';

export function ordinal(n: number): string {
  return n === 1 ? '1st' : n === 2 ? '2nd' : n === 3 ? '3rd' : `${n}th`;
}

/** Full team name for a code, falling back to the code itself; null when there is no code. */
export function teamName(match: MatchSummary | null, code: string | null): string | null {
  if (!code) return null;
  const teams = match ? [match.teams.home, match.teams.away] : [];
  return teams.find((t) => t.code === code)?.name ?? code;
}
