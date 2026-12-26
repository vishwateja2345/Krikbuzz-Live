import { describe, expect, it } from 'vitest';
import { composeAnswer, refusalText } from '../../src/server/ai/ask/compose';
import { parseQuestion } from '../../src/server/ai/ask/intents';
import { buildCtx } from '../../src/server/ai/ask/source';
import { examples, runTool } from '../../src/server/ai/ask/tools';
import type { GameCtx } from '../../src/server/ai/ask/types';
import { answerIsGrounded } from '../../src/server/ai/ask/verify';
import { Rng } from '../../src/server/sim/rng';
import { playGame } from '../../src/server/sim/simulate';
import { TEAMS, fixtureFor } from '../../src/shared/teams';
import { ANSWERABLE, REFUSAL_PROMPTS } from '../helpers/askFixtures';

// Word salad: random words from the corpus, the squads and a few numbers. Whatever the parser makes of it, nothing may
// throw, no refusal may contain a digit, and no answer may contain a number outside its facts.
const WORDS = [
  ...new Set([
    ...[...ANSWERABLE, ...REFUSAL_PROMPTS].flatMap((q) => q.split(/[^A-Za-z0-9.']+/)),
    ...TEAMS.flatMap((t) => [...t.name.split(' '), ...t.players.flatMap((p) => p.name.split(' '))]),
    '5th', '12', '3.4', '0', '20', 'first', 'second', 'last', 'over', 'ball', 'six', 'four', "Malhotra's", 'KOHLI', 'ke', 'ka', 'ne',
  ]),
].filter(Boolean);

function states(): Array<[string, GameCtx]> {
  const full = playGame('fuzz', 1).balls;
  const first = full.filter((b) => b.innings === 1).length;
  return [0, 4, 40, first, first + 30, full.length].map((n) => [`after ${n} balls`, buildCtx({ matchId: 'fuzz', balls: full.slice(0, n), oversPerInnings: 20, home: 'MUM', away: 'CHE' })]);
}

describe('corpus questions over random game states', () => {
  it('every answer is grounded in its facts, whichever teams are playing and however far the game has got', () => {
    const rng = new Rng(7);
    const questions = [...ANSWERABLE, ...REFUSAL_PROMPTS];
    let answered = 0;
    for (let g = 0; g < 16; g++) {
      const game = g < 10 ? 1 : g - 8;
      const id = `fuzz-corpus-${g}`;
      const full = playGame(id, game).balls;
      const upTo = rng.int(full.length + 1);
      const { home, away } = fixtureFor(game);
      const ctx = buildCtx({ matchId: id, balls: full.slice(0, upTo), oversPerInnings: 20, home, away });
      for (const q of questions) {
        const outcome = parseQuestion(q, { roster: ctx.roster, oversPerInnings: 20 });
        if (outcome.kind !== 'plan') continue;
        const facts = runTool(outcome.plan, ctx);
        const answer = composeAnswer(facts);
        answered++;
        expect(answerIsGrounded(answer, facts), `game ${game} after ${upTo} balls: ${q} -> ${answer}`).toBe(true);
      }
    }
    expect(answered).toBeGreaterThan(1500);
  });
});

describe('word-salad fuzzing', () => {
  it('never throws, never leaks a digit into a refusal, never prints a number outside the facts', () => {
    const rng = new Rng(20261226);
    let plans = 0;
    let refusals = 0;
    for (const [label, ctx] of states()) {
      for (let i = 0; i < 1500; i++) {
        const len = 1 + rng.int(8);
        const q = Array.from({ length: len }, () => {
          const w = rng.pick(WORDS);
          return rng.chance(0.1) ? w.toUpperCase() : w;
        }).join(' ');
        const outcome = parseQuestion(q, { roster: ctx.roster, oversPerInnings: 20 });
        if (outcome.kind === 'plan') {
          plans++;
          const facts = runTool(outcome.plan, ctx);
          const answer = composeAnswer(facts);
          expect(answer.length, `${label}: ${q}`).toBeGreaterThan(0);
          if (facts.kind === 'refusal') expect(answer, `${label}: ${q}`).not.toMatch(/\d/);
          else expect(answerIsGrounded(answer, facts), `${label}: ${q} -> ${answer}`).toBe(true);
        } else if (outcome.kind === 'refuse') {
          refusals++;
          const text = refusalText({ kind: 'refusal', reason: outcome.reason, name: outcome.name ?? null, candidates: outcome.candidates ?? [], examples: examples(ctx) });
          expect(text, `${label}: ${q}`).not.toMatch(/\d/);
          expect(text).toMatch(/I can't answer that/);
        }
      }
    }
    expect(plans).toBeGreaterThan(1000);
    expect(refusals).toBeGreaterThan(1000);
  });
});
