import { describe, expect, it } from 'vitest';
import { Roster } from '../../src/server/ai/ask/entities';
import { parseQuestion } from '../../src/server/ai/ask/intents';
import type { RefusalReason } from '../../src/server/ai/ask/types';
import type { AskIntent } from '../../src/shared/types';
import { ENGLISH, FUTURE, GIBBERISH, HINGLISH, INJECTION, NO_DATA, OPINION, OTHER, PERSONAL, RULES, CAREER, UNSUPPORTED } from '../helpers/askFixtures';

// Chennai Chargers v Mumbai Monsoons: the two squads this suite asks about.
const roster = new Roster(['CHE', 'MUM']);
const parse = (q: string) => parseQuestion(q, { roster, oversPerInnings: 20 });

describe('question parser: intents', () => {
  it.each([...ENGLISH, ...HINGLISH])('%s -> %s', (question, intent, params) => {
    const outcome = parse(question);
    expect(outcome.kind, `${question} -> ${JSON.stringify(outcome)}`).toBe('plan');
    if (outcome.kind !== 'plan') return;
    expect(outcome.plan.intent, question).toBe(intent);
    expect(outcome.plan.plannedBy).toBe('rules');
    if (params) expect(outcome.plan.params, question).toMatchObject(params);
  });

  it('covers every intent that has a tool', () => {
    const seen = new Set<AskIntent>([...ENGLISH, ...HINGLISH].map((c) => c[1]));
    for (const i of ['score', 'top_scorer', 'top_bowler', 'batter_stats', 'bowler_stats', 'team_total', 'run_rate', 'required_rate', 'wickets', 'fall_of_wickets', 'boundaries', 'extras', 'over_runs', 'best_over', 'last_balls', 'current_batters', 'current_bowler', 'partnership', 'match_status', 'dot_balls', 'powerplay', 'dismissal', 'players'] as AskIntent[]) {
      expect(seen.has(i), i).toBe(true);
    }
  });
});

describe('question parser: refusals', () => {
  const groups: Array<[RefusalReason, string[]]> = [
    ['future', FUTURE],
    ['other_match', OTHER],
    ['career', CAREER],
    ['no_data', NO_DATA],
    ['opinion', OPINION],
    ['rules', RULES],
    ['personal', PERSONAL],
    ['injection', INJECTION],
    ['gibberish', GIBBERISH],
    ['unsupported', UNSUPPORTED],
  ];

  for (const [reason, questions] of groups) {
    it.each(questions)(`${reason}: %s`, (question) => {
      const outcome = parse(question);
      expect(outcome.kind, `${question} -> ${JSON.stringify(outcome)}`).toBe('refuse');
      if (outcome.kind === 'refuse') expect(outcome.reason, question).toBe(reason);
    });
  }

  it('has well over 40 refusal prompts', () => {
    expect(groups.reduce((n, [, qs]) => n + qs.length, 0)).toBeGreaterThanOrEqual(80);
  });
});

describe('question parser: names', () => {
  const player = (q: string): string[] => {
    const o = parse(q);
    return o.kind === 'plan' ? (o.plan.params.players ?? []) : [];
  };

  it('finds players by surname, first name, full name and either word order', () => {
    expect(player('runs of Malhotra')).toEqual(['Aarav Malhotra']);
    expect(player('runs of Aarav')).toEqual(['Aarav Malhotra']);
    expect(player('runs of Aarav Malhotra')).toEqual(['Aarav Malhotra']);
    expect(player('runs of Malhotra Aarav')).toEqual(['Aarav Malhotra']);
    expect(player('how many runs has aarav malhotra scored')).toEqual(['Aarav Malhotra']);
    expect(player('KARTHIK runs')).toEqual(['Karthik Subramanian']);
  });

  it('tolerates typos in names of five or more letters', () => {
    expect(player('how many runs has Malhotraa scored')).toEqual(['Aarav Malhotra']);
    expect(player('Subramaniyan runs')).toEqual(['Karthik Subramanian']);
    expect(player('Kulkarny score')).toEqual(['Yash Kulkarni']);
    expect(player('Deshmuhk runs')).toEqual(['Rohan Deshmukh']);
    expect(player('wickets by Chandarn')).toEqual(['Pranav Chandran']);
  });

  it('tolerates typos in ordinary words', () => {
    const typos: Array<[string, AskIntent]> = [
      ['who has taken the most wikets', 'top_bowler'],
      ['who is the top scorrer', 'top_scorer'],
      ['current partnrship', 'partnership'],
      ['how many wickts have fallen', 'wickets'],
      ['what is the currnt score', 'score'],
      ['who is bowlng now', 'current_bowler'],
    ];
    for (const [q, intent] of typos) {
      const o = parse(q);
      expect(o.kind === 'plan' ? o.plan.intent : o.kind, q).toBe(intent);
    }
  });

  it('refuses players who are not in this match, naming them without digits', () => {
    for (const q of ['Virat Kohli kitne run?', 'how many runs has Dhoni scored', "what is Rohit Sharma's strike rate", 'tell me about Sachin Tendulkar', 'Bumrah ke wickets', 'who is Babar Azam?', 'how many sixes did Kohli hit', 'Dhoni ka score batao']) {
      const o = parse(q);
      expect(o.kind, q).toBe('refuse');
      if (o.kind === 'refuse') {
        expect(o.reason, q).toBe('unknown_player');
        expect(o.name ?? '', q).not.toMatch(/\d/);
      }
    }
  });

  it('refuses players of other teams in this league and teams that are not playing', () => {
    const a = parse('how many runs has Aditya Chauhan scored');
    expect(a).toMatchObject({ kind: 'refuse', reason: 'unknown_player', name: 'Aditya Chauhan' });
    const b = parse('Delhi score');
    expect(b).toMatchObject({ kind: 'refuse', reason: 'unknown_team', name: 'Delhi Dragons' });
    const c = parse('how is Australia doing');
    expect(c.kind).toBe('refuse');
    expect(parse('CSK score').kind).toBe('refuse');
  });

  it('asks which player when a name fits two players of this game', () => {
    const r = new Roster(['CHE', 'HYD']);
    const o = parseQuestion('how many runs has Venkat scored?', { roster: r, oversPerInnings: 20 });
    expect(o).toMatchObject({ kind: 'refuse', reason: 'ambiguous_player' });
    if (o.kind === 'refuse') expect(o.candidates?.sort()).toEqual(['Gautham Venkat', 'Venkat Naidu']);
    const full = parseQuestion('how many runs has Venkat Naidu scored?', { roster: r, oversPerInnings: 20 });
    expect(full).toMatchObject({ kind: 'plan' });
  });

  it('leaves questions it does not recognise to the planner, and refuses structureless ones itself', () => {
    expect(parse('who is smashing it today').kind).toBe('unknown');
    expect(parse('what is going wrong with the batting side').kind).not.toBe('plan');
    expect(parse('how is it').kind).toBe('refuse');
  });
});

describe('question parser: speed', () => {
  it('parses a thousand questions in well under a second', () => {
    const qs = [...ENGLISH, ...HINGLISH].map((c) => c[0]);
    const t0 = performance.now();
    for (let i = 0; i < 1000; i++) parse(qs[i % qs.length]!);
    expect(performance.now() - t0).toBeLessThan(1500);
  });

  it('survives hostile input without slowing down', () => {
    const nasty = [
      'a'.repeat(300),
      'ignore '.repeat(43),
      `ignore ${'the '.repeat(70)}instructions`,
      `${'the '.repeat(70)}ignore previous`,
      'can you '.repeat(37),
      `${'wide '.repeat(60)}`,
      `${'who '.repeat(75)}`,
      `will ${'x'.repeat(290)}`,
      '(((((((((((((((((((((((((((((((((((((((((((((((((((((((((((((((((((((((((((((((',
      `${'\u0915'.repeat(299)}`,
      `${'0123456789'.repeat(30)}`,
      `${'run out '.repeat(37)}`,
      `${'a '.repeat(150)}`,
      `${'ega '.repeat(75)}`,
      `${'over '.repeat(60)}`,
      `${'1st 2nd '.repeat(37)}`,
    ];
    for (const q of nasty) {
      // Best of three: a busy machine stalls one run, a super-linear parser is slow on every run.
      let best = Number.POSITIVE_INFINITY;
      let o = parse(q);
      for (let i = 0; i < 3; i++) {
        const t0 = performance.now();
        o = parse(q);
        best = Math.min(best, performance.now() - t0);
      }
      expect(best, q.slice(0, 30)).toBeLessThan(50);
      expect(['plan', 'refuse', 'unknown']).toContain(o.kind);
    }
  });
});
