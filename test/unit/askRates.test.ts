import { describe, expect, it } from 'vitest';
import { composeAnswer } from '../../src/server/ai/ask/compose';
import { parseQuestion } from '../../src/server/ai/ask/intents';
import { buildCtx } from '../../src/server/ai/ask/source';
import { runTool } from '../../src/server/ai/ask/tools';
import { answerIsGrounded } from '../../src/server/ai/ask/verify';
import { playGame } from '../../src/server/sim/simulate';

const { balls } = playGame('ask-rates', 1);
const ctxAt = (n: number) => buildCtx({ matchId: 'ask-rates', balls: balls.slice(0, n), oversPerInnings: 20, home: 'MUM', away: 'CHE' });
const ctx = ctxAt(balls.length);
const parse = (q: string, c = ctx) => parseQuestion(q, { roster: c.roster, oversPerInnings: 20 });

function ask(q: string, c = ctx) {
  const o = parse(q, c);
  if (o.kind !== 'plan') throw new Error(`${q} -> ${JSON.stringify(o)}`);
  const facts = runTool(o.plan, c);
  const answer = composeAnswer(facts);
  expect(answerIsGrounded(answer, facts), answer).toBe(true);
  return { facts, answer };
}

// Counted from the raw balls, not from the scoreboard the tool uses.
function rates(kind: 'economy' | 'strike_rate'): Map<string, number> {
  const m = new Map<string, { runs: number; balls: number }>();
  for (const b of balls) {
    const economy = kind === 'economy';
    const key = economy ? b.bowler : b.batter;
    const e = m.get(key) ?? { runs: 0, balls: 0 };
    e.runs += economy ? b.runs + (b.extraType === 'wide' || b.extraType === 'noball' ? b.extras : 0) : b.runs;
    if (economy ? b.legal : b.extraType !== 'wide') e.balls += 1;
    m.set(key, e);
  }
  const min = kind === 'economy' ? 12 : 10;
  return new Map([...m].filter(([, e]) => e.balls >= min).map(([k, e]) => [k, (e.runs / e.balls) * (kind === 'economy' ? 6 : 100)]));
}

describe('Ask: economy and strike rate leaders', () => {
  it.each([
    ['best economy', 'economy', Math.min],
    ['best bowler economy', 'economy', Math.min],
    ['who has the lowest economy rate?', 'economy', Math.min],
    ['most economical bowler', 'economy', Math.min],
    ['who is the most expensive bowler?', 'economy', Math.max],
    ['worst economy', 'economy', Math.max],
    ['least economical bowler', 'economy', Math.max],
    ['who has the best strike rate?', 'strike_rate', Math.max],
    ['highest strike rate', 'strike_rate', Math.max],
    ['lowest strike rate', 'strike_rate', Math.min],
  ] as const)('%s', (q, metric, pick) => {
    const { facts, answer } = ask(q);
    if (facts.kind !== 'rate_leaders') throw new Error(facts.kind);
    const expected = rates(metric);
    const target = pick(...expected.values());
    expect(facts.metric).toBe(metric);
    expect(facts.value).toBeCloseTo(target, 1);
    for (const l of facts.leaders) {
      expect(expected.get(l.name)).toBeCloseTo(target, 1);
      expect(answer).toContain(l.name);
    }
  });

  it('says so when nobody qualifies yet', () => {
    expect(ask('best economy', ctxAt(6)).answer).toBe('No bowler has at least 2 overs bowled yet.');
    expect(ask('best strike rate', ctxAt(3)).answer).toBe('No batter has at least 10 balls faced yet.');
  });

  it('still refuses rankings the data tool cannot scope', () => {
    for (const q of ['best economy in the powerplay', 'second best economy', 'best economy in the last over', 'best bowling strike rate']) expect(parse(q).kind, q).toBe('refuse');
  });

  it.each([
    ['which bowler conceded the most runs', Math.max],
    ['who gave away the most runs', Math.max],
    ['which bowler is leaking runs like a tap tonight', Math.max],
    ['which bowler has given the least runs', Math.min],
  ] as const)('names a bowler, not a batter: %s', (q, pick) => {
    const conceded = new Map<string, number>();
    for (const b of balls) conceded.set(b.bowler, (conceded.get(b.bowler) ?? 0) + b.runs + (b.extraType === 'wide' || b.extraType === 'noball' ? b.extras : 0));
    const { facts, answer } = ask(q);
    if (facts.kind !== 'rate_leaders') throw new Error(facts.kind);
    expect(facts.value).toBe(pick(...conceded.values()));
    for (const l of facts.leaders) expect(conceded.get(l.name)).toBe(facts.value);
    expect(answer).toContain(String(facts.value));
  });
});
