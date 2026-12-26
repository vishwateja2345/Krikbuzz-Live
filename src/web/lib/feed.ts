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
