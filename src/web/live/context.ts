import { createContext, useContext } from 'react';
import type { Ball, MatchSummary, PredictionWindow, ServerEvent } from '../../shared/types';
import type { GameState } from '../../shared/scoreboard';

export type ConnectionState = 'connecting' | 'live' | 'reconnecting' | 'offline';

/**
 * What every screen gets from the live data layer. The implementation lives in <LiveProvider> (src/web/live/LiveProvider.tsx):
 * it loads the snapshot, keeps the WebSocket alive (reconnect + replay by seq) and exposes the current game.
 * Feature panels (predictions, chat, ...) own their own data and use `subscribe` for realtime updates.
 */
export interface LiveApi {
  matchId: string;
  /** First load in progress and nothing cached to show yet. */
  loading: boolean;
  /** Load failed and there is nothing cached to show. */
  error: string | null;
  connection: ConnectionState;
  /** The data on screen comes from the offline cache rather than a fresh server response. */
  stale: boolean;
  /** Epoch ms of the freshest data on screen. */
  updatedAt: number | null;
  match: MatchSummary | null;
  /** Balls of the current game, ascending by seq, commentary kept up to date. */
  balls: Ball[];
  /** buildGameState(balls, match.oversPerInnings). */
  game: GameState;
  lastSeq: number;
  /** Fans connected to this match (refreshed periodically). */
  viewers: number;
  /** The over fans may still predict; null when the game has no overs left. */
  predictionOpen: PredictionWindow | null;
  /** Average milliseconds between recent balls (use it for countdowns). */
  ballIntervalMs: number;
  /** Every server event after de-duplication, in order. Returns the unsubscribe function. */
  subscribe(handler: (event: ServerEvent) => void): () => void;
  /** Re-fetch the snapshot now (pull to refresh, retry button). */
  refresh(): Promise<void>;
}

export const LiveContext = createContext<LiveApi | null>(null);

export function useLive(): LiveApi {
  const value = useContext(LiveContext);
  if (!value) throw new Error('useLive() must be used inside <LiveProvider>');
  return value;
}
