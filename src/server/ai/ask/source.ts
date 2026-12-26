import { buildGameState } from '../../../shared/scoreboard';
import type { Ball } from '../../../shared/types';
import type { Db } from '../../db';
import { notFound } from '../../errors';
import { ballsOfGame } from '../../services/balls';
import { Roster } from './entities';
import type { GameCtx, Phase } from './types';

export interface CtxInput {
  matchId: string;
  balls: Ball[];
  oversPerInnings: number;
  /** Used before the first ball, when the balls cannot say who is playing. */
  home?: string;
  away?: string;
}

/** Derives everything the tools need from one game's deliveries. Pure: no database, no clock. */
export function buildCtx(input: CtxInput): GameCtx {
  const { balls, oversPerInnings } = input;
  const state = buildGameState(balls, oversPerInnings);
  const cards = state.innings;
  const teams =
    cards.length >= 2
      ? cards.map((c) => c.battingTeam)
      : cards.length === 1
        ? [cards[0]!.battingTeam, cards[0]!.bowlingTeam]
        : [input.home, input.away].filter((c): c is string => typeof c === 'string');
  let phase: Phase;
  if (cards.length === 0) phase = 'not_started';
  else if (state.status === 'completed') phase = 'completed';
  else if (cards.length === 1) phase = cards[0]!.finished ? 'innings_break' : 'first_innings';
  else phase = 'second_innings';
  const byInnings = new Map<number, Ball[]>();
  for (const b of balls) {
    const arr = byInnings.get(b.innings);
    if (arr) arr.push(b);
    else byInnings.set(b.innings, [b]);
  }
  const game = balls.length > 0 ? balls[balls.length - 1]!.game : 0;
  return {
    matchId: input.matchId,
    game,
    oversPerInnings,
    balls,
    state,
    lastSeq: state.lastSeq,
    teams,
    phase,
    roster: new Roster(teams, balls),
    byInnings,
  };
}

interface Cached {
  at: number;
  lastSeq: number;
  ctx: GameCtx;
}

interface Row {
  overs_per_innings: number;
  sim_state: { home?: string; away?: string } | null;
  summary: { home?: string; away?: string } | null;
  last_seq: number | null;
  game_no: number | null;
}

/**
 * Loads the game being asked about and keeps the derived state for a moment. A fan crowd asking at once costs one
 * indexed lookup per second per match; the game's balls are only re-read when a new ball has arrived.
 */
export class FactsSource {
  private readonly cache = new Map<string, Cached>();
  private readonly inflight = new Map<string, Promise<GameCtx>>();

  constructor(
    private readonly db: Db,
    private readonly ttlMs = 1000,
    private readonly now: () => number = Date.now,
  ) {}

  get(matchId: string): Promise<GameCtx> {
    const hit = this.cache.get(matchId);
    if (hit && this.now() - hit.at < this.ttlMs) return Promise.resolve(hit.ctx);
    let p = this.inflight.get(matchId);
    if (!p) {
      p = this.load(matchId).finally(() => this.inflight.delete(matchId));
      this.inflight.set(matchId, p);
    }
    return p;
  }

  private async load(matchId: string): Promise<GameCtx> {
    const { rows } = await this.db.query<Row>(
      `select m.overs_per_innings, m.sim_state, m.summary, b.seq as last_seq, b.game_no
         from matches m
         left join lateral (select seq, game_no from balls where match_id = m.id order by seq desc limit 1) b on true
        where m.id = $1`,
      [matchId],
    );
    const row = rows[0];
    if (!row) throw notFound('Match not found', 'match_not_found');
    const lastSeq = row.last_seq ?? 0;
    const cached = this.cache.get(matchId);
    if (cached && cached.lastSeq === lastSeq) {
      cached.at = this.now();
      return cached.ctx;
    }
    const balls = row.game_no === null ? [] : await ballsOfGame(this.db, matchId, row.game_no);
    const ctx = buildCtx({
      matchId,
      balls,
      oversPerInnings: row.overs_per_innings || 20,
      home: row.summary?.home ?? row.sim_state?.home,
      away: row.summary?.away ?? row.sim_state?.away,
    });
    this.cache.set(matchId, { at: this.now(), lastSeq, ctx });
    if (this.cache.size > 200) this.cache.delete(this.cache.keys().next().value as string);
    return ctx;
  }
}
