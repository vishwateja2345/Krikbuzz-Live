import { del, get, set } from 'idb-keyval';
import type { Ball, MatchSummary } from '../../shared/types';

/** What the live layer keeps for offline use: enough to render the scoreboard, feed and scorecard without a network. */
export interface StoredSnapshot {
  matchId: string;
  savedAt: number;
  match: MatchSummary;
  balls: Ball[];
  lastSeq: number;
}

const key = (matchId: string) => `kb.snapshot.${matchId}`;

export async function saveSnapshot(s: StoredSnapshot): Promise<void> {
  try {
    await set(key(s.matchId), s);
  } catch {
    /* quota or private mode: offline support is best-effort */
  }
}

export async function loadSnapshot(matchId: string): Promise<StoredSnapshot | null> {
  try {
    return ((await get(key(matchId))) as StoredSnapshot | undefined) ?? null;
  } catch {
    return null;
  }
}

export async function clearSnapshot(matchId: string): Promise<void> {
  try {
    await del(key(matchId));
  } catch {
    /* ignore */
  }
}
