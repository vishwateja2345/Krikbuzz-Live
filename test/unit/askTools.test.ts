import { describe, expect, it } from 'vitest';
import { composeAnswer } from '../../src/server/ai/ask/compose';
import { parseQuestion } from '../../src/server/ai/ask/intents';
import { buildCtx } from '../../src/server/ai/ask/source';
import { runTool } from '../../src/server/ai/ask/tools';
import type { Facts, GameCtx } from '../../src/server/ai/ask/types';
import { playGame, type PlayOptions } from '../../src/server/sim/simulate';
import { TEAM_BY_CODE } from '../../src/shared/teams';
import type { Ball } from '../../src/shared/types';

// ---- independent calculations over the raw balls (deliberately not using the tool code or the scoreboard)

const sum = (xs: number[]): number => xs.reduce((a, b) => a + b, 0);
const inn = (balls: Ball[], n: number): Ball[] => balls.filter((b) => b.innings === n);
const runsOf = (balls: Ball[]): number => sum(balls.map((b) => b.total));
const wicketsOf = (balls: Ball[]): number => balls.filter((b) => b.wicket).length;
const legalOf = (balls: Ball[]): number => balls.filter((b) => b.legal).length;
const batterRuns = (balls: Ball[], name: string): number => sum(balls.filter((b) => b.batter === name).map((b) => b.runs));
const batterFaced = (balls: Ball[], name: string): number => balls.filter((b) => b.batter === name && b.extraType !== 'wide').length;
const bowlerWickets = (balls: Ball[], name: string): number => balls.filter((b) => b.bowler === name && b.wicket && b.dismissal?.bowlerCredited).length;
const bowlerRuns = (balls: Ball[], name: string): number =>
  sum(balls.filter((b) => b.bowler === name).map((b) => b.runs + (b.extraType === 'wide' || b.extraType === 'noball' ? b.extras : 0)));
const distinct = (balls: Ball[], pick: (b: Ball) => string): string[] => [...new Set(balls.map(pick))];
const overRuns = (balls: Ball[], over: number): number => runsOf(balls.filter((b) => b.over === over));
const ord = (n: number): string => `${n}${n % 100 >= 11 && n % 100 <= 13 ? 'th' : ({ 1: 'st', 2: 'nd', 3: 'rd' } as Record<number, string>)[n % 10] ?? 'th'}`;

interface Game {
  balls: Ball[];
  ctx: GameCtx;
}

function game(matchId: string, upTo?: number, play: PlayOptions = {}): Game {
  const { balls: full } = playGame(matchId, 1, play);
  const balls = upTo === undefined ? full : full.slice(0, upTo);
  return { balls, ctx: buildCtx({ matchId, balls, oversPerInnings: 20, home: 'MUM', away: 'CHE' }) };
}

function ask(g: Game, question: string): { answer: string; facts: Facts } {
  const outcome = parseQuestion(question, { roster: g.ctx.roster, oversPerInnings: 20 });
  if (outcome.kind !== 'plan') throw new Error(`not a plan: ${question} -> ${JSON.stringify(outcome)}`);
  const facts = runTool(outcome.plan, g.ctx);
  return { answer: composeAnswer(facts), facts };
}

const FULL = game('tools-full');
const first = inn(FULL.balls, 1);
const second = inn(FULL.balls, 2);
const teamName = (balls: Ball[]): string => TEAM_BY_CODE[balls[0]!.battingTeam]!.name;
/** Forty deliveries into the chase. */
const CHASE = first.length + 40;
const LIVE = game('tools-full', CHASE);

describe('score and totals', () => {
  it('reports both totals and the result once the match is over', () => {
    const { answer } = ask(FULL, "what's the score?");
    expect(answer).toContain(`${runsOf(first)}/${wicketsOf(first)}`);
    expect(answer).toContain(`${runsOf(second)}/${wicketsOf(second)}`);
    expect(answer).toContain(FULL.balls.at(-1)!.result!);
  });

  it('mid-innings gives the current score, overs and run rate', () => {
    const g = game('tools-full', 70);
    const cur = inn(g.balls, g.balls.at(-1)!.innings);
    const legal = legalOf(cur);
    const { answer } = ask(g, 'current score');
    expect(answer).toContain(`${runsOf(cur)}/${wicketsOf(cur)}`);
    expect(answer).toContain(`${Math.floor(legal / 6)}.${legal % 6} overs`);
    expect(answer).toContain(((runsOf(cur) * 6) / legal).toFixed(2));
  });

  it('a chase shows the target, the runs needed and the balls left', () => {
    const cur = inn(LIVE.balls, 2);
    const target = runsOf(first) + 1;
    const need = target - runsOf(cur);
    const left = 120 - legalOf(cur);
    const required = ((need * 6) / left).toFixed(2);
    const { answer } = ask(LIVE, "what's the score?");
    expect(answer).toContain(`target of ${target}`);
    expect(answer).toContain(`${need} runs from ${left} balls`);
    expect(answer).toContain(required);
    expect(ask(LIVE, 'required run rate').answer).toContain(required);
    expect(ask(LIVE, 'what is the target?').answer).toContain(`The target is ${target}`);
    expect(ask(LIVE, 'how many balls are left?').answer).toContain(`${left} balls`);
    expect(ask(LIVE, 'how many runs do they need to win?').answer).toContain(`${need} runs`);
  });

  it('at the innings break the target is the first total plus one', () => {
    const g = game('tools-full', first.length);
    const target = runsOf(first) + 1;
    expect(ask(g, "what's the score?").answer).toContain(`need ${target} to win, from 120 balls`);
    expect(ask(g, 'required run rate').answer).toContain(`${target} runs from 120 balls`);
    expect(ask(g, 'who is on strike?').answer).toMatch(/is over/);
  });

  it('team totals for a team and for an innings, including an innings that has not started', () => {
    expect(ask(FULL, `${teamName(first)} total`).answer).toContain(`${runsOf(first)}/${wicketsOf(first)}`);
    expect(ask(FULL, 'total in the second innings').answer).toContain(`${runsOf(second)}/${wicketsOf(second)}`);
    const early = game('tools-full', 30);
    expect(ask(early, 'second innings total').answer).toMatch(/2nd innings has not started/);
    expect(ask(early, `${teamName(second)} total`).answer).toMatch(/have not batted yet/);
  });

  it('says so before the first ball', () => {
    const g = game('tools-full', 0);
    for (const q of ['top scorer', "what's the score?", 'how many wickets?', 'last ball', 'who is bowling?', 'run rate', 'how many sixes?', 'match status', 'dot balls']) {
      expect(ask(g, q).answer, q).toBe('No balls have been bowled in this game yet.');
    }
    expect(ask(g, 'list the players').answer).not.toMatch(/\d/);
  });

  it('run rate uses legal balls only', () => {
    const cur = inn(LIVE.balls, 2);
    expect(ask(LIVE, 'what is the run rate?').answer).toContain(((runsOf(cur) * 6) / legalOf(cur)).toFixed(2));
    expect(ask(FULL, 'run rate').answer).toContain(((runsOf(first) * 6) / legalOf(first)).toFixed(2));
  });
});

describe('top scorer and top bowler', () => {
  it('names the top scorer with runs and balls, for the match, an innings and a team', () => {
    const runs = new Map<string, number>();
    for (const b of FULL.balls) runs.set(b.batter, (runs.get(b.batter) ?? 0) + b.runs);
    const top = Math.max(...runs.values());
    const leaders = [...runs].filter(([, r]) => r === top).map(([n]) => n);
    const { answer } = ask(FULL, 'who is the top scorer?');
    for (const n of leaders) expect(answer).toContain(n);
    expect(answer).toContain(`${top} run`);
    if (leaders.length === 1) expect(answer).toContain(`off ${batterFaced(FULL.balls, leaders[0]!)} balls`);

    const top2 = Math.max(...distinct(second, (b) => b.batter).map((n) => batterRuns(second, n)));
    expect(ask(FULL, 'top scorer in the second innings').answer).toContain(`${top2} run`);
    const top1 = Math.max(...distinct(first, (b) => b.batter).map((n) => batterRuns(first, n)));
    const teamAns = ask(FULL, `top scorer for ${teamName(first)}`).answer;
    expect(teamAns).toContain(`${top1} run`);
    expect(teamAns).toContain(teamName(first));
  });

  it('lists the top three in order', () => {
    const all = distinct(FULL.balls, (b) => b.batter)
      .map((n) => [n, batterRuns(FULL.balls, n)] as const)
      .sort((a, b) => b[1] - a[1]);
    const { answer, facts } = ask(FULL, 'top 3 batters');
    expect(facts.kind).toBe('top_scorer');
    for (const [n, r] of all.slice(0, 3)) expect(answer).toContain(`${n} ${r}`);
  });

  it('reports a tie explicitly', () => {
    const g = game('tools-full', 2, { forced: { 0: 'single', 1: 'single' } });
    const { answer } = ask(g, 'who is the top scorer?');
    expect(answer).toMatch(/are tied as the top scorers with 1 run each/);
    expect(answer).toContain(g.balls[0]!.batter);
    expect(answer).toContain(g.balls[1]!.batter);
  });

  it('says nobody has scored or taken a wicket when only dots were bowled', () => {
    const g = game('tools-full', 6, { forced: { 0: 'dot', 1: 'dot', 2: 'dot', 3: 'dot', 4: 'dot', 5: 'dot' } });
    expect(ask(g, 'who is the top scorer?').answer).toBe('No one has scored a run yet.');
    expect(ask(g, 'who has taken the most wickets?').answer).toBe('No one has taken a wicket yet.');
    expect(ask(g, 'how many wickets have fallen?').answer).toMatch(/have not lost a wicket yet \(10 in hand\)/);
    expect(ask(g, 'how many sixes?').answer).toMatch(/^No sixes have been hit yet/);
    expect(ask(g, 'how many extras?').answer).toMatch(/no extras yet/);
    expect(ask(g, 'who is out?').answer).toMatch(/No one has been dismissed yet/);
    expect(ask(g, 'last wicket').answer).toBe('No wicket has fallen yet.');
    expect(ask(g, 'how many dot balls?').answer).toContain('6 of the 6 legal balls (100%) were dot balls');
  });

  it('finds the top wicket-taker (run outs do not count) and says so when it is a tie', () => {
    const wk = new Map<string, number>();
    for (const b of FULL.balls) if (b.wicket && b.dismissal?.bowlerCredited) wk.set(b.bowler, (wk.get(b.bowler) ?? 0) + 1);
    const top = Math.max(...wk.values());
    const leaders = [...wk].filter(([, w]) => w === top).map(([n]) => n);
    const { answer } = ask(FULL, 'who has taken the most wickets?');
    for (const n of leaders) {
      expect(answer).toContain(n);
      expect(answer).toContain(`${top} for ${bowlerRuns(FULL.balls, n)}`);
    }
    if (leaders.length > 1) expect(answer).toMatch(/tied on/);
  });

  it('thresholds: lists batters past fifty, or says nobody has', () => {
    const all = distinct(FULL.balls, (b) => b.batter).map((n) => [n, batterRuns(FULL.balls, n)] as const);
    for (const [word, limit] of [['fifty', 50], ['century', 100]] as const) {
      const hit = all.filter(([, r]) => r >= limit);
      const { answer } = ask(FULL, `has anyone scored a ${word}?`);
      if (hit.length > 0) for (const [n, r] of hit) expect(answer).toContain(`${n} (${r})`);
      else expect(answer).toContain(`No batter has reached ${limit} yet`);
    }
  });
});

describe('player lookups', () => {
  const batter = distinct(FULL.balls, (b) => b.batter)[0]!;
  const bowler = distinct(FULL.balls, (b) => b.bowler)[0]!;
  const surname = (n: string): string => n.split(' ').pop()!;

  it('answers a batter by full name, surname or first name with the same numbers', () => {
    const runs = batterRuns(FULL.balls, batter);
    const faced = batterFaced(FULL.balls, batter);
    for (const q of [`how many runs did ${batter} score?`, `${surname(batter)} runs`, `${batter.split(' ')[0]} score`]) {
      expect(ask(FULL, q).answer, q).toContain(`${runs} off ${faced} ball`);
    }
  });

  it('answers a bowler with wickets, runs and overs', () => {
    const legal = legalOf(FULL.balls.filter((b) => b.bowler === bowler));
    const { answer } = ask(FULL, `how many wickets has ${surname(bowler)} taken?`);
    expect(answer).toContain(`${bowlerWickets(FULL.balls, bowler)} wicket`);
    expect(answer).toContain(`${bowlerRuns(FULL.balls, bowler)} run`);
    expect(answer).toContain(`${Math.floor(legal / 6)}.${legal % 6} overs`);
  });

  it('copes with a typo in the name and with a player who has not batted yet', () => {
    expect(ask(FULL, `runs of ${surname(batter)}a`).answer).toContain(`${batterRuns(FULL.balls, batter)} off`);
    const early = game('tools-full', 20);
    const waiting = TEAM_BY_CODE[early.balls[0]!.battingTeam]!.players[10]!.name;
    expect(ask(early, `how many runs has ${waiting} scored?`).answer).toBe(`${waiting} has not batted yet.`);
  });

  it('shows how a dismissed batter was out, and that a batter at the crease is not out', () => {
    const w = FULL.balls.find((b) => b.wicket && b.dismissal?.kind === 'caught')!;
    const a = ask(FULL, `how was ${w.dismissal!.playerOut} out?`).answer;
    expect(a).toContain(`caught by ${w.dismissal!.fielder}`);
    expect(a).toContain(`off ${w.bowler}`);
    expect(a).toContain(`${w.score.runs}/${w.score.wickets} after ${w.score.overs} overs`);
    expect(ask(LIVE, `is ${LIVE.ctx.state.current!.striker} out?`).answer).toContain('is not out');
  });
});

describe('boundaries, extras, dots, powerplay', () => {
  it('counts fours and sixes for the match, per innings and per player', () => {
    const fours = FULL.balls.filter((b) => b.isFour).length;
    const sixes = FULL.balls.filter((b) => b.isSix).length;
    expect(ask(FULL, 'how many sixes have been hit?').answer).toMatch(new RegExp(`^${sixes} sixes? ha(s|ve) been hit`));
    expect(ask(FULL, 'how many fours?').answer).toMatch(new RegExp(`^${fours} fours? ha(s|ve) been hit`));
    const both = ask(FULL, 'how many boundaries?').answer;
    expect(both).toContain(`${fours} fours`);
    expect(both).toContain(`${sixes} sixes`);
    const f2 = second.filter((b) => b.isFour).length;
    expect(ask(FULL, 'how many fours in the second innings').answer).toMatch(new RegExp(`^${f2} fours? ha(s|ve) been hit in the 2nd innings`));
    const p = distinct(FULL.balls, (b) => b.batter)[0]!;
    const n = FULL.balls.filter((b) => b.batter === p && b.isSix).length;
    expect(ask(FULL, `how many sixes did ${p} hit?`).answer).toBe(`${p} has hit ${n} ${n === 1 ? 'six' : 'sixes'}.`);
  });

  it('who hit the most sixes, with ties', () => {
    const per = new Map<string, number>();
    for (const b of FULL.balls) if (b.isSix) per.set(b.batter, (per.get(b.batter) ?? 0) + 1);
    const top = Math.max(0, ...per.values());
    const leaders = [...per].filter(([, c]) => c === top).map(([n]) => n);
    const a = ask(FULL, 'who hit the most sixes?').answer;
    if (top === 0) {
      expect(a).toMatch(/No sixes have been hit yet/);
      return;
    }
    for (const n of leaders) expect(a).toContain(n);
    if (leaders.length === 1) expect(a).toContain(`the most sixes: ${top}.`);
    else expect(a).toContain(`share the most sixes with ${top} each`);
  });

  it('who hit the last six or four, and for a given batter', () => {
    const six = FULL.balls.filter((b) => b.isSix).at(-1)!;
    const a = ask(FULL, 'who hit the last six?').answer;
    expect(a).toBe(`The last six was hit by ${six.batter} off ${six.bowler} (${six.over}.${six.ball}, ${TEAM_BY_CODE[six.battingTeam]!.name} batting).`);
    const four = FULL.balls.filter((b) => b.isFour).at(-1)!;
    expect(ask(FULL, 'when was the last four hit').answer).toContain(`${four.over}.${four.ball}`);
    const early = game('tools-full', 3);
    expect(ask(early, 'who hit the last six?').answer).toBe('No six has been hit yet.');
    const p = distinct(FULL.balls, (b) => b.batter).find((n) => FULL.balls.some((b) => b.batter === n && b.isFour))!;
    const mine = FULL.balls.filter((b) => b.batter === p && b.isFour).at(-1)!;
    expect(ask(FULL, `${p}'s last four`).answer).toContain(`${mine.over}.${mine.ball}`);
  });

  it('who conceded the most sixes counts by bowler', () => {
    const per = new Map<string, number>();
    for (const b of FULL.balls) if (b.isSix) per.set(b.bowler, (per.get(b.bowler) ?? 0) + 1);
    const top = Math.max(0, ...per.values());
    const leaders = [...per].filter(([, c]) => c === top).map(([n]) => n);
    const a = ask(FULL, 'who has conceded the most sixes?').answer;
    if (top === 0) return;
    for (const n of leaders) expect(a).toContain(n);
    expect(a).toContain(leaders.length === 1 ? `has conceded the most sixes: ${top}.` : `share the most sixes conceded with ${top} each`);
  });

  it('sums extras by type', () => {
    const wides = sum(FULL.balls.filter((b) => b.extraType === 'wide').map((b) => b.extras));
    const nb = FULL.balls.filter((b) => b.extraType === 'noball').length;
    const byes = sum(FULL.balls.filter((b) => b.extraType === 'bye').map((b) => b.extras));
    const lb = sum(FULL.balls.filter((b) => b.extraType === 'legbye').map((b) => b.extras));
    const a = ask(FULL, 'how many extras?').answer;
    expect(a).toContain(`${wides + nb + byes + lb} extras`);
    if (wides) expect(a).toContain(`${wides} wide`);
    if (byes) expect(a).toContain(`${byes} bye`);
    const wideBalls = FULL.balls.filter((b) => b.extraType === 'wide').length;
    expect(ask(FULL, 'how many wides?').answer).toContain(wideBalls === 0 ? 'No wides' : `${wideBalls} wide`);
    expect(ask(FULL, 'how many no balls?').answer).toContain(nb === 0 ? 'No no-balls' : `${nb} no-ball`);
  });

  it('counts dot balls as legal deliveries with no runs off the bat', () => {
    const legal = FULL.balls.filter((b) => b.legal);
    expect(ask(FULL, 'how many dot balls?').answer).toContain(`${legal.filter((b) => b.runs === 0).length} of the ${legal.length} legal balls`);
    const bowler = distinct(FULL.balls, (b) => b.bowler)[0]!;
    const mine = FULL.balls.filter((b) => b.bowler === bowler && b.legal);
    const dots = mine.filter((b) => b.runs === 0).length;
    expect(ask(FULL, `dot balls bowled by ${bowler}`).answer).toBe(`${bowler} has bowled ${dots} dot ${dots === 1 ? 'ball' : 'balls'} out of ${mine.length} legal balls.`);
  });

  it('powerplay is the first six overs of each innings', () => {
    const pp = (n: number) => inn(FULL.balls, n).filter((b) => b.over < 6);
    const a = ask(FULL, 'powerplay score').answer;
    expect(a).toContain(`${runsOf(pp(1))}/${wicketsOf(pp(1))}`);
    expect(a).toContain(`${runsOf(pp(2))}/${wicketsOf(pp(2))}`);
    expect(ask(game('tools-full', 20), 'powerplay score').answer).toMatch(/of the powerplay so far/);
  });
});

describe('wickets and fall of wickets', () => {
  it('counts wickets fallen and in hand per innings', () => {
    const a = ask(FULL, 'how many wickets have fallen?').answer;
    expect(a).toContain(`${wicketsOf(first)} wicket`);
    expect(a).toContain(`${wicketsOf(second)} wicket`);
    expect(ask(LIVE, 'how many wickets are left?').answer).toContain(`(${10 - wicketsOf(inn(LIVE.balls, 2))} in hand)`);
  });

  it('lists the fall of wickets with the score and over of each', () => {
    const a = ask(FULL, 'fall of wickets').answer;
    for (const b of FULL.balls.filter((x) => x.wicket)) {
      expect(a).toContain(`${b.score.wickets}-${b.score.runs} (${b.dismissal!.playerOut}, ${b.score.overs} ov)`);
    }
  });
});

describe('overs and balls', () => {
  it('runs in a numbered over come from its deliveries, wides included', () => {
    const a = ask(FULL, 'runs in the 5th over').answer;
    expect(a).toContain(`${overRuns(first, 4)} run`);
    expect(a).toContain(`${overRuns(second, 4)} run`);
    expect(a).toContain(first.find((b) => b.over === 4)!.bowler);
    const only = ask(FULL, 'runs in the 5th over of the second innings').answer;
    const r = overRuns(second, 4);
    expect(only).toBe(`The 5th over (${teamName(second)} batting) was bowled by ${second.find((b) => b.over === 4)!.bowler}: ${r} ${r === 1 ? 'run' : 'runs'}${wicketsOf(second.filter((b) => b.over === 4)) ? ` and ${wicketsOf(second.filter((b) => b.over === 4))} wicket${wicketsOf(second.filter((b) => b.over === 4)) === 1 ? '' : 's'}` : ''}.`);
  });

  it('the last over is the last completed one, the current over may still be in progress', () => {
    const g = game('tools-full', 40);
    const lastBall = g.balls.at(-1)!;
    const cur = inn(g.balls, lastBall.innings);
    const inLast = legalOf(cur.filter((b) => b.over === lastBall.over));
    const lastClosed = inLast === 6 ? lastBall.over : lastBall.over - 1;
    const a = ask(g, 'how many runs in the last over?').answer;
    expect(a).toContain(`${overRuns(cur, lastClosed)} run`);
    expect(a).toContain(`${ord(lastClosed + 1)} over`);
    const c = ask(g, 'runs in this over').answer;
    expect(c).toContain(`${overRuns(cur, lastBall.over)} run`);
    if (inLast < 6) expect(c).toContain('so far');
  });

  it('an over that has not been bowled is reported as such', () => {
    expect(ask(game('tools-full', 40), 'runs in the 18th over').answer).toBe('The 18th over has not been bowled.');
  });

  it('the best over is the closed over with the most runs', () => {
    const groups = new Map<string, Ball[]>();
    for (const b of FULL.balls) groups.set(`${b.innings}:${b.over}`, [...(groups.get(`${b.innings}:${b.over}`) ?? []), b]);
    const closed = [...groups.values()].filter((g) => legalOf(g) === 6 || g.at(-1)!.inningsEnd);
    const best = Math.max(...closed.map(runsOf));
    const winners = closed.filter((g) => runsOf(g) === best);
    const a = ask(FULL, 'what was the best over?').answer;
    expect(a).toContain(`${best} run`);
    if (winners.length === 1) expect(a).toContain(winners[0]![0]!.bowler);
    else expect(a).toContain(`${winners.length} overs are tied`);
  });

  it('last balls are listed in order with their outcome', () => {
    const a = ask(FULL, 'last 3 balls').answer;
    expect(a).toMatch(/^Last 3 balls: /);
    for (const b of FULL.balls.slice(-3)) expect(a).toContain(`${b.over}.${b.ball} ${b.bowler} to ${b.batter}`);
    const lb = FULL.balls.at(-1)!;
    const one = ask(FULL, 'what happened on the last ball?').answer;
    expect(one).toContain(`(${lb.over}.${lb.ball})`);
    expect(one).toContain(`The score was ${lb.score.runs}/${lb.score.wickets}`);
  });

  it('looks a delivery up by its cricket notation, both innings, or says it has not been bowled', () => {
    const notation = (b: Ball): string => `${b.over}.${b.ball}`;
    const target = notation(first[30]!);
    const hits = FULL.balls.filter((b) => notation(b) === target);
    const a = ask(FULL, `what happened at ${target}?`).answer;
    expect(a.startsWith(`Delivery ${target}: `)).toBe(true);
    for (const b of hits) {
      expect(a).toContain(`${b.bowler} to ${b.batter}`);
      expect(a).toContain(`(score ${b.score.runs}/${b.score.wickets})`);
    }
    if (new Set(hits.map((b) => b.innings)).size > 1) expect(a).toContain('1st innings: ');
    expect(ask(FULL, `ball ${target} of the second innings`).answer).not.toContain('1st innings');
    expect(ask(game('tools-full', 10), 'what happened at 15.2?').answer).toBe('No delivery 15.2 has been bowled yet.');
  });

  it('describes a wicket, a four and a wide ball', () => {
    const wk = FULL.balls.findIndex((b) => b.wicket);
    expect(ask(game('tools-full', wk + 1), 'last ball').answer).toContain(`OUT, ${FULL.balls[wk]!.dismissal!.playerOut}`);
    expect(ask(game('tools-full', FULL.balls.findIndex((b) => b.isFour) + 1), 'last ball').answer).toContain('FOUR');
    expect(ask(game('tools-full', FULL.balls.findIndex((b) => b.extraType === 'wide') + 1), 'last ball').answer).toMatch(/, wide/);
  });
});

describe('who is batting and bowling, partnerships, dismissals', () => {
  const last = LIVE.balls.at(-1)!;
  const cur = inn(LIVE.balls, 2);

  it('names the pair at the crease with their runs and balls', () => {
    const striker = last.crease.striker!;
    const a = ask(LIVE, 'who is on strike?').answer;
    expect(a).toContain(`${striker} (${batterRuns(cur, striker)} off ${batterFaced(cur, striker)})`);
    expect(a).toContain(last.crease.nonStriker!);
  });

  it('names the bowler of the last ball with his figures', () => {
    const a = ask(LIVE, 'who is bowling?').answer;
    expect(a).toContain(last.bowler);
    expect(a).toContain(`${bowlerWickets(cur, last.bowler)} wicket`);
    expect(a).toContain(`${bowlerRuns(cur, last.bowler)} run`);
  });

  it('the current partnership is the runs since the last wicket', () => {
    let i = cur.length - 1;
    while (i >= 0 && !cur[i]!.wicket) i--;
    const stand = cur.slice(i + 1);
    const a = ask(LIVE, 'current partnership').answer;
    expect(a).toContain(`is ${runsOf(stand)} run`);
    expect(a).toContain(`from ${legalOf(stand)} ball`);
  });

  it('the best partnership is the largest stand between wickets', () => {
    const stands: number[] = [];
    let acc = 0;
    for (const b of first) {
      acc += b.total;
      if (b.wicket) {
        stands.push(acc);
        acc = 0;
      }
    }
    stands.push(acc);
    expect(ask(game('tools-full', first.length), 'highest partnership').answer).toContain(`${Math.max(...stands)} run`);
  });

  it('says nobody is batting or bowling once the match is over', () => {
    expect(ask(FULL, 'who is on strike?').answer).toMatch(/No one is batting right now/);
    expect(ask(FULL, 'who is bowling?').answer).toMatch(/No one is bowling right now/);
  });

  it('lists who is out in the current innings, and the last wicket', () => {
    const out = cur.filter((b) => b.wicket).map((b) => b.dismissal!.playerOut);
    const a = ask(LIVE, 'who is out?').answer;
    if (out.length === 0) expect(a).toMatch(/No one has been dismissed yet/);
    else for (const p of out) expect(a).toContain(p);
    const lastW = LIVE.balls.filter((b) => b.wicket).at(-1)!;
    expect(ask(LIVE, 'last wicket').answer).toContain(lastW.dismissal!.playerOut);
  });
});

describe('partnership pairs and the opening stand', () => {
  // Runs between wickets (the wicket ball included) and the pair that batted through each stand.
  const stands = (balls: Ball[]): Array<{ runs: number; balls: number; pair: string[]; ended: boolean }> => {
    const out: Array<{ runs: number; balls: number; pair: string[]; ended: boolean }> = [];
    let cur: (typeof out)[number] | null = null;
    for (const b of balls) {
      cur ??= { runs: 0, balls: 0, pair: [b.batter, b.nonStriker], ended: false };
      cur.runs += b.total;
      if (b.legal) cur.balls += 1;
      if (b.wicket) {
        cur.ended = true;
        out.push(cur);
        cur = null;
      }
    }
    if (cur) out.push(cur);
    return out;
  };

  it('the opening partnership of the innings in play', () => {
    const open = stands(second)[0]!;
    const a = ask(FULL, 'opening partnership').answer;
    expect(a).toContain(`was ${open.runs} run`);
    expect(a).toContain(`from ${open.balls} ball`);
    for (const n of open.pair) expect(a).toContain(n);
    expect(ask(FULL, `opening partnership of ${teamName(first)}`).answer).toContain(`was ${stands(first)[0]!.runs} run`);
  });

  it('what two named batters added together, or that they did not bat together', () => {
    const s = stands(first)[1]!;
    const a = ask(FULL, `partnership between ${s.pair[0]} and ${s.pair[1]}`).answer;
    expect(a).toContain(`added ${s.runs} run`);
    expect(a).toContain(`from ${s.balls} ball`);
    const openers = stands(first)[0]!.pair;
    const last = first.at(-1)!.batter;
    if (!openers.includes(last)) expect(ask(FULL, `partnership of ${openers[0]} and ${last}`).answer).toMatch(/have not batted together/);
  });
});

describe('players', () => {
  it('lists both squads without a single digit', () => {
    const a = ask(FULL, 'list the players').answer;
    for (const code of [first[0]!.battingTeam, first[0]!.bowlingTeam]) for (const p of TEAM_BY_CODE[code]!.players) expect(a).toContain(p.name);
    expect(a).not.toMatch(/\d/);
  });

  it('who is yet to bat follows the batting innings', () => {
    const g = game('tools-full', 30);
    const batted = new Set([...distinct(g.balls, (b) => b.batter), ...distinct(g.balls, (b) => b.nonStriker)]);
    const a = ask(g, 'who is yet to bat?').answer;
    for (const p of TEAM_BY_CODE[g.balls[0]!.battingTeam]!.players) if (!batted.has(p.name)) expect(a).toContain(p.name);
    expect(a).not.toMatch(/\d/);
  });
});
