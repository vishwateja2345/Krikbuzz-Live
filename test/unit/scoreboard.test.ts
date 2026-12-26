import { describe, expect, it } from 'vitest';
import { isOverStarted, newGame, nextDelivery, nextOpenOver, type ForcedEvent } from '../../src/server/sim/engine';
import { playGame, toBall } from '../../src/server/sim/simulate';
import { BALLS_PER_OVER, bucketOf, dismissalText, economy, oversString, predictionWindowAfter, requiredRate, runRate, scorePrediction, strikeRate } from '../../src/shared/cricket';
import { buildGameState, buildInnings, ballsOfLatestGame, describeBall, type InningsCard } from '../../src/shared/scoreboard';
import { TEAM_BY_CODE } from '../../src/shared/teams';
import type { Ball } from '../../src/shared/types';

/** Plays a scripted sequence of forced events on a fresh game and returns the balls. */
function script(events: ForcedEvent[], opts: { matchId?: string; game?: number; overs?: number } = {}): Ball[] {
  const matchId = opts.matchId ?? 'sb';
  let s = newGame(matchId, opts.game ?? 1, opts.overs ?? 20);
  const out: Ball[] = [];
  events.forEach((e, i) => {
    const r = nextDelivery(s, e);
    out.push(toBall(matchId, i + 1, i * 2500, r.delivery));
    s = r.state;
  });
  return out;
}
const dots = (n: number): ForcedEvent[] => Array.from({ length: n }, () => 'dot');
const inningsOf = (balls: Ball[], n: number) => balls.filter((b) => b.innings === n);

/**
 * An independent recomputation of an innings card straight from the cricket laws, written the slow way (one pass per
 * statistic, filtering the whole list for every player) so that it shares no accumulation logic with buildInnings().
 */
function oracle(balls: Ball[]) {
  const last = balls[balls.length - 1]!;
  const finished = last.inningsEnd;
  const roster = TEAM_BY_CODE[balls[0]!.battingTeam]!.players.map((p) => p.name);

  const appeared: string[] = [];
  const see = (n: string | null) => {
    if (n && !appeared.includes(n)) appeared.push(n);
  };
  for (const b of balls) {
    see(b.batter);
    see(b.nonStriker);
    if (b.dismissal) see(b.dismissal.playerOut);
  }
  if (!finished) {
    see(last.crease.striker);
    see(last.crease.nonStriker);
  }

  const batters = appeared.map((name, i) => {
    const mine = balls.filter((b) => b.batter === name);
    const runs = mine.reduce((s, b) => s + b.runs, 0);
    const faced = mine.filter((b) => b.extraType !== 'wide').length;
    const dismissal = balls.find((b) => b.dismissal?.playerOut === name);
    return {
      name,
      order: i + 1,
      runs,
      balls: faced,
      fours: mine.filter((b) => b.isFour).length,
      sixes: mine.filter((b) => b.isSix).length,
      out: dismissal !== undefined,
      howOut: dismissal ? dismissalText(dismissal.dismissal!, dismissal.bowler) : null,
      strikeRate: faced ? Math.round((runs / faced) * 10000) / 100 : 0,
    };
  });

  const chargedOf = (b: Ball) => b.runs + (b.extraType === 'wide' || b.extraType === 'noball' ? b.extras : 0);
  const bowlerNames = [...new Set(balls.map((b) => b.bowler))];
  const bowlers = bowlerNames.map((name) => {
    const mine = balls.filter((b) => b.bowler === name);
    const legal = mine.filter((b) => b.legal).length;
    const runs = mine.reduce((s, b) => s + chargedOf(b), 0);
    let maidens = 0;
    for (const over of new Set(mine.map((b) => b.over))) {
      const inOver = balls.filter((b) => b.over === over);
      expect(new Set(inOver.map((b) => b.bowler)).size, `over ${over} has one bowler`).toBe(1);
      if (inOver.filter((b) => b.legal).length >= BALLS_PER_OVER && inOver.every((b) => chargedOf(b) === 0)) maidens++;
    }
    return {
      name,
      legalBalls: legal,
      overs: oversString(legal),
      maidens,
      runs,
      wickets: mine.filter((b) => b.wicket && b.dismissal?.bowlerCredited).length,
      wides: mine.filter((b) => b.extraType === 'wide').reduce((s, b) => s + b.extras, 0),
      noBalls: mine.filter((b) => b.extraType === 'noball').length,
      dots: mine.filter((b) => b.legal && chargedOf(b) === 0).length,
      economy: economy(runs, legal),
    };
  });

  const sum = (f: (b: Ball) => number) => balls.reduce((s, b) => s + f(b), 0);
  const wides = sum((b) => (b.extraType === 'wide' ? b.extras : 0));
  const noBalls = sum((b) => (b.extraType === 'noball' ? b.extras : 0));
  const byes = sum((b) => (b.extraType === 'bye' ? b.extras : 0));
  const legByes = sum((b) => (b.extraType === 'legbye' ? b.extras : 0));
  const runs = sum((b) => b.total);
  const legalBalls = balls.filter((b) => b.legal).length;

  const fow: Array<{ wicket: number; runs: number; player: string; over: string; seq: number }> = [];
  balls.forEach((b, i) => {
    if (!b.wicket) return;
    fow.push({ wicket: fow.length + 1, runs: balls.slice(0, i + 1).reduce((s, x) => s + x.total, 0), player: b.dismissal!.playerOut, over: oversString(balls.slice(0, i + 1).filter((x) => x.legal).length), seq: b.seq });
  });
  const lastWicketAt = balls.map((b) => b.wicket).lastIndexOf(true);
  const since = balls.slice(lastWicketAt + 1);

  const overLines = [...new Set(balls.map((b) => b.over))]
    .sort((a, b) => a - b)
    .map((over) => {
      const inOver = balls.filter((b) => b.over === over);
      const legal = inOver.filter((b) => b.legal).length;
      const complete = legal >= BALLS_PER_OVER;
      return {
        over,
        runs: inOver.reduce((s, b) => s + b.total, 0),
        wickets: inOver.filter((b) => b.wicket).length,
        legalBalls: legal,
        complete,
        closed: complete || (finished && inOver.includes(last)),
        bowler: inOver[0]!.bowler,
        chips: inOver.length,
      };
    });

  return {
    runs,
    wickets: balls.filter((b) => b.wicket).length,
    legalBalls,
    overs: oversString(legalBalls),
    runRate: runRate(runs, legalBalls),
    extras: { wides, noBalls, byes, legByes, total: wides + noBalls + byes + legByes },
    batters,
    yetToBat: finished ? [] : roster.filter((n) => !appeared.includes(n)),
    bowlers,
    fow,
    overLines,
    partnership: { runs: since.reduce((s, b) => s + b.total, 0), balls: since.filter((b) => b.legal).length },
    striker: finished ? null : last.crease.striker,
    nonStriker: finished ? null : last.crease.nonStriker,
    bowler: last.bowler,
    target: last.target,
    finished,
    lastSeq: last.seq,
  };
}

/** The card, reduced to what the oracle computes (chips are compared by count, order of bowlers by name). */
function normalise(card: InningsCard) {
  return {
    ...card,
    batters: card.batters.map(({ ...b }) => b),
    bowlers: [...card.bowlers].sort((a, b) => a.name.localeCompare(b.name)),
    overLines: card.overLines.map(({ balls, ...o }) => ({ ...o, chips: balls.length })),
    innings: undefined,
    battingTeam: undefined,
    bowlingTeam: undefined,
  };
}
const normaliseOracle = (o: ReturnType<typeof oracle>) => ({ ...o, bowlers: [...o.bowlers].sort((a, b) => a.name.localeCompare(b.name)), innings: undefined, battingTeam: undefined, bowlingTeam: undefined });

function expectCard(balls: Ball[], label: string) {
  const card = buildInnings(balls)!;
  expect(normalise(card), label).toEqual(normaliseOracle(oracle(balls)));
  // the card must also agree with the score snapshot the simulator stored on the last ball
  const last = balls[balls.length - 1]!;
  expect(card.runs, label).toBe(last.score.runs);
  expect(card.wickets, label).toBe(last.score.wickets);
  expect(card.legalBalls, label).toBe(last.score.legalBalls);
  expect(card.overs, label).toBe(last.score.overs);
  expect(card.runRate, label).toBe(last.score.runRate);
  expect(card.innings).toBe(balls[0]!.innings);
  expect(card.battingTeam).toBe(balls[0]!.battingTeam);
  expect(card.bowlingTeam).toBe(balls[0]!.bowlingTeam);
  expect(card.batters.map((b) => b.order)).toEqual(card.batters.map((_, i) => i + 1));
  expect(card.extras.total + card.batters.reduce((s, b) => s + b.runs, 0)).toBe(card.runs);
  expect(card.overLines.reduce((s, o) => s + o.runs, 0)).toBe(card.runs);
  expect(card.bowlers.reduce((s, b) => s + b.runs, 0) + card.extras.byes + card.extras.legByes).toBe(card.runs);
}

describe('scoreboard figures match a brute-force recomputation', () => {
  it('on 40 complete simulated games, both innings, and on prefixes that stop mid-over or mid-innings', () => {
    for (let g = 1; g <= 40; g++) {
      const { balls } = playGame('sb-brute', g);
      for (const n of [1, 2]) {
        const inn = inningsOf(balls, n);
        expectCard(inn, `game ${g} innings ${n}`);
        for (let cut = 1; cut < inn.length; cut += 7) expectCard(inn.slice(0, cut), `game ${g} innings ${n} first ${cut} balls`);
      }
    }
  });

  it('on very short games (1 and 2 overs) where overs and innings end quickly', () => {
    for (let g = 1; g <= 30; g++) {
      for (const overs of [1, 2]) {
        const { balls } = playGame('sb-short', g, { oversPerInnings: overs });
        for (const n of [1, 2]) expectCard(inningsOf(balls, n), `game ${g} (${overs} overs) innings ${n}`);
      }
    }
  });

  it('on forced games full of extras, wickets and boundaries', () => {
    const wild: ForcedEvent[] = ['wide', 'noball', 'four', 'bye', 'legbye', 'wicket', 'six', 'wide', 'wide', 'single', 'two', 'three', 'dot', 'noball', 'wicket', 'legbye', 'bye', 'four', 'six', 'wide'];
    for (let round = 0; round < 12; round++) {
      const events = Array.from({ length: 150 }, (_, i) => wild[(i * 7 + round * 3) % wild.length]!);
      const balls = script(events, { matchId: `sb-wild-${round}` });
      const first = inningsOf(balls, 1);
      expect(first.length).toBeGreaterThan(20);
      expectCard(first, `wild ${round}`);
      for (let cut = 3; cut < first.length; cut += 5) expectCard(first.slice(0, cut), `wild ${round} first ${cut}`);
    }
  });
});

describe('scoreboard edge cases', () => {
  it('credits a maiden when an over has only byes and leg byes (they are not charged to the bowler)', () => {
    const balls = script(['bye', 'legbye', 'dot', 'dot', 'dot', 'dot']);
    const card = buildInnings(balls)!;
    const bowler = card.bowlers[0]!;
    expect(bowler).toMatchObject({ legalBalls: 6, overs: '1.0', maidens: 1, runs: 0, dots: 6, wickets: 0, economy: 0 });
    expect(card.runs).toBe(balls.reduce((s, b) => s + b.total, 0));
    expect(card.runs).toBeGreaterThan(1); // the team still got the byes
    expect(card.extras.byes + card.extras.legByes).toBe(card.runs);
    expect(card.overLines[0]).toMatchObject({ complete: true, closed: true, legalBalls: 6 });
  });

  it('does not credit a maiden when a wide or a no-ball is bowled in the over, even if every other ball is a dot', () => {
    for (const extra of ['wide', 'noball'] as const) {
      const balls = script([extra, ...dots(6)]);
      const card = buildInnings(balls)!;
      expect(card.bowlers[0], extra).toMatchObject({ legalBalls: 6, maidens: 0 });
      expect(card.bowlers[0]!.runs, extra).toBeGreaterThanOrEqual(1);
      expect(card.overLines[0], extra).toMatchObject({ complete: true, legalBalls: 6 });
      expect(card.overLines[0]!.balls).toHaveLength(7);
    }
  });

  it('counts a no-ball as a ball faced but not as a legal delivery, and charges its extra to the bowler', () => {
    const balls = script(['noball', 'four']);
    const card = buildInnings(balls)!;
    expect(balls[0]).toMatchObject({ legal: false, extraType: 'noball', runs: 0, extras: 1, wicket: false });
    const striker = card.batters[0]!;
    expect(striker).toMatchObject({ runs: 4, balls: 2, fours: 1 }); // the no-ball was faced (a wide would not be)
    expect(card.bowlers[0]).toMatchObject({ legalBalls: 1, runs: 5, noBalls: 1 });
    expect(card.extras).toEqual({ wides: 0, noBalls: 1, byes: 0, legByes: 0, total: 1 });
  });

  it('does not count a wide as a ball faced, and counts its runs only against the bowler and the extras', () => {
    const balls = script(['wide', 'single']);
    const card = buildInnings(balls)!;
    expect(card.batters[0]).toMatchObject({ runs: 1, balls: 1 });
    expect(card.extras.wides).toBe(balls[0]!.extras);
    expect(card.bowlers[0]).toMatchObject({ wides: balls[0]!.extras, runs: balls[0]!.extras + 1, legalBalls: 1 });
  });

  it('records a run out (free hit after a no-ball) against the right batter and not against the bowler', () => {
    const balls = script(['noball', 'wicket']);
    const w = balls[1]!;
    expect(w).toMatchObject({ freeHit: true, wicket: true });
    expect(w.dismissal).toMatchObject({ kind: 'runout', bowlerCredited: false });
    const card = buildInnings(balls)!;
    const out = card.batters.find((b) => b.name === w.dismissal!.playerOut)!;
    expect(out).toMatchObject({ out: true, howOut: expect.stringMatching(/^run out \(/) });
    expect(card.batters.filter((b) => b.out)).toHaveLength(1);
    expect(card.wickets).toBe(1);
    expect(card.bowlers[0]!.wickets).toBe(0);
    expect(card.fow).toEqual([{ wicket: 1, runs: w.score.runs, player: w.dismissal!.playerOut, over: w.score.overs, seq: 2 }]);
    expect(card.partnership).toEqual({ runs: 0, balls: 0 });
    expectCard(balls, 'noball + run out');
  });

  it('cuts an innings short mid-over: the over is closed but not complete, no maiden, nobody left to bat', () => {
    const balls = script(Array.from({ length: 10 }, () => 'wicket'));
    const inn = inningsOf(balls, 1);
    expect(inn).toHaveLength(10);
    const card = buildInnings(inn)!;
    expect(card).toMatchObject({ wickets: 10, finished: true, legalBalls: 10, overs: '1.4', striker: null, nonStriker: null, yetToBat: [] });
    expect(card.overLines.map((o) => [o.over, o.legalBalls, o.complete, o.closed])).toEqual([[0, 6, true, true], [1, 4, false, true]]);
    expect(card.bowlers.reduce((s, b) => s + b.maidens, 0)).toBeLessThanOrEqual(1);
    expect(card.batters).toHaveLength(11);
    expect(card.batters.filter((b) => b.out)).toHaveLength(10);
    expect(card.fow.map((f) => f.wicket)).toEqual(range(1, 10));
    expect(card.fow.at(-1)!.over).toBe('1.4');
    expectCard(inn, 'ten in ten');
  });

  it('shows the incoming batter at the crease after a wicket on the last ball, with a fresh partnership', () => {
    const balls = script([...dots(5), 'wicket']);
    const card = buildInnings(balls)!;
    expect(card.wickets).toBe(1);
    expect(card.partnership).toEqual({ runs: 0, balls: 0 });
    expect(card.striker).toBe(balls.at(-1)!.crease.striker);
    expect(card.batters.map((b) => b.name)).toContain(card.striker);
    expect(card.batters.map((b) => b.name)).toContain(card.nonStriker);
    expect(card.overLines[0]).toMatchObject({ complete: true, wickets: 1 });
    const incoming = card.batters.find((b) => !b.out && b.balls === 0);
    expect(incoming).toBeDefined();
    expect(card.yetToBat).toHaveLength(11 - card.batters.length);
    expectCard(balls, 'wicket on ball six');
  });

  it('computes the chase maths in a game state and the result only when the match is over', () => {
    const { balls } = playGame('sb-chase', 5);
    const innings1 = inningsOf(balls, 1);
    const innings2 = inningsOf(balls, 2);
    const mid = buildGameState([...innings1, ...innings2.slice(0, 20)]);
    expect(mid.status).toBe('in_progress');
    expect(mid.result).toBeNull();
    const target = innings1.at(-1)!.score.runs + 1;
    const c2 = innings2[19]!;
    const ballsLeft = 120 - c2.score.legalBalls;
    expect(mid.chase).toEqual({ target, runsNeeded: Math.max(target - c2.score.runs, 0), ballsLeft, requiredRate: requiredRate(Math.max(target - c2.score.runs, 0), ballsLeft) });
    expect(mid.teams).toEqual([innings1[0]!.battingTeam, innings2[0]!.battingTeam]);
    expect(mid.lastSeq).toBe(c2.seq);

    const done = buildGameState(balls);
    expect(done.status).toBe('completed');
    expect(done.result).toBe(balls.at(-1)!.result);
    expect(done.innings).toHaveLength(2);
    expect(done.current).toBe(done.innings[1]);

    const first = buildGameState(innings1.slice(0, 10));
    expect(first).toMatchObject({ status: 'in_progress', chase: null, result: null, game: 5 });
    expect(first.innings).toHaveLength(1);
    expect(buildGameState([])).toEqual({ game: 0, teams: [], innings: [], current: null, status: 'not_started', result: null, lastSeq: 0, chase: null });
    expect(buildInnings([])).toBeNull();
  });

  it('builds the scoreboard of the latest game only when balls of several games are mixed', () => {
    const g1 = playGame('sb-multi', 1).balls;
    const g2 = playGame('sb-multi', 2, { startSeq: g1.length + 1 }).balls;
    expect(ballsOfLatestGame([...g1, ...g2.slice(0, 30)])).toEqual(g2.slice(0, 30));
    expect(ballsOfLatestGame([])).toEqual([]);
    const state = buildGameState([...g1, ...g2.slice(0, 30)]);
    expect(state.game).toBe(2);
    expect(state.lastSeq).toBe(g2[29]!.seq);
    expect(state.status).toBe('in_progress');
  });

  it('describes a ball in one line', () => {
    const balls = script(['six', 'wide', 'wicket']);
    expect(describeBall(balls[0]!)).toMatch(/^0\.1 \w+ to \w+, SIX$/);
    expect(describeBall(balls[1]!)).toMatch(/, wide/);
    expect(describeBall(balls[2]!)).toMatch(/, OUT, /);
  });
});

describe('forced events and the prediction window', () => {
  it('a forced no-ball scores nothing off the bat and is never a wicket (admin simulate "noball")', () => {
    for (const prefix of [[], ['single'], ['noball'], ['four', 'wide']] as ForcedEvent[][]) {
      const balls = script([...prefix, 'noball', 'dot']);
      const nb = balls[prefix.length]!;
      expect(nb, prefix.join(',')).toMatchObject({ extraType: 'noball', legal: false, runs: 0, extras: 1, total: 1, wicket: false, dismissal: null });
    }
  });

  it('forced bye, leg bye and wide produce the matching extra type and no runs off the bat', () => {
    const balls = script(['bye', 'legbye', 'wide']);
    expect(balls.map((b) => [b.extraType, b.runs, b.legal])).toEqual([['bye', 0, true], ['legbye', 0, true], ['wide', 0, false]]);
    for (const b of balls) expect(b.total).toBe(b.extras);
  });

  it('predictionWindowAfter() agrees with the server nextOpenOver() after every ball of simulated games', () => {
    for (let g = 1; g <= 25; g++) {
      let s = newGame('sb-window', g);
      const { balls } = playGame('sb-window', g);
      for (const b of balls) {
        const step = nextDelivery(s);
        s = step.state;
        if (b.matchEnd) {
          expect(predictionWindowAfter(b)).toEqual({ innings: 1, over: 0 });
          break;
        }
        expect(predictionWindowAfter(b), `game ${g} ball ${b.seq} (${b.innings}.${b.over}.${b.ball})`).toEqual(nextOpenOver(s));
        // and an over is locked exactly when the server says so
        expect(isOverStarted(s, b.innings, b.over)).toBe(true);
      }
    }
    expect(predictionWindowAfter(undefined)).toEqual({ innings: 1, over: 0 });
  });

  it('predictionWindowAfter() ends the game after the last over of the second innings and honours shorter games', () => {
    const forced = Object.fromEntries(Array.from({ length: 400 }, (_, i) => [i, 'dot' as ForcedEvent]));
    const lastOfSecond = playGame('sb-two-overs', 1, { oversPerInnings: 2, forced }).balls.filter((b) => b.innings === 2).at(-1)!;
    expect(lastOfSecond.matchEnd).toBe(true);
    const mid = { ...lastOfSecond, matchEnd: false, inningsEnd: false, over: 1 };
    expect(predictionWindowAfter(mid, 2)).toBeNull();
    expect(predictionWindowAfter({ ...mid, innings: 1 }, 2)).toEqual({ innings: 2, over: 0 });
    expect(predictionWindowAfter({ ...mid, over: 0 }, 2)).toEqual({ innings: 2, over: 1 });
  });

  it('buckets and points stay consistent for every run total', () => {
    for (let runs = 0; runs <= 40; runs++) {
      const b = bucketOf(runs);
      expect(b).toBe(runs <= 5 ? '0-5' : runs <= 10 ? '6-10' : '11+');
      expect(scorePrediction(b, b)).toBe(10);
    }
    expect(strikeRate(1, 3)).toBe(33.33);
  });
});

function range(a: number, b: number): number[] {
  return Array.from({ length: b - a + 1 }, (_, i) => a + i);
}
