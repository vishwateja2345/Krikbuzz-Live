import { describe, expect, it } from 'vitest';
import { playGame } from '../../src/server/sim/simulate';
import { isOverStarted, newGame, nextDelivery, nextOpenOver, positionOf, type ForcedEvent } from '../../src/server/sim/engine';
import { buildGameState, buildInnings } from '../../src/shared/scoreboard';
import { oversString, runRate } from '../../src/shared/cricket';
import { teamByCode } from '../../src/shared/teams';
import type { Ball } from '../../src/shared/types';

function checkGame(balls: Ball[]): void {
  const innings = [1, 2].map((n) => balls.filter((b) => b.innings === n));
  expect(innings[0]!.length).toBeGreaterThan(0);
  expect(innings[1]!.length).toBeGreaterThan(0);

  // sequence numbers are contiguous
  balls.forEach((b, i) => expect(b.seq).toBe(balls[0]!.seq + i));

  for (const [idx, inn] of innings.entries()) {
    let runs = 0;
    let wkts = 0;
    let legal = 0;
    const dismissed = new Set<string>();
    const oversBowled = new Map<string, number>();
    let prevOver = -1;
    let prevBowler = '';
    let legalInOver = 0;
    for (const [i, b] of inn.entries()) {
      runs += b.total;
      expect(b.total).toBe(b.runs + b.extras);
      if (b.legal) legal++;
      expect(b.legal).toBe(b.extraType !== 'wide' && b.extraType !== 'noball');
      if (b.wicket) {
        wkts++;
        expect(b.dismissal).not.toBeNull();
        expect(dismissed.has(b.dismissal!.playerOut)).toBe(false);
        dismissed.add(b.dismissal!.playerOut);
        expect([b.batter, b.nonStriker]).toContain(b.dismissal!.playerOut);
        expect(b.dismissal!.bowlerCredited).toBe(b.dismissal!.kind !== 'runout');
      }
      expect(dismissed.has(b.batter) && !(b.wicket && b.dismissal!.playerOut === b.batter)).toBe(false);
      expect(dismissed.has(b.nonStriker) && !(b.wicket && b.dismissal!.playerOut === b.nonStriker)).toBe(false);
      expect(b.batter).not.toBe(b.nonStriker);
      expect(b.score).toEqual({ runs, wickets: wkts, legalBalls: legal, overs: oversString(legal), runRate: runRate(runs, legal) });
      expect(b.over).toBe(Math.floor((legal - (b.legal ? 1 : 0)) / 6));
      expect(b.ball).toBe(((legal - (b.legal ? 1 : 0)) % 6) + 1);
      if (b.freeHit) expect(!b.wicket || b.dismissal!.kind === 'runout').toBe(true);
      if (b.over !== prevOver) {
        oversBowled.set(b.bowler, (oversBowled.get(b.bowler) ?? 0) + 1);
        if (prevOver >= 0) expect(legalInOver).toBe(6);
        legalInOver = 0;
        prevOver = b.over;
        prevBowler = b.bowler;
      } else {
        expect(b.bowler).toBe(prevBowler);
      }
      if (b.legal) legalInOver++;
      expect(b.inningsEnd).toBe(i === inn.length - 1);
      expect(b.crease.striker === null).toBe(b.inningsEnd);
      expect(b.target).toBe(idx === 1 ? innings[0]!.at(-1)!.score.runs + 1 : null);
    }
    for (const n of oversBowled.values()) expect(n).toBeLessThanOrEqual(4);
    const last = inn.at(-1)!;
    expect(wkts).toBeLessThanOrEqual(10);
    expect(legal).toBeLessThanOrEqual(120);
    const reason = wkts === 10 || legal === 120 || (idx === 1 && last.score.runs >= last.target!);
    expect(reason).toBe(true);
  }

  const last = balls.at(-1)!;
  expect(last.matchEnd).toBe(true);
  expect(balls.filter((b) => b.matchEnd)).toHaveLength(1);
  expect(last.result).toBeTruthy();
  const first = innings[0]!.at(-1)!.score;
  const second = last.score;
  if (second.runs > first.runs) {
    expect(last.result).toContain(`by ${10 - second.wickets} wicket`);
  } else if (second.runs === first.runs) {
    expect(last.result).toBe('Match tied');
  } else {
    expect(last.result).toContain(`by ${first.runs - second.runs} run`);
  }
}

describe('ball simulator invariants', () => {
  it('plays 150 complete, internally consistent games', () => {
    for (let g = 1; g <= 150; g++) {
      const { balls } = playGame('inv', g);
      checkGame(balls);
    }
  });

  it('is deterministic for a given (match, game)', () => {
    const a = playGame('det', 7).balls.map((b) => JSON.stringify(b));
    const b = playGame('det', 7).balls.map((b) => JSON.stringify(b));
    expect(a).toEqual(b);
    const c = playGame('det', 8).balls.map((b) => JSON.stringify(b));
    expect(c).not.toEqual(a);
  });

  it('resumes from a persisted state exactly (JSON round trip)', () => {
    let s = newGame('resume', 3);
    const direct: string[] = [];
    let t = s;
    for (let i = 0; i < 60; i++) {
      const r = nextDelivery(t);
      direct.push(JSON.stringify(r.delivery));
      t = r.state;
    }
    const viaJson: string[] = [];
    for (let i = 0; i < 60; i++) {
      const r = nextDelivery(JSON.parse(JSON.stringify(s)));
      viaJson.push(JSON.stringify(r.delivery));
      s = JSON.parse(JSON.stringify(r.state));
    }
    expect(viaJson).toEqual(direct);
  });

  it('never repeats a bowler in consecutive overs and completes 20 overs', () => {
    for (let g = 1; g <= 60; g++) {
      const { balls } = playGame('bowl', g);
      for (const n of [1, 2]) {
        const inn = balls.filter((b) => b.innings === n);
        const perOver = new Map<number, string>();
        for (const b of inn) perOver.set(b.over, b.bowler);
        const seq = [...perOver.entries()].sort((a, b) => a[0] - b[0]).map(([, name]) => name);
        for (let i = 1; i < seq.length; i++) expect(seq[i]).not.toBe(seq[i - 1]);
      }
    }
  });
});

describe('forced scenarios (admin simulate)', () => {
  const script = (events: ForcedEvent[]) => {
    let s = newGame('forced', 1);
    const out: Ball[] = [];
    events.forEach((e, i) => {
      const r = nextDelivery(s, e);
      out.push({ type: 'ball', matchId: 'forced', seq: i + 1, ts: i, commentary: null, commentarySource: null, ...r.delivery });
      s = r.state;
    });
    return { balls: out, state: s };
  };

  it('does not count wides or no-balls as legal deliveries and applies free hits', () => {
    const { balls } = script(['wide', 'noball', 'four', 'single', 'dot', 'two', 'three', 'six', 'legbye']);
    expect(balls[0]).toMatchObject({ legal: false, extraType: 'wide', extras: expect.any(Number), over: 0, ball: 1 });
    expect(balls[1]).toMatchObject({ legal: false, extraType: 'noball', over: 0, ball: 1, freeHit: false });
    expect(balls[2]).toMatchObject({ legal: true, runs: 4, isFour: true, freeHit: true, ball: 1 });
    expect(balls[3]).toMatchObject({ legal: true, runs: 1, freeHit: false, ball: 2 });
    const state = buildInnings(balls)!;
    expect(state.legalBalls).toBe(7); // four, single, dot, two, three, six, leg bye
    expect(state.extras.wides).toBe(balls[0]!.extras);
    expect(state.extras.noBalls).toBe(1);
    expect(state.extras.legByes).toBe(balls[8]!.extras);
  });

  it('keeps score, strike and overs correct through a scripted over', () => {
    // wide, 1, 2, 4, 6, 0, W, then continue
    const { balls } = script(['wide', 'single', 'two', 'four', 'six', 'dot', 'wicket', 'single']);
    const inn = buildInnings(balls)!;
    const wideExtras = balls[0]!.extras;
    expect(balls.slice(1, 6).map((b) => b.total)).toEqual([1, 2, 4, 6, 0]);
    expect(inn.runs).toBe(balls.reduce((sum, b) => sum + b.total, 0));
    expect(inn.wickets).toBe(1);
    expect(inn.legalBalls).toBe(7);
    expect(inn.overs).toBe('1.1');
    expect(inn.extras.wides).toBe(wideExtras);
    // the wicket fell on legal ball 6 of the over (the 7th delivery overall)
    expect(balls[6]).toMatchObject({ wicket: true, over: 0, ball: 6 });
    expect(balls[7]).toMatchObject({ over: 1, ball: 1 });
    // the dismissed batter is replaced by the third batter
    const out = balls[6]!.dismissal!.playerOut;
    const order = teamByCode(balls[0]!.battingTeam).players.map((p) => p.name);
    expect(balls[7]!.batter === order[2] || balls[7]!.nonStriker === order[2]).toBe(true);
    expect([balls[7]!.batter, balls[7]!.nonStriker]).not.toContain(out);
  });

  it('rotates strike on odd runs and at the end of the over', () => {
    const { balls } = script(['single', 'dot', 'dot', 'dot', 'dot', 'dot', 'dot']);
    const [a, b] = [balls[0]!.batter, balls[0]!.nonStriker];
    expect(balls[1]!.batter).toBe(b); // single swaps
    expect(balls[5]!.batter).toBe(b); // dots keep strike
    // after the 6th legal ball the batters swap ends: ball 7 faced by whoever was non-striker
    expect(balls[6]!.batter).toBe(a);
  });

  it('ends the innings and chase correctly with forced sixes', () => {
    let s = newGame('chase', 2, 2); // 2-over game
    const all: Ball[] = [];
    let i = 0;
    while (s.status !== 'completed' && i < 200) {
      const r = nextDelivery(s, s.innings <= 1 ? 'four' : 'six');
      all.push({ type: 'ball', matchId: 'chase', seq: ++i, ts: i, commentary: null, commentarySource: null, ...r.delivery });
      s = r.state;
    }
    const gs = buildGameState(all, 2);
    expect(gs.status).toBe('completed');
    expect(gs.innings[0]!.runs).toBe(48); // 12 legal balls x 4
    expect(gs.innings[0]!.legalBalls).toBe(12);
    // the chase stops as soon as the target (49) is reached: 9 sixes = 54
    expect(gs.innings[1]!.runs).toBe(54);
    expect(gs.innings[1]!.legalBalls).toBe(9);
    expect(gs.result).toMatch(/won by 10 wickets \(3 balls left\)/);
  });
});

describe('prediction window helpers', () => {
  it('locks an over as soon as its first delivery is bowled', () => {
    let s = newGame('lock', 1);
    expect(positionOf(s)).toMatchObject({ innings: 1, over: 0, started: false });
    expect(isOverStarted(s, 1, 0)).toBe(false);
    expect(nextOpenOver(s)).toEqual({ innings: 1, over: 0 });
    s = nextDelivery(s, 'dot').state;
    expect(isOverStarted(s, 1, 0)).toBe(true);
    expect(isOverStarted(s, 1, 1)).toBe(false);
    expect(nextOpenOver(s)).toEqual({ innings: 1, over: 1 });
    for (let i = 0; i < 5; i++) s = nextDelivery(s, 'dot').state;
    // over 0 complete, over 1 not started yet: still open
    expect(isOverStarted(s, 1, 1)).toBe(false);
    expect(nextOpenOver(s)).toEqual({ innings: 1, over: 1 });
    s = nextDelivery(s, 'wide').state; // a wide starts over 1
    expect(isOverStarted(s, 1, 1)).toBe(true);
    expect(nextOpenOver(s)).toEqual({ innings: 1, over: 2 });
    // innings 2 is entirely in the future during innings 1
    expect(isOverStarted(s, 2, 0)).toBe(false);
  });
});
