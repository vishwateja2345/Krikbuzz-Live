import { describe, expect, it } from 'vitest';
import { buildFilteredRows, countFeed } from '../feed';
import { makeBall } from './fixtures';

const balls = [
  makeBall({ seq: 1, over: 0, ball: 1, isSix: true }),
  makeBall({ seq: 2, over: 0, ball: 2, wicket: true }),
  makeBall({ seq: 3, over: 1, ball: 1, isFour: true }),
  makeBall({ seq: 4, over: 1, ball: 1, legal: false, extraType: 'wide', extras: 1 }),
];

describe('feed filters', () => {
  it('counts each filter; this over means the over of the newest delivery', () => {
    expect(countFeed(balls)).toEqual({ all: 4, wickets: 1, boundaries: 2, over: 2 });
    expect(countFeed([])).toEqual({ all: 0, wickets: 0, boundaries: 0, over: 0 });
  });

  it('returns newest-first ball rows only for a filter', () => {
    expect(buildFilteredRows(balls, 'boundaries').map((r) => r.key)).toEqual(['b3', 'b1']);
    expect(buildFilteredRows(balls, 'over').map((r) => r.key)).toEqual(['b4', 'b3']);
    expect(buildFilteredRows(balls, 'wickets').every((r) => r.kind === 'ball')).toBe(true);
  });
});
