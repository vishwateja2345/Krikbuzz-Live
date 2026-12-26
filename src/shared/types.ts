// Types shared by the server and the web client. Pure data - no runtime imports.

export type Bucket = '0-5' | '6-10' | '11+';
export type ExtraType = 'wide' | 'noball' | 'bye' | 'legbye';
export type DismissalKind = 'bowled' | 'caught' | 'lbw' | 'stumped' | 'runout' | 'hitwicket' | 'caught_bowled';
export type CommentarySource = 'template' | 'llm';
export type Role = 'fan' | 'admin';

export interface Dismissal {
  kind: DismissalKind;
  playerOut: string;
  /** Catcher, wicket-keeper (stumped) or run-out fielder. */
  fielder: string | null;
  /** False for run outs: the bowler is not credited with the wicket. */
  bowlerCredited: boolean;
}

/** Team score immediately after a delivery. */
export interface ScoreSnap {
  runs: number;
  wickets: number;
  /** Legal deliveries only (wides and no-balls do not count). */
  legalBalls: number;
  /** Cricket notation, e.g. "16.2" = 16 overs and 2 balls. */
  overs: string;
  runRate: number;
}

/**
 * One delivery. `over` is 0-based (like Cricsheet): over 0 is the first over, and `${over}.${ball}`
 * is the usual cricket notation. `ball` is the legal-ball number the delivery belongs to (1..6),
 * so a wide bowled first in an over is 0.1 and the re-bowled delivery is also 0.1.
 */
export interface Ball {
  type: 'ball';
  matchId: string;
  /** Strictly increasing per match, never reset (not even when the demo loops to a new game). */
  seq: number;
  game: number;
  innings: number;
  over: number;
  ball: number;
  legal: boolean;
  battingTeam: string;
  bowlingTeam: string;
  batter: string;
  nonStriker: string;
  bowler: string;
  /** Runs off the bat. */
  runs: number;
  /** Extra runs (wide/no-ball penalty and any byes/leg-byes) added to the team total. */
  extras: number;
  extraType: ExtraType | null;
  /** runs + extras: what this delivery added to the team total. */
  total: number;
  isFour: boolean;
  isSix: boolean;
  wicket: boolean;
  dismissal: Dismissal | null;
  freeHit: boolean;
  shot: string | null;
  direction: string | null;
  delivery: string | null;
  score: ScoreSnap;
  /** Runs the chasing side needs to win (innings 2 only). */
  target: number | null;
  /** Who is at the crease once this delivery is complete (null when the innings is over). */
  crease: { striker: string | null; nonStriker: string | null };
  inningsEnd: boolean;
  matchEnd: boolean;
  result: string | null;
  commentary: string | null;
  commentarySource: CommentarySource | null;
  /** Epoch milliseconds when the delivery was recorded. */
  ts: number;
}

export interface TeamInfo {
  code: string;
  name: string;
  color: string;
}

export interface UserDTO {
  id: string;
  email: string;
  name: string;
  role: Role;
  createdAt: string;
}

export interface AuthResponse {
  token: string;
  user: UserDTO;
}

export type MatchStatus = 'live' | 'completed' | 'upcoming';

export interface MatchSummary {
  id: string;
  title: string;
  status: MatchStatus;
  mode: 'auto' | 'manual';
  format: string;
  oversPerInnings: number;
  game: number;
  teams: { home: TeamInfo; away: TeamInfo };
  battingTeam: string | null;
  innings: number;
  score: ScoreSnap | null;
  target: number | null;
  result: string | null;
  lastSeq: number;
  updatedAt: number;
  viewers: number;
}

export interface PredictionDTO {
  id: number;
  matchId: string;
  game: number;
  innings: number;
  over: number;
  bucket: Bucket;
  status: 'pending' | 'scored' | 'void';
  points: number;
  actualRuns: number | null;
  actualBucket: Bucket | null;
  createdAt: string;
}

export interface LeaderboardEntry {
  rank: number;
  userId: string;
  name: string;
  points: number;
  correct: number;
  near: number;
  scored: number;
}

export interface ChatMessageDTO {
  id: number;
  matchId: string;
  userId: string;
  name: string;
  text: string;
  ts: number;
}

/** Published when an over finishes (and again when its predictions have been scored). */
export interface OverResult {
  matchId: string;
  game: number;
  innings: number;
  over: number;
  runs: number;
  wickets: number;
  legalBalls: number;
  complete: boolean;
  bucket: Bucket;
  bowler: string;
  ts: number;
}

export interface InningsSummaryDTO {
  matchId: string;
  game: number;
  innings: number;
  battingTeam: string;
  score: string;
  headline: string;
  /** Exactly three highlights. */
  highlights: string[];
  source: 'llm' | 'template';
  ts: number;
}

/** The last closed overs of the current innings in three lines. Over numbers count from 1. `points` is empty when no over has closed yet. */
export interface CatchUpDTO {
  game: number;
  innings: number;
  fromOver: number;
  toOver: number;
  battingTeam: string;
  /** Score at the end of `toOver`, such as "98/3 (12.0 ov)". */
  score: string;
  headline: string;
  /** Exactly three points, or none when not ready. */
  points: string[];
  source: 'llm' | 'template';
  /** Sequence number of the last ball of `toOver`. */
  lastSeq: number;
}

export interface PredictionWindow {
  innings: number;
  over: number;
}

/** Everything the server pushes over the WebSocket. Ball frames are the same objects the REST API returns. */
export type ServerEvent =
  | Ball
  | { type: 'commentary'; matchId: string; seq: number; text: string; source: CommentarySource }
  | { type: 'chat'; matchId: string; message: ChatMessageDTO }
  | { type: 'over'; matchId: string; over: OverResult; prediction: PredictionWindow | null }
  | { type: 'leaderboard'; matchId: string; leaderboard: LeaderboardEntry[]; scoredOver: { game: number; innings: number; over: number } | null }
  | { type: 'prediction_result'; matchId: string; prediction: PredictionDTO; rank: number | null }
  | { type: 'innings_summary'; matchId: string; summary: InningsSummaryDTO }
  | { type: 'status'; matchId: string; status: MatchStatus; game: number; result: string | null; ts: number }
  /** Sockets connected to the instance that sent it. Not part of the ball sequence: it is never replayed or queued. */
  | { type: 'viewers'; matchId: string; viewers: number }
  | { type: 'resync'; matchId: string; reason: string; lastSeq: number };

export type AskIntent =
  | 'score'
  | 'top_scorer'
  | 'top_bowler'
  | 'batter_stats'
  | 'bowler_stats'
  | 'team_total'
  | 'run_rate'
  | 'required_rate'
  | 'wickets'
  | 'fall_of_wickets'
  | 'boundaries'
  | 'extras'
  | 'over_runs'
  | 'best_over'
  | 'last_balls'
  | 'current_batters'
  | 'current_bowler'
  | 'partnership'
  | 'match_status'
  | 'dot_balls'
  | 'powerplay'
  | 'dismissal'
  | 'players'
  | 'unanswerable';

export interface AskResponse {
  answer: string;
  intent: AskIntent;
  refused: boolean;
  /** True when every number in the answer was checked against facts computed from the stored balls. */
  grounded: boolean;
  /** Highest ball sequence number that the answer is based on. */
  asOfSeq: number;
  /** How the question was understood: deterministic rules or the LLM planner. */
  plannedBy: 'rules' | 'llm' | 'none';
  /** Whether an LLM phrased the final sentence (it can never supply facts). */
  phrasedBy: 'template' | 'llm';
  facts?: Record<string, unknown>;
}
