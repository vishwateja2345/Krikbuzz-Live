import type { MatchSummary, TeamInfo } from '../../shared/types';
import type { BatterLine, BowlerLine, FowLine, GameState, InningsCard } from '../../shared/scoreboard';

export const APP_TITLE = 'Krikbuzz Live';

/** "7:42 PM" in the viewer's locale (ICU puts a narrow no-break space before PM; normalise it). */
export function formatClock(ts: number, locale?: string | string[]): string {
  return new Intl.DateTimeFormat(locale, { hour: 'numeric', minute: '2-digit' }).format(ts).replace(/\u202f/g, ' ');
}

export function formatRate(rate: number): string {
  return rate.toFixed(2);
}

export function scoreText(runs: number, wickets: number): string {
  return `${runs}/${wickets}`;
}

export function pluralize(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

export function formatCount(n: number, locale?: string | string[]): string {
  return new Intl.NumberFormat(locale).format(n);
}

export function inningsLabel(innings: number): string {
  if (innings === 1) return '1st innings';
  if (innings === 2) return '2nd innings';
  if (innings === 3) return '3rd innings';
  return `${innings}th innings`;
}

/** "Target 176 - need 34 from 22 balls - RRR 9.27" */
export function targetLine(chase: GameState['chase']): string | null {
  if (!chase) return null;
  const parts = [`Target ${chase.target}`];
  if (chase.runsNeeded > 0) {
    parts.push(`need ${chase.runsNeeded} from ${pluralize(chase.ballsLeft, 'ball')}`);
    if (chase.requiredRate != null) parts.push(`RRR ${formatRate(chase.requiredRate)}`);
  } else {
    parts.push('target reached');
  }
  return parts.join(' - ');
}

/** Bowling figures as O-M-R-W, e.g. "3.2-0-24-1". */
export function bowlerFigures(b: Pick<BowlerLine, 'overs' | 'maidens' | 'runs' | 'wickets'>): string {
  return `${b.overs}-${b.maidens}-${b.runs}-${b.wickets}`;
}

/** "54 (31)" */
export function runsBalls(b: Pick<BatterLine, 'runs' | 'balls'>): string {
  return `${b.runs} (${b.balls})`;
}

export function howOutText(b: Pick<BatterLine, 'out' | 'howOut'>): string {
  return b.out ? (b.howOut ?? 'out') : 'not out';
}

/** "Extras 12 (b 2, lb 3, w 5, nb 2)" - only the kinds that occurred are listed. */
export function extrasText(e: InningsCard['extras']): string {
  const parts: string[] = [];
  if (e.byes) parts.push(`b ${e.byes}`);
  if (e.legByes) parts.push(`lb ${e.legByes}`);
  if (e.wides) parts.push(`w ${e.wides}`);
  if (e.noBalls) parts.push(`nb ${e.noBalls}`);
  return `Extras ${e.total}${parts.length ? ` (${parts.join(', ')})` : ''}`;
}

/** "3-88 (Dhruv Menon, 10.4 ov)" */
export function fowText(f: FowLine): string {
  return `${f.wicket}-${f.runs} (${f.player}, ${f.over} ov)`;
}

export function teamLabel(match: MatchSummary | null, code: string): TeamInfo {
  const t = match ? [match.teams.home, match.teams.away].find((x) => x.code === code) : undefined;
  return t ?? { code, name: code, color: '' };
}

export function documentTitle(game: GameState): string {
  if (game.status === 'completed' && game.result) return `${game.result} - ${APP_TITLE}`;
  const c = game.current;
  if (!c) return APP_TITLE;
  return `${c.battingTeam} ${scoreText(c.runs, c.wickets)} (${c.overs}) - ${APP_TITLE}`;
}
