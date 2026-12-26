import type { Ball } from '../../shared/types';
import { BALLS_PER_OVER } from '../../shared/cricket';
import { pluralize } from './format';

export type FeedRow =
  | { kind: 'ball'; key: string; ball: Ball }
  | { kind: 'over'; key: string; over: number; runs: number; wickets: number; team: string; score: string; bowler: string }
  | { kind: 'innings'; key: string; innings: number; team: string; score: string; overs: string }
  | { kind: 'result'; key: string; text: string };

/**
 * Turns the deliveries of one game into the rows of the live feed, newest first, with a summary row after every
 * completed over, every innings and the match result.
 */
export function buildFeedRows(balls: readonly Ball[]): FeedRow[] {
  const rows: FeedRow[] = [];
  let overId = '';
  let overRuns = 0;
  let overWickets = 0;
  for (const b of balls) {
    const id = `${b.innings}:${b.over}`;
    if (id !== overId) {
      overId = id;
      overRuns = 0;
      overWickets = 0;
    }
    overRuns += b.total;
    if (b.wicket) overWickets += 1;
    rows.push({ kind: 'ball', key: `b${b.seq}`, ball: b });
    const score = `${b.score.runs}/${b.score.wickets}`;
    if (b.legal && b.ball === BALLS_PER_OVER) {
      rows.push({ kind: 'over', key: `o${id}`, over: b.over + 1, runs: overRuns, wickets: overWickets, team: b.battingTeam, score, bowler: b.bowler });
    }
    if (b.inningsEnd) {
      rows.push({ kind: 'innings', key: `i${b.innings}`, innings: b.innings, team: b.battingTeam, score, overs: b.score.overs });
    }
    if (b.matchEnd && b.result) rows.push({ kind: 'result', key: `r${b.game}`, text: b.result });
  }
  return rows.reverse();
}

export function overRowText(row: Extract<FeedRow, { kind: 'over' }>): string {
  return `End of over ${row.over} - ${pluralize(row.runs, 'run')} - ${row.team} ${row.score}`;
}

export function inningsRowText(row: Extract<FeedRow, { kind: 'innings' }>): string {
  return `End of innings ${row.innings} - ${row.team} ${row.score} (${row.overs} overs)`;
}

export type FeedFilter = 'all' | 'wickets' | 'boundaries' | 'over';

export const FEED_FILTERS: readonly { id: FeedFilter; label: string }[] = [
  { id: 'all', label: 'All' },
  { id: 'wickets', label: 'Wickets' },
  { id: 'boundaries', label: 'Boundaries' },
  { id: 'over', label: 'This over' },
];

export type FeedCounts = Record<FeedFilter, number>;

/** "This over" is the over of the newest delivery, wides and no-balls included. */
function matcher(balls: readonly Ball[], filter: FeedFilter): (b: Ball) => boolean {
  const last = balls[balls.length - 1];
  switch (filter) {
    case 'wickets':
      return (b) => b.wicket;
    case 'boundaries':
      return (b) => b.isFour || b.isSix;
    case 'over':
      return (b) => !!last && b.innings === last.innings && b.over === last.over && b.game === last.game;
    default:
      return () => true;
  }
}

/** Deliveries per filter in a single pass. */
export function countFeed(balls: readonly Ball[]): FeedCounts {
  const counts: FeedCounts = { all: balls.length, wickets: 0, boundaries: 0, over: 0 };
  const inOver = matcher(balls, 'over');
  for (const b of balls) {
    if (b.wicket) counts.wickets += 1;
    if (b.isFour || b.isSix) counts.boundaries += 1;
    if (inOver(b)) counts.over += 1;
  }
  return counts;
}

/** Feed rows for a filter, newest first. Summary rows only exist under All. */
export function buildFilteredRows(balls: readonly Ball[], filter: FeedFilter): FeedRow[] {
  if (filter === 'all') return buildFeedRows(balls);
  const keep = matcher(balls, filter);
  const rows: FeedRow[] = [];
  for (let i = balls.length - 1; i >= 0; i--) {
    const b = balls[i]!;
    if (keep(b)) rows.push({ kind: 'ball', key: `b${b.seq}`, ball: b });
  }
  return rows;
}

const EMPTY_TEXT: Record<Exclude<FeedFilter, 'all'>, string> = {
  wickets: 'No wickets yet',
  boundaries: 'No fours or sixes yet',
  over: 'No balls in this over yet',
};

export function emptyFilterText(filter: Exclude<FeedFilter, 'all'>): string {
  return EMPTY_TEXT[filter];
}
