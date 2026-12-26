import type { Ball, MatchStatus, MatchSummary, ScoreSnap, ServerEvent, TeamInfo } from '../../shared/types';
import { TEAM_BY_CODE } from '../../shared/teams';
import type { Config } from '../config';
import type { Db, Queryable } from '../db';
import type { Logger } from '../logger';
import type { Bus } from '../realtime/bus';
import { templateCommentary } from '../ai/templates';
import { newGame, nextDelivery, nextOpenOver, type ForcedEvent, type SimState, type StepMeta } from '../sim/engine';
import { insertBall } from './balls';

export class NotFoundError extends Error {}

export interface MatchLiveSummary {
  game: number;
  home: string;
  away: string;
  battingTeam: string | null;
  innings: number;
  score: ScoreSnap | null;
  target: number | null;
  result: string | null;
}

export interface MatchRow {
  id: string;
  title: string;
  mode: 'auto' | 'manual';
  status: MatchStatus;
  format: string;
  overs_per_innings: number;
  game_no: number;
  last_seq: number;
  last_tick_slot: number;
  sim_state: SimState | null;
  summary: MatchLiveSummary | null;
  updated_at: Date;
}

export interface DeliveredBall {
  ball: Ball;
  meta: StepMeta;
  /** State before the delivery. */
  before: SimState;
  /** State after the delivery (already the next game's opening state when the game just ended). */
  after: SimState;
  gameEnded: boolean;
  newGame: boolean;
}

export type BallListener = (d: DeliveredBall) => void | Promise<void>;

export function fixtureTitle(home: string, away: string): string {
  return `${TEAM_BY_CODE[home]?.name ?? home} vs ${TEAM_BY_CODE[away]?.name ?? away}`;
}

const teamInfo = (code: string): TeamInfo => {
  const t = TEAM_BY_CODE[code];
  return { code, name: t?.name ?? code, color: t?.color ?? '#64748b' };
};

export class MatchService {
  private readonly listeners: BallListener[] = [];
  private readonly known = new Set<string>();

  constructor(
    private readonly cfg: Config,
    private readonly db: Db,
    private readonly bus: Bus,
    private readonly log: Logger,
    private readonly viewersOf: (matchId: string) => number = () => 0,
  ) {}

  onBall(l: BallListener): void {
    this.listeners.push(l);
  }

  async publish(matchId: string, f: ServerEvent, userId?: string): Promise<void> {
    await this.bus.publish(matchId, { k: f.type, f, u: userId });
  }

  /** Creates the match (and its first game) if it does not exist yet. Safe to call concurrently from several instances. */
  async ensureMatch(id: string, opts: { mode: 'auto' | 'manual'; overs?: number; title?: string }): Promise<void> {
    const overs = opts.overs ?? this.cfg.sim.oversPerInnings;
    const state = newGame(id, 1, overs);
    const title = opts.title ?? fixtureTitle(state.home, state.away);
    const summary: MatchLiveSummary = { game: 0, home: state.home, away: state.away, battingTeam: null, innings: 0, score: null, target: null, result: null };
    await this.db.tx(async (q) => {
      const ins = await q.query(
        `insert into matches (id, title, mode, status, format, overs_per_innings, game_no, last_seq, sim_state, summary)
         values ($1, $2, $3, 'live', $4, $5, 0, 0, $6::jsonb, $7::jsonb) on conflict (id) do nothing`,
        [id, title, opts.mode, overs === 20 ? 'T20' : `${overs}-over`, overs, JSON.stringify(state), JSON.stringify(summary)],
      );
      if (ins.rowCount > 0) {
        await q.query('insert into games (match_id, game_no, home, away, first_seq) values ($1, 1, $2, $3, 1) on conflict do nothing', [id, state.home, state.away]);
      }
    });
    this.known.add(id);
  }

  async exists(matchId: string): Promise<boolean> {
    if (this.known.has(matchId)) return true;
    const { rows } = await this.db.query('select 1 from matches where id = $1', [matchId]);
    if (rows.length > 0) this.known.add(matchId);
    return rows.length > 0;
  }

  async getRow(matchId: string, q: Queryable = this.db): Promise<MatchRow | null> {
    const { rows } = await q.query<MatchRow>(
      `select id, title, mode, status, format, overs_per_innings, game_no, last_seq, last_tick_slot, sim_state, summary, updated_at
         from matches where id = $1`,
      [matchId],
    );
    return rows[0] ?? null;
  }

  async list(): Promise<MatchSummary[]> {
    const { rows } = await this.db.query<MatchRow>(
      `select id, title, mode, status, format, overs_per_innings, game_no, last_seq, last_tick_slot, sim_state, summary, updated_at
         from matches order by (id = $1) desc, updated_at desc`,
      [this.cfg.sim.matchId],
    );
    return rows.map((r) => this.toSummary(r));
  }

  toSummary(r: MatchRow): MatchSummary {
    const s = r.summary;
    const home = s?.home ?? r.sim_state?.home ?? 'MUM';
    const away = s?.away ?? r.sim_state?.away ?? 'CHE';
    return {
      id: r.id,
      title: r.title,
      status: r.status,
      mode: r.mode,
      format: r.format,
      oversPerInnings: r.overs_per_innings,
      game: s?.game ?? r.game_no,
      teams: { home: teamInfo(home), away: teamInfo(away) },
      battingTeam: s?.battingTeam ?? null,
      innings: s?.innings ?? 0,
      score: s?.score ?? null,
      target: s?.target ?? null,
      result: s?.result ?? null,
      lastSeq: r.last_seq,
      updatedAt: new Date(r.updated_at).getTime(),
      viewers: this.viewersOf(r.id),
    };
  }

  /** Which over fans may still predict, per the persisted simulator state. */
  async predictionWindow(matchId: string): Promise<{ innings: number; over: number } | null> {
    const row = await this.getRow(matchId);
    if (!row?.sim_state) return null;
    return nextOpenOver(row.sim_state);
  }

  /**
   * Appends the next delivery. The row lock on `matches` serialises writers across instances, and `claimSlot` makes
   * leaderless ticking safe: every instance may try on every tick but only one wins each time slot (DB clock).
   */
  async deliver(matchId: string, opts: { claimSlot?: boolean; force?: ForcedEvent } = {}): Promise<DeliveredBall | null> {
    const interval = this.cfg.sim.intervalMs;
    const retain = this.cfg.retainGames;
    const out = await this.db.tx(async (q) => {
      const { rows } = await q.query<MatchRow & { now_ms: number }>(
        `select id, title, mode, status, format, overs_per_innings, game_no, last_seq, last_tick_slot, sim_state, summary, updated_at,
                (extract(epoch from clock_timestamp()) * 1000)::float8 as now_ms
           from matches where id = $1 for update`,
        [matchId],
      );
      const m = rows[0];
      if (!m) throw new NotFoundError(`Match ${matchId} not found`);
      // last_tick_slot holds the start time (ms) of the last claimed slot, not a slot index: changing SIM_INTERVAL_MS must not strand the clock.
      const slotStart = Math.floor(m.now_ms / interval) * interval;
      if (opts.claimSlot && !(slotStart > m.last_tick_slot)) return null;

      const before: SimState = m.sim_state ?? newGame(matchId, m.game_no + 1, m.overs_per_innings);
      const step = nextDelivery(before, opts.force);
      const d = step.delivery;
      const seq = m.last_seq + 1;
      const ball: Ball = {
        type: 'ball',
        matchId,
        seq,
        ts: Math.round(m.now_ms),
        commentary: templateCommentary({ ...d, seq }, step.meta),
        commentarySource: 'template',
        ...d,
      };
      await insertBall(q, ball);

      let after = step.state;
      const newGameStarted = d.game !== m.game_no;
      let title = m.title;
      // A title set by the admin is kept; the generated "A vs B" title follows the fixture.
      const generatedTitle = !m.summary || m.title === fixtureTitle(m.summary.home, m.summary.away);
      if (newGameStarted && generatedTitle) title = fixtureTitle(before.home, before.away);
      if (d.matchEnd) {
        await q.query(`update games set status = 'completed', result = $3, last_seq = $4, ended_at = now() where match_id = $1 and game_no = $2`, [
          matchId,
          d.game,
          d.result,
          seq,
        ]);
        after = newGame(matchId, d.game + 1, m.overs_per_innings);
        await q.query('insert into games (match_id, game_no, home, away, first_seq) values ($1, $2, $3, $4, $5) on conflict do nothing', [
          matchId,
          after.game,
          after.home,
          after.away,
          seq + 1,
        ]);
        await q.query('delete from balls where match_id = $1 and game_no < $2', [matchId, after.game - (retain - 1)]);
      }
      const summary: MatchLiveSummary = {
        game: d.game,
        home: before.home,
        away: before.away,
        battingTeam: d.battingTeam,
        innings: d.innings,
        score: d.score,
        target: d.target,
        result: d.result,
      };
      await q.query(
        `update matches set last_seq = $2, sim_state = $3::jsonb, game_no = $4, summary = $5::jsonb, title = $6,
                last_tick_slot = case when $7 then $8::float8 else last_tick_slot end, updated_at = now(), status = 'live'
          where id = $1`,
        [matchId, seq, JSON.stringify(after), d.game, JSON.stringify(summary), title, !!opts.claimSlot, slotStart],
      );
      const delivered: DeliveredBall = { ball, meta: step.meta, before, after, gameEnded: d.matchEnd, newGame: newGameStarted };
      return delivered;
    });
    if (!out) return null;

    // Everything below happens after COMMIT: the ball is durable before anyone hears about it. A bus failure is only
    // logged: the ball exists, other instances repair from the database, and the listeners (scoring...) must still run.
    await this.publishSafely(matchId, out.ball);
    if (out.gameEnded) {
      await this.publishSafely(matchId, { type: 'status', matchId, status: 'live', game: out.ball.game, result: out.ball.result, ts: out.ball.ts });
    }
    for (const l of this.listeners) {
      try {
        const r = l(out);
        if (r && typeof (r as Promise<void>).catch === 'function') (r as Promise<void>).catch((err: Error) => this.log.error({ err: err.message }, 'ball listener failed'));
      } catch (err) {
        this.log.error({ err: (err as Error).message }, 'ball listener failed');
      }
    }
    return out;
  }

  private async publishSafely(matchId: string, f: ServerEvent): Promise<void> {
    try {
      await this.publish(matchId, f);
    } catch (err) {
      this.log.error({ err: (err as Error).message, matchId, type: f.type }, 'bus publish failed after commit');
    }
  }

  /** Admin: abandon the current game and start the next fixture straight away. */
  async restartGame(matchId: string): Promise<void> {
    await this.db.tx(async (q) => {
      const { rows } = await q.query<MatchRow>('select id, game_no, overs_per_innings, sim_state from matches where id = $1 for update', [matchId]);
      const m = rows[0];
      if (!m) throw new NotFoundError(`Match ${matchId} not found`);
      const current = m.sim_state?.game ?? m.game_no;
      const next = newGame(matchId, current + 1, m.overs_per_innings);
      await q.query("update games set status = 'abandoned', ended_at = now() where match_id = $1 and game_no = $2 and status = 'live'", [matchId, current]);
      const { rows: lastRows } = await q.query<{ last_seq: number }>('select last_seq from matches where id = $1', [matchId]);
      await q.query('insert into games (match_id, game_no, home, away, first_seq) values ($1, $2, $3, $4, $5) on conflict do nothing', [
        matchId,
        next.game,
        next.home,
        next.away,
        (lastRows[0]?.last_seq ?? 0) + 1,
      ]);
      await q.query('update matches set sim_state = $2::jsonb, updated_at = now() where id = $1', [matchId, JSON.stringify(next)]);
      await q.query('delete from balls where match_id = $1 and game_no < $2', [matchId, next.game - (this.cfg.retainGames - 1)]);
    });
  }
}
