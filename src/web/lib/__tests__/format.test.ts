import { describe, expect, it } from 'vitest';
import { buildGameState } from '../../../shared/scoreboard';
import { APP_TITLE, bowlerFigures, documentTitle, extrasText, formatClock, formatCount, formatRate, fowText, howOutText, inningsLabel, pluralize, runsBalls, scoreText, targetLine, teamLabel } from '../format';
import { nextIsFreeHit } from '../situation';
import { makeBall, makeMatch, simGame } from './fixtures';

describe('format helpers', () => {
  it('formats the saved-at clock like 7:42 PM', () => {
    const ts = new Date(2026, 11, 26, 19, 42).getTime();
    expect(formatClock(ts, 'en-US')).toBe('7:42 PM');
    expect(formatClock(new Date(2026, 11, 26, 7, 5).getTime(), 'en-US')).toBe('7:05 AM');
  });

  it('formats scores, rates and counts', () => {
    expect(scoreText(142, 3)).toBe('142/3');
    expect(formatRate(8.6)).toBe('8.60');
    expect(formatRate(9.2727)).toBe('9.27');
    expect(formatCount(1284, 'en-US')).toBe('1,284');
    expect(pluralize(1, 'ball')).toBe('1 ball');
    expect(pluralize(22, 'ball')).toBe('22 balls');
    expect(pluralize(0, 'run')).toBe('0 runs');
    expect(inningsLabel(1)).toBe('1st innings');
    expect(inningsLabel(2)).toBe('2nd innings');
  });

  it('builds the chase line exactly like the product copy', () => {
    expect(targetLine({ target: 176, runsNeeded: 34, ballsLeft: 22, requiredRate: 9.27 })).toBe('Target 176 - need 34 from 22 balls - RRR 9.27');
    expect(targetLine({ target: 176, runsNeeded: 1, ballsLeft: 1, requiredRate: 6 })).toBe('Target 176 - need 1 from 1 ball - RRR 6.00');
    expect(targetLine({ target: 176, runsNeeded: 5, ballsLeft: 0, requiredRate: null })).toBe('Target 176 - need 5 from 0 balls');
    expect(targetLine({ target: 176, runsNeeded: 0, ballsLeft: 12, requiredRate: 0 })).toBe('Target 176 - target reached');
    expect(targetLine(null)).toBeNull();
  });

  it('prints bowler figures, batter lines and how-out text', () => {
    expect(bowlerFigures({ overs: '3.2', maidens: 0, runs: 24, wickets: 1 })).toBe('3.2-0-24-1');
    expect(runsBalls({ runs: 54, balls: 31 })).toBe('54 (31)');
    expect(howOutText({ out: false, howOut: null })).toBe('not out');
    expect(howOutText({ out: true, howOut: 'c Rawat b Negi' })).toBe('c Rawat b Negi');
  });

  it('lists only the extras that occurred', () => {
    expect(extrasText({ wides: 5, noBalls: 2, byes: 2, legByes: 3, total: 12 })).toBe('Extras 12 (b 2, lb 3, w 5, nb 2)');
    expect(extrasText({ wides: 1, noBalls: 0, byes: 0, legByes: 0, total: 1 })).toBe('Extras 1 (w 1)');
    expect(extrasText({ wides: 0, noBalls: 0, byes: 0, legByes: 0, total: 0 })).toBe('Extras 0');
  });

  it('prints a fall of wicket', () => {
    expect(fowText({ wicket: 3, runs: 88, player: 'Dhruv Menon', over: '10.4', seq: 64 })).toBe('3-88 (Dhruv Menon, 10.4 ov)');
  });

  it('falls back to the code for an unknown team', () => {
    expect(teamLabel(makeMatch(), 'MUM').name).toBe('Mumbai Monsoons');
    expect(teamLabel(makeMatch(), 'XYZ')).toEqual({ code: 'XYZ', name: 'XYZ', color: '' });
    expect(teamLabel(null, 'MUM').name).toBe('MUM');
  });
});

describe('documentTitle', () => {
  it('shows the batting side score, then the result, then the bare app name', () => {
    const balls = simGame(1);
    const early = balls.slice(0, 38);
    const last = early[early.length - 1]!;
    expect(documentTitle(buildGameState(early))).toBe(`${last.battingTeam} ${last.score.runs}/${last.score.wickets} (${last.score.overs}) - ${APP_TITLE}`);
    const done = buildGameState(balls);
    expect(documentTitle(done)).toBe(`${balls[balls.length - 1]!.result} - ${APP_TITLE}`);
    expect(documentTitle(buildGameState([]))).toBe(APP_TITLE);
  });
});

describe('nextIsFreeHit', () => {
  it('is true after a no-ball and while a free hit is still pending after a wide', () => {
    expect(nextIsFreeHit(undefined)).toBe(false);
    expect(nextIsFreeHit(makeBall())).toBe(false);
    expect(nextIsFreeHit(makeBall({ extraType: 'noball', legal: false, extras: 1, total: 1 }))).toBe(true);
    expect(nextIsFreeHit(makeBall({ extraType: 'wide', legal: false, extras: 1, total: 1, freeHit: true }))).toBe(true);
    expect(nextIsFreeHit(makeBall({ extraType: 'wide', legal: false, extras: 1, total: 1, freeHit: false }))).toBe(false);
    expect(nextIsFreeHit(makeBall({ freeHit: true }))).toBe(false);
    expect(nextIsFreeHit(makeBall({ extraType: 'noball', legal: false, inningsEnd: true }))).toBe(false);
  });
});
