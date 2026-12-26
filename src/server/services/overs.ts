import type { Ball, PredictionWindow } from '../../shared/types';
import type { Logger } from '../logger';
import { nextOpenOver } from '../sim/engine';
import type { DeliveredBall, MatchService } from './matches';
import type { PredictionService, ScoredOver } from './predictions';

const MAX_TARGETED_RESULTS = 5000;

/**
 * Everything that happens when an over finishes, off the hot path (after the ball is already committed and
 * broadcast): score predictions in one SQL statement, tell every fan the over summary, tell each predictor their own
 * result, and push the new top of the leaderboard. Idempotent, so the crash-recovery sweep can safely repeat it.
 */
export class OverProcessor {
  constructor(
    private readonly matches: MatchService,
    private readonly predictions: PredictionService,
    private readonly log: Logger,
  ) {}

  async onBall(d: DeliveredBall): Promise<void> {
    const b = d.ball;
    const overComplete = b.legal && b.ball === 6;
    if (overComplete) {
      const scored = await this.predictions.scoreOver(b.matchId, b.game, b.innings, b.over);
      if (scored) await this.publishScored(scored, nextOpenOver(d.after));
    }
    if (b.inningsEnd) {
      // Overs that will never be bowled (or the one cut short) are voided rather than scored.
      await this.predictions.voidOvers(b.matchId, b.game, { innings: b.innings, fromOver: overComplete ? b.over + 1 : b.over });
    }
    if (b.matchEnd) await this.predictions.voidOvers(b.matchId, b.game, {});
  }

  async publishScored(scored: ScoredOver, window: PredictionWindow | null): Promise<void> {
    const { over } = scored;
    await this.matches.publish(over.matchId, { type: 'over', matchId: over.matchId, over, prediction: window });
    const board = await this.predictions.leaderboard(over.matchId, 20);
    await this.matches.publish(over.matchId, {
      type: 'leaderboard',
      matchId: over.matchId,
      leaderboard: board,
      scoredOver: { game: over.game, innings: over.innings, over: over.over },
    });
    const targeted = scored.scored.slice(0, MAX_TARGETED_RESULTS);
    await Promise.all(
      targeted.map((s) =>
        this.matches.publish(over.matchId, { type: 'prediction_result', matchId: over.matchId, prediction: s.prediction, rank: null }, s.userId),
      ),
    );
  }

  /** Crash recovery: settles overs whose scoring never ran (e.g. the writer died right after COMMIT). */
  async reconcile(matchId: string, window?: PredictionWindow | null): Promise<void> {
    const scored = await this.predictions.reconcile(matchId);
    for (const s of scored) await this.publishScored(s, window ?? null);
    if (scored.length > 0) this.log.info({ matchId, overs: scored.length }, 'reconciled unscored overs');
  }
}

export function isOverEnd(b: Ball): boolean {
  return b.legal && b.ball === 6;
}
