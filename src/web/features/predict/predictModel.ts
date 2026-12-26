import type { Bucket, LeaderboardEntry, MatchSummary, PredictionDTO, PredictionWindow } from '../../../shared/types';
import { BALLS_PER_OVER } from '../../../shared/cricket';
import type { GameState } from '../../../shared/scoreboard';
import { ordinal, teamName } from '../shared/format';

export interface UpcomingEntry {
  innings: number;
  over: number;
  prediction: PredictionDTO | null;
}

export interface OpenResponse {
  game: number;
  open: PredictionWindow | null;
  upcoming: UpcomingEntry[];
}

export interface MineResponse {
  predictions: PredictionDTO[];
  rank: LeaderboardEntry | null;
}

export const BUCKET_LABEL: Record<Bucket, string> = { '0-5': '0-5 runs', '6-10': '6-10 runs', '11+': '11+ runs' };
export const BUCKET_HINT: Record<Bucket, string> = { '0-5': 'Quiet over', '6-10': 'Par over', '11+': 'Big over' };

/** The open over plus up to two later ones the fan may plan ahead for. */
export const MAX_SLOTS = 3;

export const slotKey = (w: PredictionWindow): string => `${w.innings}:${w.over}`;
export const sameSlot = (a: PredictionWindow, b: PredictionWindow): boolean => a.innings === b.innings && a.over === b.over;
const compare = (a: PredictionWindow, b: PredictionWindow): number => a.innings - b.innings || a.over - b.over;

/** Open over first, then the later overs the server listed, ascending. Works whether or not `upcoming` repeats the open over. */
export function buildSlots(open: PredictionWindow | null, upcoming: UpcomingEntry[] | undefined): PredictionWindow[] {
  if (!open) return [];
  const slots: PredictionWindow[] = [{ innings: open.innings, over: open.over }];
  for (const u of [...(upcoming ?? [])].sort(compare)) {
    if (compare(u, open) > 0 && !slots.some((s) => sameSlot(s, u))) slots.push({ innings: u.innings, over: u.over });
  }
  return slots.slice(0, MAX_SLOTS);
}

/** Deliveries (including the one that starts the over) until the over `slot` locks, estimated from the legal balls bowled so far. */
export function ballsUntilLock(slot: PredictionWindow, game: GameState, oversPerInnings = 20): number {
  const perInnings = oversPerInnings * BALLS_PER_OVER;
  const cur = game.current;
  const bowled = cur ? (cur.innings - 1) * perInnings + (cur.finished ? perInnings : cur.legalBalls) : 0;
  const gap = (slot.innings - 1) * perInnings + slot.over * BALLS_PER_OVER - bowled;
  return gap < 0 ? 0 : gap + 1;
}

export function readWindow(v: unknown): PredictionWindow | null {
  if (typeof v !== 'object' || v === null) return null;
  const { innings, over } = v as { innings?: unknown; over?: unknown };
  return typeof innings === 'number' && typeof over === 'number' ? { innings, over } : null;
}

export type ChipTone = 'pending' | 'exact' | 'near' | 'miss' | 'void';

/** `suffix` is read by screen readers only ("+10" becomes "+10 points"). */
export function predictionChip(p: PredictionDTO): { text: string; tone: ChipTone; suffix: string } {
  if (p.status === 'void') return { text: 'Void', tone: 'void', suffix: '' };
  if (p.status === 'pending') return { text: 'Pending', tone: 'pending', suffix: '' };
  if (p.points >= 10) return { text: `+${p.points}`, tone: 'exact', suffix: ' points' };
  if (p.points > 0) return { text: `+${p.points}`, tone: 'near', suffix: ' points' };
  return { text: '0', tone: 'miss', suffix: ' points' };
}

export function resultAnnouncement(p: PredictionDTO): string {
  const over = `Over ${p.over + 1}`;
  if (p.status === 'void') return `${over} was cut short, so your prediction is void.`;
  const made = p.actualRuns === null ? '' : ` The over made ${p.actualRuns} runs.`;
  const points = p.points > 0 ? `You scored ${p.points} points.` : 'No points this time.';
  return `${over} scored. You predicted ${p.bucket}.${made} ${points}`;
}

/** Newest first; replaces a prediction that is already listed. */
export function upsertPrediction(list: PredictionDTO[], p: PredictionDTO): PredictionDTO[] {
  return [p, ...list.filter((x) => x.id !== p.id)].sort((a, b) => b.id - a.id);
}

export function inningsLabel(slot: PredictionWindow, game: GameState, match: MatchSummary | null): string {
  const card = game.innings.find((c) => c.innings === slot.innings);
  let code: string | null = card?.battingTeam ?? null;
  if (!code && slot.innings === 2) code = game.innings.find((c) => c.innings === 1)?.bowlingTeam ?? null;
  if (!code && match && match.innings === slot.innings) code = match.battingTeam;
  const team = teamName(match, code);
  return `${ordinal(slot.innings)} innings${team ? `, ${team} batting` : ''}`;
}
