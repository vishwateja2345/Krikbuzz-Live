import { describe, expect, it } from 'vitest';
import { ApiError } from '../../../client/http';
import { describeError } from '../errors';

describe('describeError', () => {
  it('never shows a route or path to a fan', () => {
    for (const err of [new ApiError(404, 'not_found', 'No mock for /api/matches/demo/leaderboard'), new ApiError(404, 'http_404', 'Not Found'), new ApiError(502, 'http_502', 'Bad Gateway'), new TypeError('x is undefined')]) {
      expect(describeError(err)).not.toMatch(/\/api|mock|gateway|undefined|not found/i);
    }
  });

  it('keeps messages written for fans', () => {
    expect(describeError(new ApiError(404, 'match_not_found', 'Match x1 not found'))).toBe('Match x1 not found');
    expect(describeError(new ApiError(409, 'over_locked', 'That over has started'))).toBe('That over has started');
  });
});
