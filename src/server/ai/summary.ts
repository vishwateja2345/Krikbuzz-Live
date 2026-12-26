import type { InningsSummaryDTO } from '../../shared/types';
import { ballsOfGame } from '../services/balls';
import type { DeliveredBall } from '../services/matches';
import type { SummaryDeps, SummaryEngine } from './contracts';
import { LlmUnavailableError } from './llm';
import { buildSummaryPrompt, parseSummaryReply, SUMMARY_SCHEMA, SUMMARY_SYSTEM, type SummaryReply } from './prompts';
import { buildTemplateSummary, type TemplateSummary } from './summaryTemplates';
import { reasonCode, validateSummary } from './validators';

export interface SummaryOptions {
  timeoutMs?: number;
  now?: () => number;
}

interface SummaryRow {
  summary: InningsSummaryDTO | string;
  source: 'llm' | 'template';
}

/** Three-highlight innings summary: a deterministic template, optionally rewritten by the LLM if the rewrite stays inside the template's facts. */
export class SummaryService implements SummaryEngine {
  private readonly timeoutMs: number;
  private readonly now: () => number;
  private generated = 0;
  private fromLlm = 0;
  private errors = 0;
  private lastError: string | null = null;
  private readonly rejected: Record<string, number> = {};

  constructor(
    private readonly deps: SummaryDeps,
    opts: SummaryOptions = {},
  ) {
    this.timeoutMs = opts.timeoutMs ?? 8000;
    this.now = opts.now ?? Date.now;
  }

  async onInningsEnd(d: DeliveredBall): Promise<void> {
    try {
      const { cfg, db, publish } = this.deps;
      const b = d.ball;
      const games = await ballsOfGame(db, b.matchId, b.game);
      const tpl = buildTemplateSummary(games, b.innings, d.before?.oversPerInnings ?? cfg.sim.oversPerInnings, b);
      const better = await this.rewrite(tpl);
      const dto: InningsSummaryDTO = {
        matchId: b.matchId,
        game: b.game,
        innings: b.innings,
        battingTeam: tpl.battingTeam || b.battingTeam,
        score: tpl.score || `${b.score.runs}/${b.score.wickets} (${b.score.overs} ov)`,
        headline: better?.headline ?? tpl.headline,
        highlights: better?.highlights ?? [...tpl.highlights],
        source: better ? 'llm' : 'template',
        ts: this.now(),
      };
      await this.store(dto, cfg.retainGames);
      this.generated++;
      if (better) this.fromLlm++;
      try {
        await publish(b.matchId, { type: 'innings_summary', matchId: b.matchId, summary: dto });
      } catch (err) {
        this.noteError(err, 'publish');
      }
    } catch (err) {
      this.noteError(err, 'summary');
    }
  }

  /** Summaries of one game ordered by innings; without `game` the latest game that has any. */
  async list(matchId: string, game?: number): Promise<InningsSummaryDTO[]> {
    const { rows } = await this.deps.db.query<SummaryRow>(
      `select summary, source from innings_summaries
        where match_id = $1 and game_no = coalesce($2::int, (select max(game_no) from innings_summaries where match_id = $1))
        order by innings asc`,
      [matchId, game ?? null],
    );
    return rows.map((r) => {
      const dto = (typeof r.summary === 'string' ? JSON.parse(r.summary) : r.summary) as InningsSummaryDTO;
      return { ...dto, source: r.source };
    });
  }

  stats(): Record<string, unknown> {
    return { generated: this.generated, llm: this.fromLlm, template: this.generated - this.fromLlm, rejected: { ...this.rejected }, errors: this.errors, lastError: this.lastError };
  }

  private async store(dto: InningsSummaryDTO, retainGames: number): Promise<void> {
    const { db } = this.deps;
    await db.query(
      `insert into innings_summaries (match_id, game_no, innings, summary, source) values ($1, $2, $3, $4::jsonb, $5)
       on conflict (match_id, game_no, innings) do update set summary = excluded.summary, source = excluded.source, created_at = now()`,
      [dto.matchId, dto.game, dto.innings, JSON.stringify(dto), dto.source],
    );
    // Same retention as the balls: the last `retainGames` games of a looping match.
    await db.query('delete from innings_summaries where match_id = $1 and game_no <= $2', [dto.matchId, dto.game - retainGames]);
  }

  private async rewrite(tpl: TemplateSummary): Promise<SummaryReply | null> {
    const { llm, log } = this.deps;
    if (!llm.enabled || !llm.canServe('summary')) return null;
    try {
      const { value } = await llm.completeJson<SummaryReply>(
        {
          task: 'summary',
          system: SUMMARY_SYSTEM,
          user: buildSummaryPrompt(tpl.llmFacts),
          json: { name: 'innings_summary', schema: SUMMARY_SCHEMA },
          maxTokens: 1200,
          temperature: 0.4,
          timeoutMs: this.timeoutMs,
        },
        parseSummaryReply,
      );
      const verdict = validateSummary(tpl.facts, value);
      if (!verdict.ok) {
        const code = reasonCode(verdict.reason);
        this.rejected[code] = (this.rejected[code] ?? 0) + 1;
        log.debug({ reason: verdict.reason }, 'AI innings summary rejected, template kept');
        return null;
      }
      return { headline: value.headline.trim(), highlights: value.highlights.map((h) => h.trim()) };
    } catch (err) {
      if (!(err instanceof LlmUnavailableError)) this.noteError(err, 'llm');
      else this.lastError = `llm: ${err.message}`.slice(0, 200);
      return null;
    }
  }

  private noteError(err: unknown, where: string): void {
    this.errors++;
    this.lastError = `${where}: ${err instanceof Error ? err.message : String(err)}`.slice(0, 200);
    this.deps.log.warn({ where, err: this.lastError }, 'innings summary error');
  }
}
