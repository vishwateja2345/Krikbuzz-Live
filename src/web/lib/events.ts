import type { Ball } from '../../shared/types';
import { ballNotation, describeOutcome, dismissalKindLabel, dismissalText, shortName, surname } from '../../shared/cricket';
import { pluralize } from './format';

/** A ball counts as live when it was bowled this recently; older ones are replays after a reconnect. */
export const LIVE_WINDOW_MS = 8000;

export function isLiveTs(ts: number, now: number): boolean {
  return Math.abs(now - ts) <= LIVE_WINDOW_MS;
}

export type BallEventKind = 'wicket' | 'six' | 'four';

export function eventKind(ball: Ball): BallEventKind | null {
  if (ball.wicket) return 'wicket';
  if (ball.isSix) return 'six';
  if (ball.isFour) return 'four';
  return null;
}

export interface BallToast {
  kind: BallEventKind;
  title: string;
  text: string;
}

export function toastFor(ball: Ball): BallToast | null {
  const kind = eventKind(ball);
  if (!kind) return null;
  const score = `${ball.battingTeam} ${ball.score.runs}/${ball.score.wickets}`;
  if (kind === 'wicket') {
    const d = ball.dismissal;
    return { kind, title: 'Wicket', text: d ? `${d.playerOut} ${dismissalText(d, ball.bowler)} - ${score}` : score };
  }
  return { kind, title: kind === 'six' ? 'Six' : 'Four', text: `${shortName(ball.batter)} - ${score}` };
}

/** Runs in the over `ball` belongs to, counting `ball` itself exactly once whether or not it is already in `balls`. */
export function overRuns(balls: readonly Ball[], ball: Ball): number {
  let runs = ball.total;
  for (let i = balls.length - 1; i >= 0; i--) {
    const b = balls[i]!;
    if (b.seq >= ball.seq) continue;
    if (b.innings !== ball.innings || b.over !== ball.over) break;
    runs += b.total;
  }
  return runs;
}

export interface AnnounceContext {
  everyBall: boolean;
  /** Runs in the over this ball belongs to, including the ball. */
  overRuns: number;
  teamName(code: string): string;
}

/** What a screen reader should hear for one live ball: the ball itself (when interesting), then over / innings / match end. */
export function ballAnnouncements(ball: Ball, ctx: AnnounceContext): string[] {
  const out: string[] = [];
  const score = `${ctx.teamName(ball.battingTeam)} ${ball.score.runs} for ${ball.score.wickets}`;
  const kind = eventKind(ball);
  if (kind === 'wicket') {
    const d = ball.dismissal;
    out.push(`Wicket! ${d ? `${d.playerOut} is out, ${dismissalKindLabel(d.kind)}. ` : ''}${score}.`);
  } else if (kind === 'six') {
    out.push(`Six! ${ball.batter}. ${score}.`);
  } else if (kind === 'four') {
    out.push(`Four! ${ball.batter}. ${score}.`);
  } else if (ctx.everyBall) {
    const free = ball.freeHit ? ' Free hit.' : '';
    out.push(`${ballNotation(ball)}. ${surname(ball.bowler)} to ${surname(ball.batter)}, ${describeOutcome(ball).toLowerCase()}.${free}`);
  }
  if (ball.legal && ball.ball === 6) {
    out.push(`End of over ${ball.over + 1}. ${pluralize(ctx.overRuns, 'run')}. ${score}.`);
  }
  if (ball.matchEnd) {
    out.push(`Match over. ${ball.result ?? ''}`.trim());
  } else if (ball.inningsEnd) {
    const chase = ball.innings === 1 ? ` ${ctx.teamName(ball.bowlingTeam)} need ${ball.score.runs + 1} to win.` : '';
    out.push(`Innings complete. ${score}.${chase}`);
  }
  return out;
}
