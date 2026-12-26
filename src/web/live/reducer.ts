import type { Ball, CommentarySource, InningsSummaryDTO, MatchSummary, PredictionWindow, ServerEvent } from '../../shared/types';
import type { StoredSnapshot } from '../pwa/snapshotStore';

export const DEFAULT_BALL_INTERVAL_MS = 2500;
export const MIN_BALL_INTERVAL_MS = 1000;
export const MAX_BALL_INTERVAL_MS = 6000;
const MAX_PENDING_COMMENTARY = 64;

/** GET /api/matches/:id/snapshot */
export interface SnapshotResponse {
  match: MatchSummary;
  balls: Ball[];
  lastSeq: number;
  serverTime: number;
  prediction: { open: PredictionWindow | null };
  viewers: number;
  summaries: InningsSummaryDTO[];
}

export interface CommentaryUpdate {
  text: string;
  source: CommentarySource;
}

/** Everything the live layer knows about the match; every function below returns a new object instead of mutating. */
export interface LiveCore {
  match: MatchSummary | null;
  /** Balls of the latest game only, ascending by seq. */
  balls: Ball[];
  lastSeq: number;
  /** Commentary that arrived before its ball, keyed by seq. */
  pending: ReadonlyMap<number, CommentaryUpdate>;
  /** Epoch ms of the freshest data on screen. */
  updatedAt: number | null;
  /** Rendered from the offline cache rather than a server response. */
  stale: boolean;
}

export function emptyCore(): LiveCore {
  return { match: null, balls: [], lastSeq: 0, pending: new Map(), updatedAt: null, stale: false };
}

export type BallResult = 'applied' | 'duplicate' | 'gap' | 'ignored';

export function sortBySeq(balls: readonly Ball[]): Ball[] {
  return [...balls].sort((a, b) => a.seq - b.seq);
}

/** Keeps only the highest game number found (input must be ascending). */
export function latestGameOnly(balls: Ball[]): Ball[] {
  let max = 0;
  for (const b of balls) if (b.game > max) max = b.game;
  return balls.every((b) => b.game === max) ? balls : balls.filter((b) => b.game === max);
}

export function currentGame(core: Pick<LiveCore, 'balls' | 'match'>): number {
  const last = core.balls[core.balls.length - 1];
  return last ? last.game : (core.match?.game ?? 0);
}

/** An LLM line is never replaced by a template one, and identical updates change nothing. */
function withCommentary(ball: Ball, update: CommentaryUpdate): Ball {
  if (ball.commentarySource === 'llm' && update.source !== 'llm') return ball;
  if (ball.commentary === update.text && ball.commentarySource === update.source) return ball;
  return { ...ball, commentary: update.text, commentarySource: update.source };
}

function keepBetterCommentary(mine: Ball, incoming: Ball): Ball {
  if (mine.commentarySource === 'llm' && incoming.commentarySource !== 'llm' && mine.commentary) {
    return { ...incoming, commentary: mine.commentary, commentarySource: 'llm' };
  }
  return incoming;
}

function dropPending(pending: ReadonlyMap<number, CommentaryUpdate>, upTo: number): ReadonlyMap<number, CommentaryUpdate> {
  let stale = false;
  for (const seq of pending.keys()) {
    if (seq <= upTo) {
      stale = true;
      break;
    }
  }
  if (!stale) return pending;
  const next = new Map<number, CommentaryUpdate>();
  for (const [seq, u] of pending) if (seq > upTo) next.set(seq, u);
  return next;
}

/** Index of `seq` in an ascending list, searching from the end because updates target recent balls. */
function indexOfSeq(balls: readonly Ball[], seq: number): number {
  for (let i = balls.length - 1; i >= 0; i--) {
    const s = balls[i]!.seq;
    if (s === seq) return i;
    if (s < seq) return -1;
  }
  return -1;
}

/**
 * Applies one live ball. `duplicate` = already seen (seq <= lastSeq); `gap` = a ball was skipped, so the caller must
 * refresh the snapshot instead of applying it; a ball of a newer game starts a fresh list.
 */
export function applyBall(core: LiveCore, ball: Ball, now: number = Date.now()): { core: LiveCore; result: BallResult } {
  if (ball.seq <= core.lastSeq) return { core, result: 'duplicate' };
  if (ball.seq > core.lastSeq + 1) return { core, result: 'gap' };
  const game = currentGame(core);
  if (ball.game < game) return { core, result: 'ignored' };
  const waiting = core.pending.get(ball.seq);
  const next = waiting ? withCommentary(ball, waiting) : ball;
  const balls = ball.game > game ? [next] : [...core.balls, next];
  return {
    core: { ...core, balls, lastSeq: ball.seq, pending: dropPending(core.pending, ball.seq), updatedAt: now, stale: false },
    result: 'applied',
  };
}

export function applyCommentary(core: LiveCore, seq: number, update: CommentaryUpdate): LiveCore {
  const i = indexOfSeq(core.balls, seq);
  if (i >= 0) {
    const ball = core.balls[i]!;
    const next = withCommentary(ball, update);
    if (next === ball) return core;
    const balls = core.balls.slice();
    balls[i] = next;
    return { ...core, balls };
  }
  if (seq <= core.lastSeq) return core;
  const pending = new Map(core.pending);
  pending.delete(seq);
  pending.set(seq, update);
  while (pending.size > MAX_PENDING_COMMENTARY) pending.delete(pending.keys().next().value as number);
  return { ...core, pending };
}

/** Union by seq (incoming wins, but never loses an LLM line), latest game only. */
export function mergeBalls(existing: readonly Ball[], incoming: readonly Ball[]): Ball[] {
  const bySeq = new Map<number, Ball>();
  for (const b of existing) bySeq.set(b.seq, b);
  for (const b of incoming) {
    const mine = bySeq.get(b.seq);
    bySeq.set(b.seq, mine ? keepBetterCommentary(mine, b) : b);
  }
  return latestGameOnly(sortBySeq([...bySeq.values()]));
}

/**
 * Replaces the state with a fresh snapshot. A snapshot that is merely older than balls we already hold (the socket
 * delivered while the request was in flight) must not rewind the scoreboard; one that is far behind means the server
 * restarted from scratch and replaces everything.
 */
export function applySnapshot(core: LiveCore, snap: SnapshotResponse, now: number = Date.now()): LiveCore {
  const first = core.balls[0];
  const older = first !== undefined && snap.lastSeq < core.lastSeq && snap.lastSeq >= first.seq - 1;
  if (older) return { ...core, match: core.match ?? snap.match, updatedAt: now, stale: false };
  const mine = new Map(core.balls.map((b) => [b.seq, b]));
  const balls = latestGameOnly(sortBySeq(snap.balls)).map((b) => {
    const before = mine.get(b.seq);
    const waiting = core.pending.get(b.seq);
    const merged = before ? keepBetterCommentary(before, b) : b;
    return waiting ? withCommentary(merged, waiting) : merged;
  });
  const lastSeq = Math.max(snap.lastSeq, balls[balls.length - 1]?.seq ?? 0);
  return { match: snap.match, balls, lastSeq, pending: dropPending(core.pending, lastSeq), updatedAt: now, stale: false };
}

/** Instant paint from the offline cache; ignored when something fresher is already on screen. */
export function applyStored(core: LiveCore, stored: StoredSnapshot): LiveCore {
  if (core.match) return core;
  return {
    match: stored.match,
    balls: latestGameOnly(sortBySeq(stored.balls)),
    lastSeq: stored.lastSeq,
    pending: new Map(),
    updatedAt: stored.savedAt,
    stale: true,
  };
}

/** Status frames carry no team details, so only status and result are patched; a new game number triggers a match refresh. */
export function applyStatus(core: LiveCore, ev: Extract<ServerEvent, { type: 'status' }>): LiveCore {
  if (!core.match) return core;
  const m = core.match;
  if (m.status === ev.status && m.result === ev.result) return core;
  return { ...core, match: { ...m, status: ev.status, result: ev.result } };
}

/** Teams, title and status change when the demo match rolls into its next game; scores and viewers are not compared. */
function sameMatchMeta(a: MatchSummary, b: MatchSummary): boolean {
  return (
    a.title === b.title &&
    a.status === b.status &&
    a.mode === b.mode &&
    a.game === b.game &&
    a.result === b.result &&
    a.oversPerInnings === b.oversPerInnings &&
    a.teams.home.code === b.teams.home.code &&
    a.teams.home.name === b.teams.home.name &&
    a.teams.home.color === b.teams.home.color &&
    a.teams.away.code === b.teams.away.code &&
    a.teams.away.name === b.teams.away.name &&
    a.teams.away.color === b.teams.away.color
  );
}

/** Fresh match details (GET /api/matches/:id); the balls stay as they are. */
export function applyMatch(core: LiveCore, match: MatchSummary): LiveCore {
  if (core.match && sameMatchMeta(core.match, match)) return core;
  return { ...core, match };
}

/** The match ticks on its own, so silence on the socket means the connection is dead. */
export function isAutoTicking(match: MatchSummary | null): boolean {
  return match?.mode === 'auto' && match.status === 'live';
}

/** Median gap between the last six balls, clamped to 1..6 s (2.5 s when there is not enough history). */
export function estimateBallInterval(balls: readonly Ball[]): number {
  const recent = balls.slice(-6);
  const gaps: number[] = [];
  for (let i = 1; i < recent.length; i++) {
    const gap = recent[i]!.ts - recent[i - 1]!.ts;
    if (gap > 0) gaps.push(gap);
  }
  if (gaps.length === 0) return DEFAULT_BALL_INTERVAL_MS;
  gaps.sort((a, b) => a - b);
  const mid = gaps.length >> 1;
  const median = gaps.length % 2 === 1 ? gaps[mid]! : (gaps[mid - 1]! + gaps[mid]!) / 2;
  return Math.min(MAX_BALL_INTERVAL_MS, Math.max(MIN_BALL_INTERVAL_MS, Math.round(median)));
}
