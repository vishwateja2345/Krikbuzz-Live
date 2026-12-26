import { describe, expect, it } from 'vitest';
import {
  bucketOf,
  chipOf,
  dismissalText,
  oversString,
  phaseOf,
  requiredRate,
  runRate,
  scorePrediction,
  strikeRate,
} from '../../src/shared/cricket';
import { fixtureFor, FIXTURES, TEAMS } from '../../src/shared/teams';
import type { Ball } from '../../src/shared/types';

describe('overs and rates', () => {
  it('formats overs from legal balls only', () => {
    expect(oversString(0)).toBe('0.0');
    expect(oversString(5)).toBe('0.5');
    expect(oversString(6)).toBe('1.0');
    expect(oversString(98)).toBe('16.2');
    expect(oversString(120)).toBe('20.0');
  });

  it('computes run rate as runs per six legal balls', () => {
    expect(runRate(0, 0)).toBe(0);
    expect(runRate(38, 27)).toBe(8.44);
    expect(runRate(6, 6)).toBe(6);
    expect(runRate(1, 6)).toBe(1);
    expect(runRate(120, 120)).toBe(6);
  });

  it('computes required rate and strike rate', () => {
    expect(requiredRate(54, 30)).toBe(10.8);
    expect(requiredRate(10, 0)).toBeNull();
    expect(requiredRate(-3, 12)).toBe(0);
    expect(strikeRate(50, 31)).toBe(161.29);
    expect(strikeRate(0, 0)).toBe(0);
  });

  it('classifies phases', () => {
    expect(phaseOf(0)).toBe('powerplay');
    expect(phaseOf(5)).toBe('powerplay');
    expect(phaseOf(6)).toBe('middle');
    expect(phaseOf(14)).toBe('middle');
    expect(phaseOf(15)).toBe('death');
    expect(phaseOf(19)).toBe('death');
  });
});

describe('prediction buckets and scoring', () => {
  it('maps over runs to buckets at the boundaries', () => {
    expect(bucketOf(0)).toBe('0-5');
    expect(bucketOf(5)).toBe('0-5');
    expect(bucketOf(6)).toBe('6-10');
    expect(bucketOf(10)).toBe('6-10');
    expect(bucketOf(11)).toBe('11+');
    expect(bucketOf(36)).toBe('11+');
  });

  it('awards 10 for the right bucket, 3 for the adjacent one, 0 otherwise', () => {
    expect(scorePrediction('0-5', '0-5')).toBe(10);
    expect(scorePrediction('6-10', '6-10')).toBe(10);
    expect(scorePrediction('11+', '11+')).toBe(10);
    expect(scorePrediction('0-5', '6-10')).toBe(3);
    expect(scorePrediction('6-10', '0-5')).toBe(3);
    expect(scorePrediction('6-10', '11+')).toBe(3);
    expect(scorePrediction('11+', '6-10')).toBe(3);
    expect(scorePrediction('0-5', '11+')).toBe(0);
    expect(scorePrediction('11+', '0-5')).toBe(0);
  });
});

describe('fixtures and teams', () => {
  it('has 11 uniquely named players per team and enough bowlers', () => {
    const names = new Set<string>();
    for (const t of TEAMS) {
      expect(t.players).toHaveLength(11);
      expect(t.players.filter((p) => p.bowl >= 50).length).toBeGreaterThanOrEqual(5);
      expect(t.players.some((p) => p.role === 'wk')).toBe(true);
      for (const p of t.players) {
        expect(names.has(p.name)).toBe(false);
        names.add(p.name);
      }
    }
  });

  it('cycles through 30 distinct ordered fixtures', () => {
    const seen = new Set<string>();
    for (let g = 1; g <= FIXTURES.length; g++) {
      const f = fixtureFor(g);
      expect(f.home).not.toBe(f.away);
      seen.add(`${f.home}-${f.away}`);
    }
    expect(seen.size).toBe(FIXTURES.length);
    expect(fixtureFor(1)).toEqual(fixtureFor(1 + FIXTURES.length));
  });
});

const baseBall: Ball = {
  type: 'ball',
  matchId: 'm',
  seq: 1,
  game: 1,
  innings: 1,
  over: 0,
  ball: 1,
  legal: true,
  battingTeam: 'MUM',
  bowlingTeam: 'CHE',
  batter: 'Aarav Malhotra',
  nonStriker: 'Rohan Deshmukh',
  bowler: 'Bharath Vijay',
  runs: 0,
  extras: 0,
  extraType: null,
  total: 0,
  isFour: false,
  isSix: false,
  wicket: false,
  dismissal: null,
  freeHit: false,
  shot: null,
  direction: null,
  delivery: null,
  score: { runs: 0, wickets: 0, legalBalls: 1, overs: '0.1', runRate: 0 },
  target: null,
  crease: { striker: 'Aarav Malhotra', nonStriker: 'Rohan Deshmukh' },
  inningsEnd: false,
  matchEnd: false,
  result: null,
  commentary: null,
  commentarySource: null,
  ts: 0,
};

describe('chips and dismissal text', () => {
  it('labels every kind of delivery', () => {
    expect(chipOf({ ...baseBall }).label).toBe('0');
    expect(chipOf({ ...baseBall, runs: 1, total: 1 }).label).toBe('1');
    expect(chipOf({ ...baseBall, runs: 4, total: 4, isFour: true })).toMatchObject({ label: '4', kind: 'four' });
    expect(chipOf({ ...baseBall, runs: 6, total: 6, isSix: true })).toMatchObject({ label: '6', kind: 'six' });
    expect(chipOf({ ...baseBall, legal: false, extraType: 'wide', extras: 1, total: 1 })).toMatchObject({ label: 'Wd', kind: 'wide' });
    expect(chipOf({ ...baseBall, legal: false, extraType: 'wide', extras: 5, total: 5 }).label).toBe('5Wd');
    expect(chipOf({ ...baseBall, legal: false, extraType: 'noball', extras: 1, runs: 4, total: 5 }).label).toBe('4+Nb');
    expect(chipOf({ ...baseBall, extraType: 'legbye', extras: 2, total: 2 }).label).toBe('2Lb');
    expect(
      chipOf({ ...baseBall, wicket: true, dismissal: { kind: 'bowled', playerOut: 'x', fielder: null, bowlerCredited: true } }),
    ).toMatchObject({ label: 'W', kind: 'wicket' });
  });

  it('writes scorecard dismissal text', () => {
    expect(dismissalText({ kind: 'bowled', playerOut: 'a', fielder: null, bowlerCredited: true }, 'Tushar Negi')).toBe('b Negi');
    expect(dismissalText({ kind: 'caught', playerOut: 'a', fielder: 'Mayank Rawat', bowlerCredited: true }, 'Tushar Negi')).toBe('c Rawat b Negi');
    expect(dismissalText({ kind: 'caught_bowled', playerOut: 'a', fielder: 'Tushar Negi', bowlerCredited: true }, 'Tushar Negi')).toBe('c & b Negi');
    expect(dismissalText({ kind: 'runout', playerOut: 'a', fielder: 'Harsh Bajwa', bowlerCredited: false }, 'Tushar Negi')).toBe('run out (Bajwa)');
    expect(dismissalText({ kind: 'stumped', playerOut: 'a', fielder: 'Rishi Taneja', bowlerCredited: true }, 'Gaurav Bisht')).toBe('st Taneja b Bisht');
  });
});
