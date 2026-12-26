// @vitest-environment jsdom
import { createElement as h } from 'react';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { buildGameState } from '../../../shared/scoreboard';
import type { Ball } from '../../../shared/types';
import { MatchSituation, Scoreboard, ScoreboardSkeleton, ScoreSummary } from '../Scoreboard';
import { makeBall, makeMatch, simGame } from '../../lib/__tests__/fixtures';

afterEach(cleanup);

const AM = 'Aarav Malhotra';
const RD = 'Rohan Deshmukh';
const snap = (runs: number, wickets: number, legalBalls: number) => ({ runs, wickets, legalBalls, overs: `${Math.floor(legalBalls / 6)}.${legalBalls % 6}`, runRate: 9 });

/** Six, four, single, dot: AM 11 (3), RD* 0 (1) in the first over. */
function firstOver(): Ball[] {
  return [
    makeBall({ seq: 1, ball: 1, batter: AM, nonStriker: RD, runs: 6, total: 6, isSix: true, score: snap(6, 0, 1), crease: { striker: AM, nonStriker: RD } }),
    makeBall({ seq: 2, ball: 2, batter: AM, nonStriker: RD, runs: 4, total: 4, isFour: true, score: snap(10, 0, 2), crease: { striker: AM, nonStriker: RD } }),
    makeBall({ seq: 3, ball: 3, batter: AM, nonStriker: RD, runs: 1, total: 1, score: snap(11, 0, 3), crease: { striker: RD, nonStriker: AM } }),
    makeBall({ seq: 4, ball: 4, batter: RD, nonStriker: AM, score: snap(11, 0, 4), crease: { striker: RD, nonStriker: AM } }),
  ];
}

function renderSummary(balls: Ball[], matchOver = {}) {
  const game = buildGameState(balls);
  const match = makeMatch(matchOver);
  render(h(ScoreSummary, { match, game, lastBall: balls[balls.length - 1] }));
  return game;
}

describe('ScoreSummary', () => {
  it('shows both teams, the batting score big with overs and run rate, and the innings label', () => {
    const balls = simGame(1).slice(0, 40);
    const game = renderSummary(balls);
    const cur = game.current!;
    expect(screen.getByRole('region', { name: 'Scoreboard' })).toBeTruthy();
    expect(screen.getByText(`${cur.runs}/${cur.wickets}`)).toBeTruthy();
    expect(screen.getByText(`(${cur.overs})`)).toBeTruthy();
    expect(screen.getByText(`RR ${cur.runRate.toFixed(2)}`)).toBeTruthy();
    expect(screen.getByText('1st innings')).toBeTruthy();
    expect(screen.getByText('Mumbai Monsoons')).toBeTruthy();
    expect(screen.getByText('Chennai Chargers')).toBeTruthy();
    expect(screen.getByText('Yet to bat')).toBeTruthy();
    expect(screen.getByText(/batting first/)).toBeTruthy();
  });

  it('marks the batting side for screen readers and carries the team colour as data', () => {
    const balls = simGame(1).slice(0, 40);
    const { container } = render(h(ScoreSummary, { match: makeMatch(), game: buildGameState(balls), lastBall: balls[39] }));
    const batting = container.querySelector('.score__team--batting')!;
    expect(batting.textContent).toContain('(batting)');
    expect((batting as HTMLElement).style.getPropertyValue('--team-color')).toMatch(/^#/);
  });

  it('shows the chase maths in the second innings', () => {
    const all = simGame(1);
    const firstSecond = all.findIndex((b) => b.innings === 2);
    const balls = all.slice(0, firstSecond + 20);
    const game = renderSummary(balls);
    expect(game.chase).not.toBeNull();
    const line = screen.getByText(/^Target \d+ - need \d+ from \d+ balls? - RRR \d+\.\d{2}$/);
    expect(line.textContent).toContain(`Target ${game.chase!.target}`);
    expect(line.textContent).toContain(`need ${game.chase!.runsNeeded} from ${game.chase!.ballsLeft} ball`);
    expect(screen.getByText('2nd innings')).toBeTruthy();
    expect(screen.queryAllByText('Yet to bat')).toHaveLength(0);
  });

  it('shows the FREE HIT badge only after a no-ball', () => {
    const base = firstOver();
    renderSummary(base);
    expect(screen.queryByText('FREE HIT')).toBeNull();
    cleanup();
    renderSummary([...base, makeBall({ seq: 5, ball: 4, extraType: 'noball', legal: false, extras: 1, total: 1, batter: RD, nonStriker: AM, score: snap(12, 0, 4), crease: { striker: RD, nonStriker: AM } })]);
    expect(screen.getByText('FREE HIT')).toBeTruthy();
  });

  it('shows the result banner and the next-game state when the game is complete', () => {
    const balls = simGame(1);
    const result = balls[balls.length - 1]!.result!;
    renderSummary(balls);
    expect(screen.getByText(result)).toBeTruthy();
    expect(screen.getByText('Match complete')).toBeTruthy();
    expect(screen.getByRole('status').textContent).toContain('Next game starting');
    cleanup();
    renderSummary(balls, { mode: 'manual' });
    expect(screen.queryByText('Next game starting')).toBeNull();
  });

  it('copes with a match that has no balls yet', () => {
    render(h(ScoreSummary, { match: makeMatch({ status: 'upcoming' }), game: buildGameState([]) }));
    expect(screen.getByText('Match yet to start')).toBeTruthy();
    expect(screen.getAllByText('Yet to bat')).toHaveLength(2);
  });

  it('announces the innings break with the target', () => {
    const all = simGame(1);
    const end = all.findIndex((b) => b.inningsEnd) + 1;
    const game = renderSummary(all.slice(0, end));
    expect(screen.getByText('Innings break')).toBeTruthy();
    expect(screen.getByText(new RegExp(`need ${game.current!.runs + 1} to win`))).toBeTruthy();
  });
});

describe('MatchSituation', () => {
  it('lists the striker with * and runs (balls), 4s, 6s and strike rate, then the non-striker', () => {
    const game = buildGameState(firstOver());
    render(h(MatchSituation, { game }));
    const table = screen.getByRole('table', { name: /at the crease/i });
    const rows = within(table).getAllByRole('row');
    expect(rows).toHaveLength(3);
    const striker = within(rows[1]!);
    expect(striker.getByRole('rowheader').textContent).toContain(`${RD}*`);
    expect(striker.getByText('0 (1)')).toBeTruthy();
    const other = within(rows[2]!);
    expect(other.getByRole('rowheader').textContent).toBe(AM);
    expect(other.getByText('11 (3)')).toBeTruthy();
    expect(other.getByText('366.67')).toBeTruthy();
    expect(within(table).getByRole('columnheader', { name: '4s' })).toBeTruthy();
  });

  it('shows bowler figures, this over with its total, and the partnership', () => {
    render(h(MatchSituation, { game: buildGameState(firstOver()) }));
    expect(screen.getByText('Bharath Vijay')).toBeTruthy();
    expect(screen.getByText('0.4-0-11-0')).toBeTruthy();
    const over = screen.getByText('This over').closest('div')!;
    expect(within(over).getAllByRole('listitem').map((li) => li.textContent)).toEqual(['6Six', '4Four', '1' + '1 run', '0Dot ball']);
    expect(within(over).getByText('11 runs')).toBeTruthy();
    expect(screen.getByText('11 (4)')).toBeTruthy();
    expect(screen.getByText('Last wicket').nextElementSibling!.textContent).toBe('-');
  });

  it('drops the crease table once nobody is left at the crease (the match has ended)', () => {
    const ended = makeBall({ seq: 5, ball: 5, batter: RD, nonStriker: AM, score: snap(11, 0, 5), crease: { striker: null, nonStriker: null }, inningsEnd: true, matchEnd: true });
    render(h(MatchSituation, { game: buildGameState([...firstOver(), ended]) }));
    expect(screen.queryByRole('table')).toBeNull();
    expect(screen.getByText('Bowler', { exact: false })).toBeTruthy();
    expect(screen.getByText('Partnership')).toBeTruthy();
  });

  it('shows the last wicket with the batter score and the new batter at the crease', () => {
    const out = makeBall({
      seq: 5,
      ball: 5,
      batter: RD,
      nonStriker: AM,
      wicket: true,
      dismissal: { kind: 'bowled', playerOut: RD, fielder: null, bowlerCredited: true },
      score: snap(11, 1, 5),
      crease: { striker: 'Yash Kulkarni', nonStriker: AM },
    });
    render(h(MatchSituation, { game: buildGameState([...firstOver(), out]) }));
    expect(screen.getByRole('rowheader', { name: /Yash Kulkarni\*/ })).toBeTruthy();
    const dd = screen.getByText('Last wicket').nextElementSibling!;
    expect(dd.textContent).toContain(`${RD} 0 (2)`);
    expect(dd.textContent).toContain('11/1 at 0.5 ov');
  });

  it('labels a finished over "Last over"', () => {
    const balls = Array.from({ length: 6 }, (_, i) =>
      makeBall({ seq: i + 1, ball: i + 1, runs: 1, total: 1, score: snap(i + 1, 0, i + 1), crease: { striker: AM, nonStriker: RD } }),
    );
    render(h(MatchSituation, { game: buildGameState(balls) }));
    expect(screen.getByText('Last over')).toBeTruthy();
  });

  it('asks for the first ball when there is no data', () => {
    render(h(MatchSituation, { game: buildGameState([]) }));
    expect(screen.getByText(/first ball/)).toBeTruthy();
  });
});

describe('Scoreboard and skeleton', () => {
  it('combines the summary and the situation in one card', () => {
    const balls = firstOver();
    const { container } = render(h(Scoreboard, { match: makeMatch(), game: buildGameState(balls), lastBall: balls[3] }));
    expect(container.querySelectorAll('.card')).toHaveLength(1);
    expect(screen.getByRole('region', { name: 'Scoreboard' })).toBeTruthy();
    expect(screen.getByRole('region', { name: 'Match situation' })).toBeTruthy();
  });

  it('renders a busy skeleton', () => {
    const { container } = render(h(ScoreboardSkeleton));
    expect(container.querySelector('[aria-busy="true"]')).toBeTruthy();
    expect(container.querySelectorAll('.skeleton').length).toBeGreaterThan(2);
  });

  it('renders every prefix of a whole game without errors', () => {
    const all = simGame(1);
    for (let n = 1; n <= all.length; n += 7) {
      const balls = all.slice(0, n);
      const game = buildGameState(balls);
      const { unmount } = render(h(Scoreboard, { match: makeMatch(), game, lastBall: balls[n - 1] }));
      unmount();
    }
  });
});

it('lets a fan inspect an earlier over and return to the live over', () => {
  const balls = [...firstOver(), makeBall({ seq: 5, over: 1, ball: 1 })];
  render(h(MatchSituation, { game: buildGameState(balls) }));
  const chart = screen.getByRole('slider', { name: 'Explore runs per over' });
  expect(chart.getAttribute('aria-valuetext')).toContain('Over 2');
  fireEvent.change(chart, { target: { value: '0' } });
  expect(chart.getAttribute('aria-valuetext')).toContain('Over 1, 11 runs');
  fireEvent.click(screen.getByRole('button', { name: 'Latest over' }));
  expect(chart.getAttribute('aria-valuetext')).toContain('Over 2');
});
