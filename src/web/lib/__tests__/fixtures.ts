import { playGame } from '../../../server/sim/simulate';
import { buildGameState, type GameState } from '../../../shared/scoreboard';
import type { Ball, MatchSummary } from '../../../shared/types';
import type { LiveApi } from '../../live/context';

export const T0 = 1_700_000_000_000;

/** A neutral first delivery; override what a test cares about. */
export function makeBall(over: Partial<Ball> = {}): Ball {
  return {
    type: 'ball',
    matchId: 'demo',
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
    ts: T0,
    ...over,
  };
}

export function makeMatch(over: Partial<MatchSummary> = {}): MatchSummary {
  return {
    id: 'demo',
    title: 'Mumbai Monsoons v Chennai Chargers',
    status: 'live',
    mode: 'auto',
    format: 'T20',
    oversPerInnings: 20,
    game: 1,
    teams: {
      home: { code: 'MUM', name: 'Mumbai Monsoons', color: '#3b82f6' },
      away: { code: 'CHE', name: 'Chennai Chargers', color: '#eab308' },
    },
    battingTeam: 'MUM',
    innings: 1,
    score: null,
    target: null,
    result: null,
    lastSeq: 0,
    updatedAt: T0,
    viewers: 12,
    ...over,
  };
}

/** A full simulated game (deterministic) with timestamps starting at T0. */
export function simGame(game = 1, startSeq = 1): Ball[] {
  return playGame('demo', game, { startSeq, startTs: T0 }).balls;
}

export function makeLive(balls: Ball[], over: Partial<LiveApi> = {}): LiveApi {
  const match = makeMatch();
  const game: GameState = buildGameState(balls, match.oversPerInnings);
  return {
    matchId: 'demo',
    loading: false,
    error: null,
    connection: 'live',
    stale: false,
    updatedAt: T0,
    match,
    balls,
    game,
    lastSeq: balls[balls.length - 1]?.seq ?? 0,
    viewers: 12,
    predictionOpen: { innings: 1, over: 0 },
    ballIntervalMs: 2500,
    subscribe: () => () => undefined,
    refresh: async () => undefined,
    ...over,
  };
}
