import type { Ball } from '../../shared/types';
import { buildInnings } from '../../shared/scoreboard';
import type { CommentaryContext } from './templates';

/**
 * Rebuilds the per-delivery tallies the live engine hands to the commentary worker (striker and dismissed batter
 * figures, 50/100 milestone) from stored balls only, so a stored ball can be queued for an LLM line after the fact.
 */
export function metaFromStored(ball: Ball, inningsBalls: Ball[]): CommentaryContext {
  const upTo = inningsBalls.filter((b) => b.seq <= ball.seq);
  const card = buildInnings(upTo);
  const striker = card?.batters.find((x) => x.name === ball.batter);
  const batterRuns = striker?.runs ?? 0;
  const meta: CommentaryContext = { batterRuns, batterBalls: striker?.balls ?? 0, milestone: null };
  if (batterRuns - ball.runs < 50 && batterRuns >= 50 && batterRuns < 100) meta.milestone = 50;
  if (batterRuns - ball.runs < 100 && batterRuns >= 100) meta.milestone = 100;
  if (ball.dismissal) {
    const out = card?.batters.find((x) => x.name === ball.dismissal!.playerOut);
    meta.outRuns = out?.runs ?? 0;
    meta.outBalls = out?.balls ?? 0;
  }
  return meta;
}
