import { afterEach, describe, expect, it, vi } from 'vitest';
import { TtlCache } from '../../src/server/ai/ask/cache';
import { composeAnswer, ordinal } from '../../src/server/ai/ask/compose';
import { Roster } from '../../src/server/ai/ask/entities';
import { validatePlan } from '../../src/server/ai/ask/planner';
import { cleanQuestion, editDistance, normalizeText, numberOf } from '../../src/server/ai/ask/normalize';
import { withTimeout } from '../../src/server/ai/ask/timeout';
import type { Facts } from '../../src/server/ai/ask/types';
import { answerIsGrounded, numberTokens, numbersInFacts, verifyPolish } from '../../src/server/ai/ask/verify';

describe('verify: numbers', () => {
  const facts = { kind: 'x', runs: 62, rate: 8.4, overs: '16.2', result: 'Chennai won by 5 wickets (12 balls left)', nested: [{ n: 3 }, { n: 0 }] };

  it('collects numbers and digits inside strings', () => {
    const set = numbersInFacts(facts);
    for (const n of [62, 8.4, 16.2, 5, 12, 3, 0]) expect(set.has(n)).toBe(true);
    expect(set.has(63)).toBe(false);
  });

  it('reads numeric tokens: decimals, ordinals and percentages', () => {
    expect(numberTokens('Over 16.2: 8.40 runs per over, the 1st innings, 45%')).toEqual([16.2, 8.4, 1, 45]);
    expect(numberTokens('no digits here')).toEqual([]);
  });

  it('an answer is grounded only when every number is in the facts', () => {
    expect(answerIsGrounded('62 runs, 8.40 an over, 16.2 overs, 0 maidens', facts)).toBe(true);
    expect(answerIsGrounded('63 runs', facts)).toBe(false);
    expect(answerIsGrounded('8.41 an over', facts)).toBe(false);
    expect(answerIsGrounded('no numbers at all', facts)).toBe(true);
  });
});

describe('verify: polish', () => {
  const facts = { kind: 'top_scorer', leaders: [{ name: 'Karthik Subramanian', teamName: 'Chennai Chargers', runs: 62, balls: 44 }] };
  const template = 'Karthik Subramanian (Chennai Chargers) is the top scorer with 62 runs off 44 balls.';
  const verdict = (text: string) => verifyPolish(text, template, facts);

  it('accepts a rewording that keeps the numbers and names', () => {
    expect(verdict('Karthik Subramanian from Chennai Chargers leads the way with 62 runs off 44 balls.').ok).toBe(true);
    expect(verdict("Right now it's Karthik Subramanian on top with 62 off 44 balls, Chennai Chargers.").ok).toBe(true);
  });

  const rejected: Array<[string, string]> = [
    ['a changed number', 'Karthik Subramanian (Chennai Chargers) is the top scorer with 63 runs off 44 balls.'],
    ['a swapped number', 'Karthik Subramanian (Chennai Chargers) is the top scorer with 44 runs off 62 balls.'],
    ['a dropped number', 'Karthik Subramanian from Chennai Chargers is the top scorer with 62 runs.'],
    ['a new number from nowhere', 'Karthik Subramanian (Chennai Chargers) is the top scorer with 62 runs off 44 balls in 7 overs.'],
    ['a number word', 'Karthik Subramanian (Chennai Chargers) is the top scorer with sixty-two runs off forty-four balls.'],
    ['a new name', 'Karthik Subramanian (Chennai Chargers) is the top scorer with 62 runs off 44 balls, ahead of Rohan Deshmukh.'],
    ['a real-world name', 'Karthik Subramanian is as good as Kohli, with 62 runs off 44 balls for Chennai Chargers.'],
    ['a dropped name', 'The top scorer has 62 runs off 44 balls.'],
    ['a claim about the result', 'Karthik Subramanian (Chennai Chargers) is the top scorer with 62 runs off 44 balls and they are winning.'],
    ['a prediction', 'Karthik Subramanian (Chennai Chargers) is the top scorer with 62 runs off 44 balls and will keep going.'],
    ['a record claim', 'Karthik Subramanian (Chennai Chargers) is the top scorer with 62 runs off 44 balls, a record for this ground.'],
    ['a superlative', 'Karthik Subramanian (Chennai Chargers) hits the best innings with 62 runs off 44 balls.'],
    ['a negation that the template does not have', 'Karthik Subramanian (Chennai Chargers) is not the top scorer with 62 runs off 44 balls.'],
    ['a line break', 'Karthik Subramanian\n(Chennai Chargers) is the top scorer with 62 runs off 44 balls.'],
    ['markup', '**Karthik Subramanian** (Chennai Chargers) is the top scorer with 62 runs off 44 balls.'],
    ['a link', 'Karthik Subramanian (Chennai Chargers) is the top scorer with 62 runs off 44 balls, see https://x.example.'],
    ['an emoji', 'Karthik Subramanian (Chennai Chargers) is the top scorer with 62 runs off 44 balls \u{1F525}'],
    ['too short', 'Karthik!'],
    ['much too long', `${template} ${'And so on. '.repeat(40)}`],
  ];
  it.each(rejected)('rejects %s', (_label, text) => {
    expect(verdict(text).ok, text).toBe(false);
  });

  it('keeps a negation the template has, and rejects losing it', () => {
    const t = 'Aarav Malhotra has not batted yet.';
    const f = { kind: 'batter_stats', players: [{ name: 'Aarav Malhotra', runs: 0 }] };
    expect(verifyPolish('Aarav Malhotra has not batted yet, so there is nothing to report.', t, f).ok).toBe(false);
    expect(verifyPolish('Aarav Malhotra has not yet come in to bat.', t, f).ok).toBe(true);
    expect(verifyPolish('Aarav Malhotra has batted.', t, f).ok).toBe(false);
  });

  it('allows a claim word that the template itself uses', () => {
    const t = 'Chennai Chargers won by 2 runs.';
    const f = { kind: 'match_status', result: 'Chennai Chargers won by 2 runs' };
    expect(verifyPolish('Chennai Chargers won by 2 runs in the end.', t, f).ok).toBe(true);
    expect(verifyPolish('Chennai Chargers beat them by 2 runs.', t, f).ok).toBe(false);
  });
});

describe('compose', () => {
  it('ordinals and plurals', () => {
    expect([1, 2, 3, 4, 11, 12, 13, 20, 21, 22, 23, 101, 111].map(ordinal)).toEqual(['1st', '2nd', '3rd', '4th', '11th', '12th', '13th', '20th', '21st', '22nd', '23rd', '101st', '111th']);
  });

  it('a lone run, wicket and ball read correctly', () => {
    const facts: Facts = {
      kind: 'bowler_stats',
      batting: [],
      players: [{ rank: 0, name: 'Rajat Pawar', team: 'MUM', teamName: 'Mumbai Monsoons', innings: 2, bowled: true, overs: '0.1', legalBalls: 1, maidens: 0, runs: 1, wickets: 1, economy: 6, dots: 0, wides: 0, noBalls: 0 }],
    };
    expect(composeAnswer(facts)).toBe('Rajat Pawar has taken 1 wicket for 1 run in 0.1 overs (economy 6.00, 0 maidens, 0 dot balls).');
  });
});

describe('normalize', () => {
  it('lower-cases, drops possessives and punctuation, keeps decimals', () => {
    expect(normalizeText("What's Malhotra's strike-rate at 8.5 overs?!")).toBe('what malhotra strike rate at 8.5 overs');
    expect(normalizeText('  Ünïcode   ACCENTS  ')).toBe('unicode accents');
  });

  it('collapses elongations but keeps RRR', () => {
    expect(normalizeText('sooooo goooood')).toBe('so god');
    expect(normalizeText('what is the RRR?')).toBe('what is the rrr');
    expect(normalizeText('rrrr')).toBe('r');
  });

  it('reads a few Devanagari words', () => {
    expect(normalizeText('कौन टॉप स्कोरर है')).toBe('kaun top scorer hai');
    expect(normalizeText('स्कोर')).toBe('score');
  });

  it('cleans control characters, and returns an empty string for non-strings', () => {
    expect(cleanQuestion(' a\u0000b\u200bc\n d ')).toBe('a b c d');
    expect(cleanQuestion(null)).toBe('');
    expect(cleanQuestion(7)).toBe('');
  });

  it('edit distance counts a swap as one edit and gives up early', () => {
    expect(editDistance('malhotra', 'malhotra', 2)).toBe(0);
    expect(editDistance('deshmukh', 'deshmuhk', 2)).toBe(1);
    expect(editDistance('kulkarni', 'kulkarny', 2)).toBe(1);
    expect(editDistance('abc', 'abcdefg', 2)).toBe(3);
    expect(editDistance('pawar', 'rawat', 1)).toBeGreaterThan(1);
  });

  it('reads digits, ordinals and number words', () => {
    expect([numberOf('12'), numberOf('5th'), numberOf('twelve'), numberOf('twelfth'), numberOf('pehla'), numberOf('constructor'), numberOf(undefined)]).toEqual([12, 5, 12, 12, 1, null, null]);
  });
});

describe('roster', () => {
  const roster = new Roster(['CHE', 'MUM']);

  it('resolves planner names strictly', () => {
    expect(roster.resolveName('Aarav Malhotra').player?.name).toBe('Aarav Malhotra');
    expect(roster.resolveName('malhotra').player?.name).toBe('Aarav Malhotra');
    expect(roster.resolveName('Aarav Kohli').unknown).toBe(true);
    expect(roster.resolveName('Virat Kohli').unknown).toBe(true);
    expect(roster.resolveName('Aditya Chauhan').unknown).toBe(true);
    expect(roster.resolveName('').unknown).toBe(true);
  });

  it('resolves teams by name, city, nickname and code', () => {
    for (const t of ['Chennai Chargers', 'chennai', 'Chargers', 'CHE', 'madras']) expect(roster.resolveTeam(t), t).toBe('CHE');
    expect(roster.resolveTeam('Delhi')).toBeUndefined();
    expect(roster.resolveTeam('Narnia')).toBeUndefined();
  });

  it('knows names from the stored balls that are not in the league tables', () => {
    const r = new Roster(['MUM'], [{ batter: 'Zed Quill', bowler: 'Ann Other', battingTeam: 'MUM', bowlingTeam: 'MUM' } as never]);
    expect(r.resolveName('Quill').player?.name).toBe('Zed Quill');
  });
});

describe('planner validation', () => {
  const ok = (v: unknown) => validatePlan(v, 20);

  it('accepts well-formed plans and normalises the parameters', () => {
    expect(ok({ intent: 'score' })).toMatchObject({ intent: 'score', unanswerable: false });
    expect(ok({ intent: 'score', params: null })).toMatchObject({ intent: 'score' });
    expect(ok({ intent: 'over_runs', params: { over: '5', innings: '2' } })).toMatchObject({ over: 5, innings: 2 });
    expect(ok({ intent: 'over_runs', params: { over: 'last' } })).toMatchObject({ over: 'last' });
    expect(ok({ intent: 'batter_stats', params: { player: ' Malhotra ', team: null } })).toMatchObject({ player: 'Malhotra' });
    expect(ok({ intent: 'unanswerable', unanswerable: true })).toMatchObject({ unanswerable: true });
  });

  it.each([
    [null],
    ['score'],
    [[1, 2]],
    [{}],
    [{ intent: 'teleport' }],
    [{ intent: 'score', unanswerable: 'yes' }],
    [{ intent: 'score', params: 'all' }],
    [{ intent: 'score', params: [1] }],
    [{ intent: 'score', params: { innings: 3 } }],
    [{ intent: 'over_runs', params: { over: 0 } }],
    [{ intent: 'over_runs', params: { over: 21 } }],
    [{ intent: 'over_runs', params: { over: 'soon' } }],
    [{ intent: 'last_balls', params: { n: 13 } }],
    [{ intent: 'last_balls', params: { n: 2.5 } }],
    [{ intent: 'batter_stats', params: { player: 7 } }],
    [{ intent: 'batter_stats', params: { player: 'x'.repeat(61) } }],
  ])('rejects %j', (v) => {
    expect(ok(v)).toBeUndefined();
  });
});

describe('TtlCache', () => {
  it('expires entries and honours the size cap', () => {
    let t = 0;
    const c = new TtlCache<number>(3, () => t);
    c.set('a', 1, 100);
    c.set('b', 2, 50);
    c.set('c', 3, 100);
    expect(c.get('b')).toBe(2);
    t = 60;
    expect(c.get('b')).toBeUndefined();
    expect(c.get('a')).toBe(1);
    c.set('d', 4, 100);
    c.set('e', 5, 100);
    expect(c.size).toBeLessThanOrEqual(3);
    expect(c.get('e')).toBe(5);
    expect(c.get('a')).toBeUndefined();
    t = 1000;
    expect(c.get('e')).toBeUndefined();
  });

  it('a zero TTL never serves', () => {
    const c = new TtlCache<number>(10, () => 5);
    c.set('x', 1, 0);
    expect(c.get('x')).toBeUndefined();
  });
});

describe('withTimeout', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('passes a fast result through and leaves no timer behind', async () => {
    vi.useFakeTimers();
    await expect(withTimeout(Promise.resolve(7), 1000, 'x')).resolves.toBe(7);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('rejects when the work takes too long', async () => {
    vi.useFakeTimers();
    const p = withTimeout(new Promise<number>(() => undefined), 1000, 'planner');
    const assertion = expect(p).rejects.toThrow('planner timed out');
    await vi.advanceTimersByTimeAsync(1001);
    await assertion;
    expect(vi.getTimerCount()).toBe(0);
  });

  it('passes errors through', async () => {
    await expect(withTimeout(Promise.reject(new Error('boom')), 1000, 'x')).rejects.toThrow('boom');
  });
});
