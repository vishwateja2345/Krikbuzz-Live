import type { AskIntent, Ball } from '../../../shared/types';
import type { GameState } from '../../../shared/scoreboard';
import type { Roster } from './entities';

export type Phase = 'not_started' | 'first_innings' | 'innings_break' | 'second_innings' | 'completed';

export type RefusalReason =
  | 'future'
  | 'other_match'
  | 'career'
  | 'no_data'
  | 'opinion'
  | 'rules'
  | 'personal'
  | 'injection'
  | 'gibberish'
  | 'unknown_player'
  | 'unknown_team'
  | 'ambiguous_player'
  | 'missing_player'
  | 'unsupported'
  | 'llm_declined';

export type Metric = 'fours' | 'sixes' | 'wides' | 'noballs' | 'byes' | 'legbyes';

/** What a question was understood to ask for. Entities are already resolved against this game's roster. */
export interface PlanParams {
  /** Canonical roster names. */
  players?: string[];
  /** Team code. */
  team?: string;
  innings?: 1 | 2;
  /** Over number as fans say it (1 = the first over), or a keyword. */
  over?: number | 'last' | 'current';
  n?: number;
  /** A delivery by cricket notation, e.g. "5.3". */
  ball?: string;
  metric?: Metric;
  /** boundaries: who hit the most. best_over / partnership / dismissal variants. */
  mode?: 'most' | 'least' | 'best' | 'current' | 'last' | 'all' | 'pair' | 'first';
  /** Team qualifiers: the batting side (default) or the side that bowled (conceded / took). */
  side?: 'bat' | 'bowl';
  role?: 'bat' | 'bowl';
  focus?: 'result' | 'target' | 'need' | 'left';
  threshold?: number;
  /** top_bowler / top_scorer ranked by a rate instead of wickets or runs. */
  rankBy?: 'economy' | 'strike_rate' | 'runs_conceded';
  group?: 'yet_to_bat';
}

export interface Plan {
  intent: AskIntent;
  params: PlanParams;
  plannedBy: 'rules' | 'llm';
  reason?: RefusalReason;
  /** A name from the question that is safe to show back (letters only). */
  name?: string;
  candidates?: string[];
}

export type ParseOutcome =
  | { kind: 'plan'; plan: Plan }
  | { kind: 'refuse'; reason: RefusalReason; name?: string; candidates?: string[] }
  | { kind: 'unknown' };

/** Everything the tools know about the game that is being asked about. */
export interface GameCtx {
  matchId: string;
  game: number;
  oversPerInnings: number;
  balls: Ball[];
  state: GameState;
  lastSeq: number;
  /** Team codes of this game: batting order once the game has started, otherwise [home, away]. */
  teams: string[];
  phase: Phase;
  roster: Roster;
  byInnings: Map<number, Ball[]>;
}

export interface TeamRef {
  code: string;
  name: string;
}

export interface Scope {
  innings: number | null;
  team: string | null;
  teamName: string | null;
  side: 'bat' | 'bowl';
}

export interface InningsLine {
  innings: number;
  team: string;
  teamName: string;
  runs: number;
  wickets: number;
  overs: string;
  legalBalls: number;
  runRate: number;
  finished: boolean;
}

export interface ChaseFacts {
  team: string;
  teamName: string;
  target: number;
  runsNeeded: number;
  ballsLeft: number;
  oversLeft: string;
  requiredRate: number | null;
  /** The second innings has not started: the numbers describe the whole chase. */
  notStarted: boolean;
}

export interface BatterEntry {
  rank: number;
  name: string;
  team: string;
  teamName: string;
  innings: number;
  runs: number;
  balls: number;
  fours: number;
  sixes: number;
  strikeRate: number;
  out: boolean;
  howOut: string | null;
  /** At the crease, dismissed, not out when the innings ended, or never came in. */
  status: 'batting' | 'out' | 'not_out' | 'yet_to_bat' | 'did_not_bat';
}

export interface BowlerEntry {
  rank: number;
  name: string;
  team: string;
  teamName: string;
  innings: number;
  bowled: boolean;
  overs: string;
  legalBalls: number;
  maidens: number;
  runs: number;
  wickets: number;
  economy: number;
  dots: number;
  wides: number;
  noBalls: number;
}

export interface OverEntry {
  innings: number;
  team: string;
  teamName: string;
  /** 1 = the first over. */
  over: number;
  runs: number;
  wickets: number;
  legalBalls: number;
  bowler: string;
  complete: boolean;
  closed: boolean;
}

export interface BallEntry {
  /** Cricket notation such as "4.3". */
  ball: string;
  innings: number;
  bowler: string;
  batter: string;
  runs: number;
  extras: number;
  extraType: string | null;
  total: number;
  isFour: boolean;
  isSix: boolean;
  wicket: { player: string; kind: string; fielder: string | null } | null;
  scoreAfter: string;
}

export interface DismissalEntry {
  innings: number;
  team: string;
  teamName: string;
  player: string;
  kind: string;
  bowler: string | null;
  fielder: string | null;
  runs: number;
  balls: number;
  atScore: string;
  over: string;
}

export interface FowEntry {
  wicket: number;
  runs: number;
  player: string;
  over: string;
}

export interface BoundaryTeamEntry {
  team: string;
  teamName: string;
  fours: number;
  sixes: number;
}

export interface ExtrasTeamEntry {
  team: string;
  teamName: string;
  total: number;
  wides: number;
  noBalls: number;
  byes: number;
  legByes: number;
}

export type Facts =
  | { kind: 'run_rate'; phase: Phase; lines: InningsLine[]; chase: ChaseFacts | null }
  | { kind: 'required_rate'; phase: Phase; lines: InningsLine[]; chase: ChaseFacts | null; result: string | null }
  | { kind: 'no_balls'; teams: TeamRef[] }
  | { kind: 'innings_not_started'; innings: number; teamName: string | null }
  | { kind: 'score'; label: 'score' | 'total'; phase: Phase; lines: InningsLine[]; chase: ChaseFacts | null; result: string | null; focusTeamName: string | null }
  | { kind: 'top_scorer'; scope: Scope; leaders: BatterEntry[]; tie: boolean; others: number; n: number; maxRuns: number; threshold: number | null; reached: BatterEntry[]; reachedOthers: number }
  | { kind: 'top_bowler'; scope: Scope; leaders: BowlerEntry[]; tie: boolean; others: number; n: number; maxWickets: number }
  | {
      kind: 'rate_leaders';
      metric: 'economy' | 'strike_rate' | 'runs_conceded';
      best: boolean;
      scope: Scope;
      /** Overs bowled or balls faced needed to be ranked, so one lucky ball does not top the list (0: everyone who bowled). */
      minimum: number;
      value: number;
      leaders: Array<{ name: string; teamName: string; value: number; runs: number; volume: string }>;
      others: number;
    }
  | { kind: 'batter_stats'; players: BatterEntry[]; bowling: BowlerEntry[] }
  | { kind: 'bowler_stats'; players: BowlerEntry[]; batting: BatterEntry[] }
  | { kind: 'wickets'; side: 'bat' | 'bowl'; lines: Array<{ innings: number; team: string; teamName: string; wickets: number; inHand: number; finished: boolean }> }
  | { kind: 'fall_of_wickets'; innings: Array<{ innings: number; team: string; teamName: string; wickets: number; fow: FowEntry[] }> }
  | {
      kind: 'boundaries';
      metric: 'fours' | 'sixes' | 'both';
      scope: Scope;
      fours: number;
      sixes: number;
      byTeam: BoundaryTeamEntry[];
      player: { name: string; team: string; teamName: string; role: 'bat' | 'bowl'; fours: number; sixes: number } | null;
      most: { entries: Array<{ name: string; team: string; teamName: string; count: number }>; others: number; count: number } | null;
      /** "who hit the last six": the latest matching boundary, when that is what was asked. */
      lastQuery: boolean;
      last: { ball: string; kind: 'four' | 'six'; batter: string; bowler: string; innings: number; teamName: string } | null;
    }
  | {
      kind: 'extras';
      metric: Metric | 'all';
      scope: Scope;
      total: number;
      wides: number;
      wideBalls: number;
      noBalls: number;
      byes: number;
      legByes: number;
      byTeam: ExtrasTeamEntry[];
      bowler: { name: string; team: string; teamName: string; wides: number; wideBalls: number; noBalls: number } | null;
    }
  | { kind: 'over_runs'; selector: 'last' | 'current' | 'number'; entries: OverEntry[]; missing: { over: number; innings: number | null } | null; requested: number }
  | { kind: 'best_over'; mode: 'most' | 'least'; scope: Scope; entries: OverEntry[]; tieCount: number; runs: number }
  | { kind: 'last_balls'; n: number; notation: string | null; balls: BallEntry[] }
  | {
      kind: 'current_batters';
      innings: number;
      team: string;
      teamName: string;
      finished: boolean;
      striker: BatterEntry | null;
      nonStriker: BatterEntry | null;
    }
  | { kind: 'current_bowler'; innings: number; team: string; teamName: string; finished: boolean; overJustEnded: boolean; bowler: BowlerEntry | null }
  | {
      kind: 'partnership';
      mode: 'current' | 'best' | 'pair' | 'first';
      innings: number;
      team: string;
      teamName: string;
      finished: boolean;
      runs: number;
      balls: number;
      batters: string[];
      wicket: number | null;
      /** pair mode: the named batters did bat together. */
      found: boolean;
    }
  | {
      kind: 'match_status';
      focus: PlanParams['focus'] | null;
      phase: Phase;
      lines: InningsLine[];
      chase: ChaseFacts | null;
      result: string | null;
      /** Legal balls left in the innings that is being played. */
      ballsLeft: number | null;
      oversLeft: string | null;
      inningsInPlay: number | null;
    }
  | {
      kind: 'dot_balls';
      scope: Scope;
      dots: number;
      legalBalls: number;
      percent: number;
      byTeam: Array<{ team: string; teamName: string; dots: number; legalBalls: number }>;
      player: { name: string; team: string; teamName: string; role: 'bat' | 'bowl'; dots: number; legalBalls: number } | null;
    }
  | {
      kind: 'powerplay';
      scope: Scope;
      overs: number;
      lines: Array<{ innings: number; team: string; teamName: string; runs: number; wickets: number; legalBalls: number; overs: string; complete: boolean }>;
    }
  | { kind: 'dismissal'; mode: 'player' | 'last' | 'all'; scope: Scope; entries: DismissalEntry[]; player: BatterEntry | null; none: boolean }
  | { kind: 'players'; group: 'all' | 'yet_to_bat'; teams: Array<{ code: string; name: string; players: string[] }> }
  | { kind: 'refusal'; reason: RefusalReason; name: string | null; candidates: string[]; examples: string[] };

export type FactsKind = Facts['kind'];
