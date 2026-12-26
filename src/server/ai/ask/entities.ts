import type { Ball } from '../../../shared/types';
import { TEAMS, TEAM_BY_CODE } from '../../../shared/teams';
import { FAMOUS, FOREIGN_TEAM_WORDS, KNOWN, VOCAB } from './lexicon';
import { editDistance, isAlpha, normalizeText, typoBudget } from './normalize';

export interface RosterPlayer {
  name: string;
  team: string;
  tokens: string[];
}

export interface EntityScan {
  players: RosterPlayer[];
  /** A name that fits several players of this game (for example a first name that is another player's surname). */
  ambiguous: RosterPlayer[][];
  /** Team codes of this game that the question mentions. */
  teams: string[];
  /** Players and teams of this league who are not part of this game. */
  foreignPlayers: string[];
  foreignTeams: string[];
  /** Names (letters only) that look like people or teams outside this league. */
  unknownNames: string[];
  /** The question without the entity words, with typos in ordinary words repaired. */
  text: string;
}

const TEAM_ALIASES: Record<string, string[]> = { BLR: ['bangalore'], MUM: ['bombay'], CHE: ['madras'], KOL: ['calcutta'] };
const POSTPOSITIONS = new Set(['ka', 'ke', 'ki', 'ne', 'ko']);
const NAME_CUES = new Set(['of', 'for', 'about']);

const nameTokens = (name: string): string[] => normalizeText(name).split(' ').filter(Boolean);

const titleCase = (w: string): string => (w ? w[0]!.toUpperCase() + w.slice(1) : w);

function teamWords(code: string): string[] {
  const t = TEAM_BY_CODE[code];
  if (!t) return [];
  return [...nameTokens(t.name), ...(TEAM_ALIASES[code] ?? [])];
}

/** Every league player, by name token: used to tell "not in this game" from "never heard of". */
const LEAGUE_BY_TOKEN = new Map<string, string[]>();
for (const team of TEAMS) {
  for (const p of team.players) {
    for (const tok of nameTokens(p.name)) LEAGUE_BY_TOKEN.set(tok, [...(LEAGUE_BY_TOKEN.get(tok) ?? []), p.name]);
  }
}

/** Words that start with a capital letter, unless nearly the whole question does (Title Case / shouting). */
function capitalisedWords(raw: string): Set<string> {
  const words = raw.match(/\p{L}[\p{L}'\u2019-]*/gu) ?? [];
  const real = words.filter((w) => w.length >= 2);
  const caps = real.filter((w) => /^\p{Lu}/u.test(w));
  if (real.length >= 3 && caps.length / real.length >= 0.7) return new Set();
  // The first word is capitalised by habit, so it says nothing.
  return new Set(caps.slice(real[0] && caps[0] === real[0] ? 1 : 0).filter((w) => w.length >= 3).map((w) => normalizeText(w)));
}

export class Roster {
  readonly players: RosterPlayer[] = [];
  readonly teams: string[];
  private readonly byToken = new Map<string, number[]>();
  private readonly byFull = new Map<string, number>();
  private readonly distinctTokens: string[];
  private readonly teamWord = new Map<string, string>();
  private readonly foreignTeamWord = new Map<string, string>();

  constructor(teams: string[], balls: readonly Ball[] = []) {
    this.teams = teams.filter((c) => TEAM_BY_CODE[c]);
    for (const code of this.teams) {
      for (const p of TEAM_BY_CODE[code]!.players) this.addPlayer(p.name, code);
      for (const w of teamWords(code)) this.teamWord.set(w, code);
    }
    // Names that only exist in the stored balls (custom matches) still resolve.
    const seen = new Map<string, string>();
    for (const b of balls) {
      if (!seen.has(b.batter)) seen.set(b.batter, b.battingTeam);
      if (!seen.has(b.bowler)) seen.set(b.bowler, b.bowlingTeam);
    }
    for (const [name, team] of seen) if (!this.byFull.has(normalizeText(name))) this.addPlayer(name, team);
    for (const t of TEAMS) {
      if (this.teams.includes(t.code)) continue;
      for (const w of teamWords(t.code)) if (!this.teamWord.has(w)) this.foreignTeamWord.set(w, t.code);
    }
    this.distinctTokens = [...this.byToken.keys()];
  }

  private addPlayer(name: string, team: string): void {
    const tokens = nameTokens(name);
    const idx = this.players.length;
    this.players.push({ name, team, tokens });
    this.byFull.set(tokens.join(' '), idx);
    if (tokens.length === 2) this.byFull.set(`${tokens[1]} ${tokens[0]}`, idx);
    for (const tok of new Set(tokens)) this.byToken.set(tok, [...(this.byToken.get(tok) ?? []), idx]);
  }

  get(name: string): RosterPlayer | undefined {
    const idx = this.byFull.get(normalizeText(name));
    return idx === undefined ? undefined : this.players[idx];
  }

  /** Resolves a name given by the LLM planner: every word of it must belong to one player of this game. */
  resolveName(name: string): { player?: RosterPlayer; ambiguous?: RosterPlayer[]; unknown?: true } {
    const text = normalizeText(name);
    const exact = this.byFull.get(text);
    if (exact !== undefined) return { player: this.players[exact]! };
    const scan = this.scan(text.split(' ').filter(Boolean), '');
    const leftover = scan.text.split(' ').some((w) => w !== '' && !KNOWN.has(w));
    if (scan.ambiguous.length > 0) return { ambiguous: scan.ambiguous[0]! };
    if (scan.players.length === 1 && !leftover && scan.foreignPlayers.length === 0) return { player: scan.players[0]! };
    return { unknown: true };
  }

  resolveTeam(text: string): string | undefined {
    const upper = text.trim().toUpperCase();
    if (this.teams.includes(upper)) return upper;
    for (const tok of normalizeText(text).split(' ')) {
      const code = this.teamWord.get(tok);
      if (code) return code;
    }
    return undefined;
  }

  teamName(code: string): string {
    return TEAM_BY_CODE[code]?.name ?? code;
  }

  namesOf(team?: string): string[] {
    return this.players.filter((p) => !team || p.team === team).map((p) => p.name);
  }

  private fuzzy(t: string, budget: number): { kind: 'player'; idx: number[] } | { kind: 'team'; code: string } | { kind: 'vocab'; word: string } | null {
    let best = budget + 1;
    const people = new Set<number>();
    let team: string | null = null;
    let vocab = new Set<string>();
    for (const tok of this.distinctTokens) {
      const d = editDistance(t, tok, budget);
      if (d > budget) continue;
      if (d < best) {
        best = d;
        people.clear();
        team = null;
        vocab = new Set();
      }
      if (d === best) for (const i of this.byToken.get(tok)!) people.add(i);
    }
    for (const [w, code] of this.teamWord) {
      const d = editDistance(t, w, budget);
      if (d > budget || w.length < 5) continue;
      if (d < best) {
        best = d;
        people.clear();
        team = null;
        vocab = new Set();
      }
      if (d === best) team = code;
    }
    for (const w of VOCAB) {
      const d = editDistance(t, w, budget);
      if (d > budget) continue;
      if (d < best) {
        best = d;
        people.clear();
        team = null;
        vocab = new Set();
      }
      if (d === best) vocab.add(w);
    }
    if (best > budget) return null;
    if (people.size > 0) return { kind: 'player', idx: [...people] };
    if (team) return { kind: 'team', code: team };
    if (vocab.size === 1) return { kind: 'vocab', word: [...vocab][0]! };
    return null;
  }

  scan(tokens: string[], raw: string): EntityScan {
    const players: RosterPlayer[] = [];
    const ambiguous: RosterPlayer[][] = [];
    const teams: string[] = [];
    const foreignPlayers: string[] = [];
    const foreignTeams: string[] = [];
    const out: string[] = [];
    const unknown: Array<{ tok: string; pos: number }> = [];

    const addPlayer = (p: RosterPlayer): void => {
      if (!players.includes(p)) players.push(p);
    };
    const addTeam = (c: string): void => {
      if (!teams.includes(c)) teams.push(c);
    };
    const addForeignTeam = (c: string): void => {
      const n = this.teamName(c);
      if (!foreignTeams.includes(n)) foreignTeams.push(n);
    };

    for (let i = 0; i < tokens.length; i++) {
      const t = tokens[i]!;
      if (!isAlpha(t)) {
        out.push(t);
        continue;
      }
      const next = tokens[i + 1];
      if (next && isAlpha(next)) {
        const full = this.byFull.get(`${t} ${next}`);
        if (full !== undefined) {
          addPlayer(this.players[full]!);
          i++;
          continue;
        }
      }
      const exact = this.byToken.get(t);
      if (exact) {
        if (exact.length === 1) addPlayer(this.players[exact[0]!]!);
        else ambiguous.push(exact.map((k) => this.players[k]!));
        continue;
      }
      const code = this.teamWord.get(t);
      if (code) {
        addTeam(code);
        continue;
      }
      const foreignCode = this.foreignTeamWord.get(t);
      if (foreignCode) {
        addForeignTeam(foreignCode);
        continue;
      }
      const league = LEAGUE_BY_TOKEN.get(t);
      if (league && !KNOWN.has(t)) {
        if (!foreignPlayers.includes(league[0]!)) foreignPlayers.push(league[0]!);
        continue;
      }
      if (KNOWN.has(t)) {
        out.push(t);
        continue;
      }
      const budget = typoBudget(t.length);
      const hit = budget > 0 ? this.fuzzy(t, budget) : null;
      if (hit?.kind === 'player') {
        if (hit.idx.length === 1) addPlayer(this.players[hit.idx[0]!]!);
        else ambiguous.push(hit.idx.map((k) => this.players[k]!));
        continue;
      }
      if (hit?.kind === 'team') {
        addTeam(hit.code);
        continue;
      }
      if (hit?.kind === 'vocab') {
        out.push(hit.word);
        continue;
      }
      unknown.push({ tok: t, pos: i });
      out.push(t);
    }

    for (const m of raw.matchAll(/(?<![A-Za-z])[A-Z]{3}(?![A-Za-z])/g)) {
      const c = m[0];
      if (this.teams.includes(c)) addTeam(c);
      else if (TEAM_BY_CODE[c]) addForeignTeam(c);
    }

    return { players, ambiguous, teams, foreignPlayers, foreignTeams, unknownNames: this.nameCandidates(tokens, unknown, raw), text: out.join(' ') };
  }

  /** Unfamiliar words that look like a person or team: capitalised, a famous name, or followed by "ka"/"ne"/preceded by "of". */
  private nameCandidates(tokens: string[], unknown: Array<{ tok: string; pos: number }>, raw: string): string[] {
    const caps = capitalisedWords(raw);
    const isCandidate = ({ tok, pos }: { tok: string; pos: number }): boolean =>
      FAMOUS.has(tok) ||
      FOREIGN_TEAM_WORDS.has(tok) ||
      caps.has(tok) ||
      POSTPOSITIONS.has(tokens[pos + 1] ?? '') ||
      NAME_CUES.has(tokens[pos - 1] ?? '');
    const names: string[] = [];
    let i = 0;
    while (i < unknown.length) {
      let j = i;
      while (j + 1 < unknown.length && unknown[j + 1]!.pos === unknown[j]!.pos + 1) j++;
      const group = unknown.slice(i, j + 1);
      const named = group.filter(isCandidate);
      if (named.length > 0) names.push(named.slice(0, 3).map((g) => titleCase(g.tok)).join(' '));
      i = j + 1;
    }
    return names;
  }
}
