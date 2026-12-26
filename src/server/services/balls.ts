import type { Queryable } from '../db';
import type { Ball, Dismissal, ExtraType, ScoreSnap } from '../../shared/types';

export interface BallRow {
  match_id: string;
  seq: number;
  game_no: number;
  innings: number;
  over_no: number;
  ball_no: number;
  legal: boolean;
  batting_team: string;
  bowling_team: string;
  batter: string;
  non_striker: string;
  bowler: string;
  runs: number;
  extras: number;
  extra_type: ExtraType | null;
  total: number;
  is_four: boolean;
  is_six: boolean;
  wicket: boolean;
  dismissal: Dismissal | null;
  free_hit: boolean;
  shot: string | null;
  direction: string | null;
  delivery: string | null;
  score: ScoreSnap;
  target: number | null;
  crease: { striker: string | null; nonStriker: string | null };
  innings_end: boolean;
  match_end: boolean;
  result: string | null;
  commentary: string | null;
  commentary_source: 'template' | 'llm' | null;
  ts: number;
}

export const BALL_COLUMNS = `match_id, seq, game_no, innings, over_no, ball_no, legal, batting_team, bowling_team, batter, non_striker, bowler,
  runs, extras, extra_type, total, is_four, is_six, wicket, dismissal, free_hit, shot, direction, delivery, score, target, crease,
  innings_end, match_end, result, commentary, commentary_source, ts`;

export function rowToBall(r: BallRow): Ball {
  return {
    type: 'ball',
    matchId: r.match_id,
    seq: r.seq,
    game: r.game_no,
    innings: r.innings,
    over: r.over_no,
    ball: r.ball_no,
    legal: r.legal,
    battingTeam: r.batting_team,
    bowlingTeam: r.bowling_team,
    batter: r.batter,
    nonStriker: r.non_striker,
    bowler: r.bowler,
    runs: r.runs,
    extras: r.extras,
    extraType: r.extra_type,
    total: r.total,
    isFour: r.is_four,
    isSix: r.is_six,
    wicket: r.wicket,
    dismissal: r.dismissal,
    freeHit: r.free_hit,
    shot: r.shot,
    direction: r.direction,
    delivery: r.delivery,
    score: r.score,
    target: r.target,
    crease: r.crease,
    inningsEnd: r.innings_end,
    matchEnd: r.match_end,
    result: r.result,
    commentary: r.commentary,
    commentarySource: r.commentary_source,
    ts: r.ts,
  };
}

export async function insertBall(q: Queryable, b: Ball): Promise<void> {
  await q.query(
    `insert into balls (${BALL_COLUMNS}) values
     ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20::jsonb,$21,$22,$23,$24,$25::jsonb,$26,$27::jsonb,$28,$29,$30,$31,$32,$33)`,
    [
      b.matchId,
      b.seq,
      b.game,
      b.innings,
      b.over,
      b.ball,
      b.legal,
      b.battingTeam,
      b.bowlingTeam,
      b.batter,
      b.nonStriker,
      b.bowler,
      b.runs,
      b.extras,
      b.extraType,
      b.total,
      b.isFour,
      b.isSix,
      b.wicket,
      b.dismissal ? JSON.stringify(b.dismissal) : null,
      b.freeHit,
      b.shot,
      b.direction,
      b.delivery,
      JSON.stringify(b.score),
      b.target,
      JSON.stringify(b.crease),
      b.inningsEnd,
      b.matchEnd,
      b.result,
      b.commentary,
      b.commentarySource,
      b.ts,
    ],
  );
}

/** Every ball with seq > since, oldest first. Asks for limit+1 callers can detect truncation. */
export async function ballsSince(q: Queryable, matchId: string, since: number, limit: number): Promise<Ball[]> {
  const { rows } = await q.query<BallRow>(
    `select ${BALL_COLUMNS} from balls where match_id = $1 and seq > $2 order by seq asc limit $3`,
    [matchId, since, limit],
  );
  return rows.map(rowToBall);
}

export async function ballsOfGame(q: Queryable, matchId: string, game: number): Promise<Ball[]> {
  const { rows } = await q.query<BallRow>(
    `select ${BALL_COLUMNS} from balls where match_id = $1 and game_no = $2 order by seq asc`,
    [matchId, game],
  );
  return rows.map(rowToBall);
}

export async function latestBalls(q: Queryable, matchId: string, limit: number): Promise<Ball[]> {
  const { rows } = await q.query<BallRow>(
    `select ${BALL_COLUMNS} from balls where match_id = $1 order by seq desc limit $2`,
    [matchId, limit],
  );
  return rows.map(rowToBall).reverse();
}

export async function updateCommentary(q: Queryable, matchId: string, items: Array<{ seq: number; text: string }>): Promise<void> {
  if (items.length === 0) return;
  await q.query(
    `update balls b set commentary = v.text, commentary_source = 'llm'
       from (select unnest($2::int[]) as seq, unnest($3::text[]) as text) v
      where b.match_id = $1 and b.seq = v.seq`,
    [matchId, items.map((i) => i.seq), items.map((i) => i.text)],
  );
}
