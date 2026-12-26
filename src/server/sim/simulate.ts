import type { Ball } from '../../shared/types';
import { newGame, nextDelivery, type Delivery, type ForcedEvent, type SimState } from './engine';

export function toBall(matchId: string, seq: number, ts: number, d: Delivery): Ball {
  return { type: 'ball', matchId, seq, ts, commentary: null, commentarySource: null, ...d };
}

export interface PlayOptions {
  startSeq?: number;
  startTs?: number;
  stepMs?: number;
  oversPerInnings?: number;
  /** Force particular events on specific deliveries (0-based index within the game). */
  forced?: Record<number, ForcedEvent>;
}

/** Plays a complete game to the end and returns every delivery. Used by tests, tools and calibration. */
export function playGame(matchId: string, game: number, opts: PlayOptions = {}): { balls: Ball[]; state: SimState } {
  let state = newGame(matchId, game, opts.oversPerInnings ?? 20);
  const balls: Ball[] = [];
  let seq = opts.startSeq ?? 1;
  let ts = opts.startTs ?? 1_700_000_000_000;
  const step = opts.stepMs ?? 2500;
  while (state.status !== 'completed') {
    const res = nextDelivery(state, opts.forced?.[balls.length]);
    balls.push(toBall(matchId, seq++, ts, res.delivery));
    ts += step;
    state = res.state;
    if (balls.length > 1000) throw new Error('Game did not terminate');
  }
  return { balls, state };
}
