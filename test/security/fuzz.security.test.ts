/*
 * SEC review - ReDoS / algorithmic-complexity guard for every parser that sees raw fan text: chat moderation rules,
 * the Ask question normaliser + intent parser + entity matcher (end to end through AskService, rules only).
 * Steady-state cost per input is microseconds; the budget below only trips on super-linear blow-ups.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AskService } from '../../src/server/ai/ask';
import { LlmRouter } from '../../src/server/ai/llm';
import { runRules } from '../../src/server/ai/moderationRules';
import { sanitizeChat } from '../../src/server/services/chat';
import type { Db } from '../../src/server/db';
import { createTestDb, seedMatch, silentLog, testConfig } from '../helpers/db';

const rep = (s: string, n: number): string => s.repeat(n);

function corpus(): string[] {
  const out: string[] = [
    rep('over ', 60), rep('the ', 75), rep('who ', 75), rep('a', 300), rep('1 ', 150), rep("' ", 150), rep('. ', 150), rep('ab ', 100), rep('a.', 150), rep('1.', 150),
    `${rep('how many runs did very ', 12)}kohli score`, rep('viratt kohlii ', 20), rep('rohit sharma and ', 17), rep('\uff57\uff48\uff4f ', 70), rep('e\u0301', 150), rep('\u0915', 100),
    rep('over 1 ', 40), rep('2nd over ', 30), rep('the 5th over of the 1st innings ', 9), rep('last 5 balls ', 22), rep("'s ", 100), rep("a's", 100), `${rep('s', 299)}'`, rep('0', 300),
    rep('-', 300), rep('? ', 150), rep('! ', 150), rep('what is ', 36), rep('score ', 50), rep('run rate ', 33), rep('wickets ', 37), rep('partnership ', 25), rep('top scorer ', 27),
    `${rep('between ', 37)}and`, rep('and ', 75), rep('or ', 100), rep('not ', 75), rep('no ', 100), rep('of ', 100), rep('vs ', 100), rep('team ', 60), rep('innings ', 37), rep('first ', 50),
    rep('kohli ', 50), rep('sharma ', 42), rep('bumrah ', 42), rep('a b ', 75), rep('x y z ', 50), rep('ab', 150), rep('aab', 100), rep('\u092e\u093e\u0926\u0930\u091a\u094b\u0926 ', 37), rep('kitne run ', 30),
    `constructor __proto__ toString hasOwnProperty valueOf ${rep('constructor ', 20)}`, rep('__proto__ ', 30), rep('\u0000', 300), rep('\u200b', 300), rep(' ', 300), rep('\t', 300),
    rep('(a+)+', 60), rep('a?', 150) + rep('a', 150), rep('(', 300), rep('[', 300), rep('\\', 300), rep('$', 300), rep('.*', 150), rep('%', 300),
    'm' + rep('o', 278), 'f ' + rep('. ', 139), `you ${rep('very ', 55)}`, `you are a ${rep('x ', 135)}`, `f${rep('u', 139)}${rep('ck', 60)}`, `f${rep('*', 278)}`, rep('you are a really really really idiot ', 8),
  ];
  const vocab = ['over', 'ball', 'runs', 'who', 'how', 'many', 'top', 'scorer', 'bowler', 'kohli', 'virat', 'sharma', 'rohit', 'the', 'last', 'first', 'innings', 'score', 'wicket', 'partnership', '5th', '12', '4.3', 'between', 'and', 'vs', "'s", 'not', 'no', 'rate', 'required', 'target', 'extras', 'sixes', 'fours', 'dot', 'powerplay', 'best', 'ever', 'will', 'win', 'you', 'are', 'idiot', 'kill', 'hate'];
  let seed = 424242;
  const rnd = (): number => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32);
  for (let i = 0; i < 150; i++) {
    const n = 20 + Math.floor(rnd() * 80);
    out.push(Array.from({ length: n }, () => vocab[Math.floor(rnd() * vocab.length)]).join(rnd() < 0.5 ? ' ' : '  '));
  }
  return out;
}

let db: Db;
let svc: AskService;

beforeAll(async () => {
  db = await createTestDb();
  const seeded = await seedMatch(db, 'demo', { mode: 'manual', overs: 20 });
  for (let i = 0; i < 200; i++) await seeded.matches.deliver('demo');
  svc = new AskService({ cfg: testConfig(), db, llm: new LlmRouter([], silentLog), log: silentLog });
});
afterAll(async () => {
  await db.close();
});

describe('SEC-REDOS solid', () => {
  it('SOLID: adversarial 280-300 character inputs stay linear: no input takes 400 ms in moderation or Ask (steady state is < 10 ms)', async () => {
    const inputs = corpus();
    for (const q of inputs.slice(0, 40)) {
      runRules(sanitizeChat(q.slice(0, 280)));
      await svc.ask({ matchId: 'demo', question: q.slice(0, 300) }).catch(() => undefined);
    }
    const slow: string[] = [];
    const started = performance.now();
    for (const q of inputs) {
      const t0 = performance.now();
      runRules(sanitizeChat(q.slice(0, 280)));
      const t1 = performance.now();
      await svc.ask({ matchId: 'demo', question: q.slice(0, 300) }).catch(() => undefined);
      const t2 = performance.now();
      if (t1 - t0 > 400) slow.push(`moderation ${Math.round(t1 - t0)} ms: ${q.slice(0, 40)}`);
      if (t2 - t1 > 400) slow.push(`ask ${Math.round(t2 - t1)} ms: ${q.slice(0, 40)}`);
    }
    expect(slow).toEqual([]);
    expect(performance.now() - started, `${inputs.length} inputs`).toBeLessThan(8000);
  });

  it('SOLID: Ask refuses over-long questions before any parsing and treats prototype-key words as plain text', async () => {
    await expect(svc.ask({ matchId: 'demo', question: 'a'.repeat(301) })).rejects.toMatchObject({ status: 400, code: 'invalid_question' });
    await expect(svc.ask({ matchId: 'demo', question: 'who '.repeat(10_000) })).rejects.toMatchObject({ status: 400 });
    for (const word of ['constructor', '__proto__', 'toString', 'hasOwnProperty', 'valueOf', 'prototype']) {
      const r = await svc.ask({ matchId: 'demo', question: `how many runs did ${word} score` });
      expect(typeof r.answer).toBe('string');
    }
  });
});
