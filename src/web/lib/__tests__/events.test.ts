import { describe, expect, it } from 'vitest';
import { buildFeedRows, inningsRowText, overRowText } from '../feed';
import { LIVE_WINDOW_MS, ballAnnouncements, eventKind, isLiveTs, overRuns, toastFor } from '../events';
import { makeBall, simGame } from './fixtures';

const bowled = { kind: 'bowled', playerOut: 'Aarav Malhotra', fielder: null, bowlerCredited: true } as const;
const names = (code: string) => ({ MUM: 'Mumbai Monsoons', CHE: 'Chennai Chargers' })[code] ?? code;
const ctx = (over: Partial<Parameters<typeof ballAnnouncements>[1]> = {}) => ({ everyBall: false, overRuns: 0, teamName: names, ...over });

describe('buildFeedRows', () => {
  it('puts the newest row first and adds an over summary after the sixth legal ball', () => {
    const balls = [1, 2, 3, 4, 5, 6, 7].map((n) =>
      makeBall({ seq: n, over: n <= 6 ? 0 : 1, ball: n <= 6 ? n : 1, runs: 1, total: 1, score: { runs: Math.min(n, 6), wickets: 0, legalBalls: n, overs: `${Math.floor(n / 6)}.${n % 6}`, runRate: 6 } }),
    );
    const rows = buildFeedRows(balls);
    expect(rows.map((r) => r.key)).toEqual(['b7', 'o1:0', 'b6', 'b5', 'b4', 'b3', 'b2', 'b1']);
    const over = rows[1]!;
    expect(over.kind).toBe('over');
    if (over.kind === 'over') expect(overRowText(over)).toBe('End of over 1 - 6 runs - MUM 6/0');
  });

  it('counts wides in the over total but does not end the over on them', () => {
    const balls = [
      makeBall({ seq: 1, ball: 1, extraType: 'wide', legal: false, extras: 1, total: 1 }),
      makeBall({ seq: 2, ball: 1, runs: 0 }),
      makeBall({ seq: 3, ball: 2, runs: 4, total: 4, isFour: true }),
      makeBall({ seq: 4, ball: 3 }),
      makeBall({ seq: 5, ball: 4 }),
      makeBall({ seq: 6, ball: 5 }),
      makeBall({ seq: 7, ball: 6, runs: 1, total: 1, score: { runs: 6, wickets: 0, legalBalls: 6, overs: '1.0', runRate: 6 } }),
    ];
    const over = buildFeedRows(balls).find((r) => r.kind === 'over');
    expect(over && over.kind === 'over' ? over.runs : -1).toBe(6);
  });

  it('adds innings and result rows at the end of an innings and of the match', () => {
    const balls = simGame(1);
    const rows = buildFeedRows(balls);
    expect(rows[0]!.kind).toBe('result');
    const innings = rows.find((r) => r.kind === 'innings');
    expect(innings).toBeTruthy();
    if (innings && innings.kind === 'innings') expect(inningsRowText(innings)).toMatch(/^End of innings \d - [A-Z]{3} \d+\/\d+ \(\d+\.\d overs\)$/);
    expect(new Set(rows.map((r) => r.key)).size).toBe(rows.length);
  });
});

describe('live events', () => {
  it('classifies wickets, sixes and fours', () => {
    expect(eventKind(makeBall({ wicket: true, dismissal: bowled }))).toBe('wicket');
    expect(eventKind(makeBall({ isSix: true, runs: 6, total: 6 }))).toBe('six');
    expect(eventKind(makeBall({ isFour: true, runs: 4, total: 4 }))).toBe('four');
    expect(eventKind(makeBall())).toBeNull();
  });

  it('only calls recent balls live', () => {
    const now = 1_700_000_100_000;
    expect(isLiveTs(now - 2000, now)).toBe(true);
    expect(isLiveTs(now - LIVE_WINDOW_MS, now)).toBe(true);
    expect(isLiveTs(now - LIVE_WINDOW_MS - 1, now)).toBe(false);
    expect(isLiveTs(now + 60_000, now)).toBe(false);
  });

  it('writes a short toast for each event', () => {
    const w = toastFor(makeBall({ bowler: 'Bharath Vijay', wicket: true, dismissal: bowled, score: { runs: 54, wickets: 1, legalBalls: 38, overs: '6.2', runRate: 8.5 } }));
    expect(w).toEqual({ kind: 'wicket', title: 'Wicket', text: 'Aarav Malhotra b Vijay - MUM 54/1' });
    expect(toastFor(makeBall({ isSix: true, runs: 6, total: 6 }))).toMatchObject({ kind: 'six', title: 'Six', text: 'A. Malhotra - MUM 0/0' });
    expect(toastFor(makeBall({ isFour: true, runs: 4, total: 4 }))?.title).toBe('Four');
    expect(toastFor(makeBall())).toBeNull();
  });

  it('counts the runs of the current over once, whether or not the ball is already in the list', () => {
    const balls = [
      makeBall({ seq: 1, over: 0, ball: 1, total: 1, runs: 1 }),
      makeBall({ seq: 2, over: 1, ball: 1, total: 4, runs: 4, isFour: true }),
      makeBall({ seq: 3, over: 1, ball: 2, total: 2, runs: 2 }),
    ];
    const next = makeBall({ seq: 4, over: 1, ball: 3, total: 6, runs: 6, isSix: true });
    expect(overRuns(balls, next)).toBe(12);
    expect(overRuns([...balls, next], next)).toBe(12);
    expect(overRuns([], next)).toBe(6);
  });
});

describe('ballAnnouncements', () => {
  it('announces a wicket with the batter, dismissal and score', () => {
    const [text] = ballAnnouncements(makeBall({ wicket: true, dismissal: bowled, score: { runs: 54, wickets: 1, legalBalls: 38, overs: '6.2', runRate: 8.5 } }), ctx());
    expect(text).toBe('Wicket! Aarav Malhotra is out, bowled. Mumbai Monsoons 54 for 1.');
  });

  it('announces boundaries, and ordinary balls only when asked to', () => {
    expect(ballAnnouncements(makeBall({ isSix: true, runs: 6, total: 6 }), ctx())[0]).toBe('Six! Aarav Malhotra. Mumbai Monsoons 0 for 0.');
    expect(ballAnnouncements(makeBall({ isFour: true, runs: 4, total: 4 }), ctx())[0]).toMatch(/^Four! /);
    expect(ballAnnouncements(makeBall({ runs: 1, total: 1 }), ctx())).toEqual([]);
    expect(ballAnnouncements(makeBall({ runs: 1, total: 1, over: 4, ball: 3, bowler: 'Rajat Pawar' }), ctx({ everyBall: true }))).toEqual(['4.3. Pawar to Malhotra, 1 run.']);
  });

  it('does not say a boundary twice when every ball is on', () => {
    expect(ballAnnouncements(makeBall({ isFour: true, runs: 4, total: 4 }), ctx({ everyBall: true }))).toHaveLength(1);
  });

  it('adds the end of the over, the innings and the match', () => {
    const endOver = ballAnnouncements(makeBall({ over: 4, ball: 6, score: { runs: 54, wickets: 1, legalBalls: 30, overs: '5.0', runRate: 10.8 } }), ctx({ overRuns: 12 }));
    expect(endOver).toEqual(['End of over 5. 12 runs. Mumbai Monsoons 54 for 1.']);
    const inningsEnd = ballAnnouncements(makeBall({ over: 19, ball: 6, inningsEnd: true, score: { runs: 175, wickets: 5, legalBalls: 120, overs: '20.0', runRate: 8.75 } }), ctx({ overRuns: 9 }));
    expect(inningsEnd).toEqual(['End of over 20. 9 runs. Mumbai Monsoons 175 for 5.', 'Innings complete. Mumbai Monsoons 175 for 5. Chennai Chargers need 176 to win.']);
    const matchEnd = ballAnnouncements(makeBall({ innings: 2, over: 19, ball: 6, inningsEnd: true, matchEnd: true, result: 'Chennai Chargers won by 3 wickets', battingTeam: 'CHE', bowlingTeam: 'MUM' }), ctx({ overRuns: 1 }));
    expect(matchEnd[matchEnd.length - 1]).toBe('Match over. Chennai Chargers won by 3 wickets');
  });
});
