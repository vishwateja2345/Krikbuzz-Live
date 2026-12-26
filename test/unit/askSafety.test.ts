import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AskService } from '../../src/server/ai/ask';
import { createAskEnv, noLlm, seedMatch, type AskEnv } from '../helpers/askFixtures';

// A template bug is simulated by making the composer print a number that is not in the facts.
const bug = vi.hoisted(() => ({ on: false }));

vi.mock('../../src/server/ai/ask/compose', async (original) => {
  const real = await original<typeof import('../../src/server/ai/ask/compose')>();
  return { ...real, composeAnswer: (f: Parameters<typeof real.composeAnswer>[0]) => real.composeAnswer(f) + (bug.on && f.kind !== 'refusal' ? ' (987 runs in total)' : '') };
});

let env: AskEnv;

beforeAll(async () => {
  env = await createAskEnv({ askPolish: false });
  await seedMatch(env, 'safety', { upTo: 60 });
});

afterAll(async () => {
  bug.on = false;
  await env.close();
});

describe('AskService: final safety net', () => {
  it('returns a refusal instead of an answer that carries a number outside its facts', async () => {
    const error = vi.spyOn(env.log, 'error');
    const svc = new AskService({ cfg: env.cfg, db: env.db, llm: noLlm(), log: env.log }, { answerTtlMs: 0 });

    bug.on = false;
    const good = await svc.ask({ matchId: 'safety', question: 'who is the top scorer?' });
    expect(good.refused).toBe(false);
    expect(error).not.toHaveBeenCalled();

    bug.on = true;
    const r = await svc.ask({ matchId: 'safety', question: 'who is the top scorer?' });
    expect(r).toMatchObject({ refused: true, intent: 'unanswerable', grounded: true, plannedBy: 'rules', phrasedBy: 'template' });
    expect(r.answer).not.toMatch(/\d/);
    expect(r.answer).not.toContain('987');
    expect(error).toHaveBeenCalledTimes(1);
    bug.on = false;
  });
});
