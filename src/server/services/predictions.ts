import type { Bucket, LeaderboardEntry, OverResult, PredictionDTO } from '../../shared/types';
import { bucketOf, isBucket } from '../../shared/cricket';
import type { Db } from '../db';
import type { Logger } from '../logger';
import { conflict, notFound, unprocessable } from '../errors';
import { isOverStarted, nextOpenOver, type SimState } from '../sim/engine';
import type { MatchService } from './matches';

interface PredictionRow {
  id: number;
  match_id: string;
  game_no: number;
  innings: number;
  over_no: number;
  bucket: Bucket;
  status: 'pending' | 'scored' | 'void';
  points: number;
  actual_runs: number | null;
  actual_bucket: Bucket | null;
  created_at: Date;
}

const toDTO = (r: PredictionRow): PredictionDTO => ({
  id: r.id,
  matchId: r.match_id,
  game: r.game_no,
  innings: r.innings,
  over: r.over_no,
  bucket: r.bucket,
  status: r.status,
  points: r.points,
  actualRuns: r.actual_runs,
  actualBucket: r.actual_bucket,
  createdAt: new Date(r.created_at).toISOString(),
});

const COLS = 'id, match_id, game_no, innings, over_no, bucket, status, points, actual_runs, actual_bucket, created_at';

interface EntryRow {
  user_id: string;
  name: string;
  points: number;
  correct: number;
  near: number;
  scored: number;
  rank: number;
}

const toEntry = (r: EntryRow): LeaderboardEntry => ({
  rank: r.rank,
  userId: r.user_id,
  name: r.name,
  points: r.points,
  correct: r.correct,
  near: r.near,
  scored: r.scored,
});

const LEADERBOARD_TTL_MS = 750;

/** One leaderboard read, shared by callers while it is in flight and for LEADERBOARD_TTL_MS after it finishes. */
class LeaderboardRead {
  private doneAt = 0;
  private count = -1;

  constructor(
    readonly fetched: number,
    readonly read: Promise<LeaderboardEntry[]>,
  ) {}

  finish(count: number): void {
    this.count = count;
    this.doneAt = Date.now();
  }

  /** It must hold enough rows, or the whole board (it came back shorter than it asked for). */
  reusableFor(want: number): boolean {
    if (this.count < 0) return this.fetched >= want;
    return Date.now() - this.doneAt < LEADERBOARD_TTL_MS && (this.fetched >= want || this.count < this.fetched);
  }
}

export interface ScoredOver {
  over: OverResult;
  scored: Array<{ userId: string; prediction: PredictionDTO }>;
}

export class PredictionService {
  private lbCache = new Map<string, LeaderboardRead>();

  constructor(
    private readonly db: Db,
    private readonly matches: MatchService,
    private readonly log: Logger,
  ) {}

  /**
   * One prediction per fan per over, accepted only while the over has not started. The match row is read with
   * FOR SHARE, so a ball being written for that over (FOR UPDATE) and a prediction for it can never interleave.
   */
  async create(userId: string, matchId: string, input: { innings: number; over: number; bucket: string }): Promise<PredictionDTO> {
    if (!isBucket(input.bucket)) throw unprocessable('bucket must be one of 0-5, 6-10 or 11+', 'invalid_bucket');
    return this.db.tx(async (q) => {
      const { rows } = await q.query<{ sim_state: SimState | null; overs_per_innings: number }>(
        'select sim_state, overs_per_innings from matches where id = $1 for share',
        [matchId],
      );
      const m = rows[0];
      if (!m) throw notFound(`Match ${matchId} not found`, 'match_not_found');
      const s = m.sim_state;
      if (!s) throw conflict('This match has no active game yet', 'no_active_game');
      if (!Number.isInteger(input.innings) || input.innings < 1 || input.innings > 2) throw unprocessable('innings must be 1 or 2', 'invalid_innings');
      if (!Number.isInteger(input.over) || input.over < 0 || input.over >= m.overs_per_innings) {
        throw unprocessable(`over must be a whole number between 0 and ${m.overs_per_innings - 1} (0 is the first over)`, 'invalid_over');
      }
      if (isOverStarted(s, input.innings, input.over)) {
        const open = nextOpenOver(s);
        throw conflict(`Predictions for innings ${input.innings}, over ${input.over} are locked: the over has already started`, 'over_locked', {
          nextOpen: open,
        });
      }
      const ins = await q.query<PredictionRow>(
        `insert into predictions (match_id, game_no, innings, over_no, user_id, bucket) values ($1, $2, $3, $4, $5, $6)
         on conflict (match_id, game_no, innings, over_no, user_id) do nothing returning ${COLS}`,
        [matchId, s.game, input.innings, input.over, userId, input.bucket],
      );
      const row = ins.rows[0];
      if (!row) {
        throw conflict(`You have already predicted innings ${input.innings}, over ${input.over}`, 'already_predicted');
      }
      await q.query(
        'insert into leaderboard (match_id, user_id) values ($1, $2) on conflict (match_id, user_id) do nothing',
        [matchId, userId],
      );
      return toDTO(row);
    });
  }

  async mine(userId: string, matchId: string, limit = 30): Promise<PredictionDTO[]> {
    const { rows } = await this.db.query<PredictionRow>(
      `select ${COLS} from predictions where match_id = $1 and user_id = $2 order by id desc limit $3`,
      [matchId, userId, limit],
    );
    return rows.map(toDTO);
  }

  /** The caller's prediction for a specific over of the current game, if any. */
  async forOver(userId: string, matchId: string, game: number, innings: number, over: number): Promise<PredictionDTO | null> {
    const { rows } = await this.db.query<PredictionRow>(
      `select ${COLS} from predictions where match_id = $1 and game_no = $2 and innings = $3 and over_no = $4 and user_id = $5`,
      [matchId, game, innings, over, userId],
    );
    return rows[0] ? toDTO(rows[0]) : null;
  }

  /**
   * Scores every pending prediction for a finished over in one set-based statement (and updates the leaderboard in
   * the same transaction). Idempotent: only `pending` rows are touched, so crashes and retries are harmless.
   */
  async scoreOver(matchId: string, game: number, innings: number, over: number): Promise<ScoredOver | null> {
    const agg = await this.db.query<{ legal: number; runs: number; wickets: number; bowler: string | null }>(
      `select count(*) filter (where legal)::int as legal, coalesce(sum(total), 0)::int as runs,
              count(*) filter (where wicket)::int as wickets, (array_agg(bowler order by seq))[1] as bowler
         from balls where match_id = $1 and game_no = $2 and innings = $3 and over_no = $4`,
      [matchId, game, innings, over],
    );
    const a = agg.rows[0]!;
    if (a.legal < 6) return null;
    const bucket = bucketOf(a.runs);
    const { rows } = await this.db.query<PredictionRow & { user_id: string }>(
      `with scored as (
         update predictions set status = 'scored',
                points = case when bucket = $5 then 10
                               when abs((case bucket when '0-5' then 0 when '6-10' then 1 else 2 end) - (case $5::text when '0-5' then 0 when '6-10' then 1 else 2 end)) = 1 then 3
                               else 0 end,
                actual_runs = $6, actual_bucket = $5, scored_at = now()
          where match_id = $1 and game_no = $2 and innings = $3 and over_no = $4 and status = 'pending'
          returning ${COLS}, user_id
       ), lb as (
         -- ordered by user_id so concurrent scorers lock leaderboard rows in the same order (no deadlock)
         insert into leaderboard (match_id, user_id, points, correct, near, scored)
         select $1, user_id, points, (points = 10)::int, (points = 3)::int, 1 from scored order by user_id
         on conflict (match_id, user_id) do update set
           points = leaderboard.points + excluded.points,
           correct = leaderboard.correct + excluded.correct,
           near = leaderboard.near + excluded.near,
           scored = leaderboard.scored + excluded.scored,
           updated_at = now()
         returning user_id
       )
       select s.* from scored s`,
      [matchId, game, innings, over, bucket, a.runs],
    );
    if (rows.length > 0) this.lbCache.delete(matchId);
    return {
      over: {
        matchId,
        game,
        innings,
        over,
        runs: a.runs,
        wickets: a.wickets,
        legalBalls: a.legal,
        complete: true,
        bucket,
        bowler: a.bowler ?? '',
        ts: Date.now(),
      },
      scored: rows.map((r) => ({ userId: r.user_id, prediction: toDTO(r) })),
    };
  }

  /** Predictions for overs that will never be completed (innings ended early, game finished) are voided, not scored. */
  async voidOvers(matchId: string, game: number, filter: { innings?: number; fromOver?: number }): Promise<number> {
    const params: unknown[] = [matchId, game];
    let where = 'match_id = $1 and game_no = $2 and status = \'pending\'';
    if (filter.innings !== undefined) {
      params.push(filter.innings);
      where += ` and innings = $${params.length}`;
    }
    if (filter.fromOver !== undefined) {
      params.push(filter.fromOver);
      where += ` and over_no >= $${params.length}`;
    }
    const res = await this.db.query(`update predictions set status = 'void', scored_at = now() where ${where}`, params);
    return res.rowCount;
  }

  /**
   * Crash recovery: finds pending predictions whose over finished but was never scored (e.g. the instance that wrote
   * the last ball died before scoring) and settles them. Cheap enough to run every few seconds.
   */
  async reconcile(matchId: string): Promise<ScoredOver[]> {
    const row = await this.matches.getRow(matchId);
    const state = row?.sim_state;
    if (!state) return [];
    const { rows } = await this.db.query<{ game_no: number; innings: number; over_no: number }>(
      `select distinct game_no, innings, over_no from predictions where match_id = $1 and status = 'pending' order by game_no, innings, over_no`,
      [matchId],
    );
    const out: ScoredOver[] = [];
    for (const g of rows) {
      if (g.game_no > state.game) continue;
      const scored = await this.scoreOver(matchId, g.game_no, g.innings, g.over_no);
      if (scored) {
        out.push(scored);
        continue;
      }
      // Not completable: void it only when it is strictly in the past (an over still in progress must be left alone).
      const inProgress = state.innings === g.innings && g.over_no === Math.floor(state.legalBalls / 6) && state.bowlerLocked;
      const past = g.game_no < state.game || (isOverStarted(state, g.innings, g.over_no) && !inProgress);
      if (past) await this.voidOvers(matchId, g.game_no, { innings: g.innings, fromOver: g.over_no });
    }
    return out;
  }

  async leaderboard(matchId: string, limit = 50): Promise<LeaderboardEntry[]> {
    const want = Number.isFinite(limit) && limit >= 1 ? Math.floor(limit) : 50;
    const cached = this.lbCache.get(matchId);
    if (cached?.reusableFor(want)) return (await cached.read).slice(0, want);
    const fetched = Math.max(want, 50);
    const entry = new LeaderboardRead(fetched, this.fetchLeaderboard(matchId, fetched));
    this.lbCache.set(matchId, entry);
    entry.read.then(
      (rows) => entry.finish(rows.length),
      () => {
        if (this.lbCache.get(matchId) === entry) this.lbCache.delete(matchId);
      },
    );
    return (await entry.read).slice(0, want);
  }

  private async fetchLeaderboard(matchId: string, fetched: number): Promise<LeaderboardEntry[]> {
    const { rows } = await this.db.query<EntryRow>(
      `with ranked as (
         select l.user_id, u.name, l.points, l.correct, l.near, l.scored, l.updated_at,
                rank() over (order by l.points desc, l.correct desc)::int as rank
           from leaderboard l join users u on u.id = l.user_id where l.match_id = $1
       ) select * from ranked order by rank, updated_at, name limit $2`,
      [matchId, fetched],
    );
    return rows.map(toEntry);
  }

  /**
   * One fan's row and rank without ranking the whole board. rank() is 1 + the rows strictly ahead (more points, or the
   * same points and more correct), so ties share a rank. Both counts are range scans on leaderboard_rank_idx2.
   */
  async rankOf(matchId: string, userId: string): Promise<LeaderboardEntry | null> {
    const { rows } = await this.db.query<EntryRow>(
      `select l.user_id, u.name, l.points, l.correct, l.near, l.scored,
              (1 + (select count(*) from leaderboard o where o.match_id = l.match_id and o.points > l.points)
                 + (select count(*) from leaderboard o where o.match_id = l.match_id and o.points = l.points and o.correct > l.correct))::int as rank
         from leaderboard l join users u on u.id = l.user_id where l.match_id = $1 and l.user_id = $2`,
      [matchId, userId],
    );
    return rows[0] ? toEntry(rows[0]) : null;
  }
}
