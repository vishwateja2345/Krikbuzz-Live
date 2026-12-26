import { describe, expect, it } from 'vitest';
import { playGame } from '../../src/server/sim/simulate';
import { buildInsights, chaseWinPct, partnerships, phaseDefs, worm } from '../../src/shared/insights';
import { buildGameState } from '../../src/shared/scoreboard';
import type { Ball } from '../../src/shared/types';

const full = (seed: number): Ball[] => playGame('ins', seed, { startSeq: 1, startTs: 0 }).balls;
const inn = (balls: Ball[], n: number) => balls.filter((b) => b.innings === n);

describe('worm', () => {
  it('ends on the innings total and wickets, and only rises', () => {
    for (const g of [1, 2, 3]) {
      const balls = full(g);
      const state = buildGameState(balls);
      for (const card of state.innings) {
        const pts = worm(inn(balls, card.innings));
        const last = pts[pts.length - 1]!;
        expect(last.runs).toBe(card.runs);
        expect(last.wickets).toBe(card.wickets);
        expect(pts.reduce((s, p) => s + p.overWickets, 0)).toBe(card.wickets);
        pts.forEach((p, i) => i && expect(p.runs).toBeGreaterThanOrEqual(pts[i - 1]!.runs));
      }
    }
  });

  it('flags the over still being bowled', () => {
    const balls = inn(full(1), 1).slice(0, 8);
    const pts = worm(balls);
    expect(pts.map((p) => p.partial)).toEqual([false, true]);
  });
});

describe('phases', () => {
  it('splits a 20-over innings 6/9/5 and covers every run', () => {
    const defs = phaseDefs(20);
    expect(defs.map((d) => [d.fromOver, d.toOver])).toEqual([[1, 6], [7, 15], [16, 20]]);
    const balls = full(2);
    const game = buildGameState(balls);
    const ins = buildInsights(game, balls);
    game.innings.forEach((card, i) => {
      const stats = ins.phaseRows[i]!.stats;
      expect(stats.reduce((s, p) => s + (p?.runs ?? 0), 0)).toBe(card.runs);
      expect(stats.reduce((s, p) => s + (p?.wickets ?? 0), 0)).toBe(card.wickets);
      expect(stats.reduce((s, p) => s + (p?.legalBalls ?? 0), 0)).toBe(card.legalBalls);
    });
  });

  it('scales for shorter games and omits tiny ones', () => {
    expect(phaseDefs(10).map((d) => [d.fromOver, d.toOver])).toEqual([[1, 3], [4, 7], [8, 10]]);
    expect(phaseDefs(5)).toEqual([]);
  });

  it('marks a phase the innings never reached', () => {
    const balls = inn(full(1), 1).slice(0, 20);
    const ins = buildInsights(buildGameState(balls), balls);
    expect(ins.phaseRows[0]!.stats[2]).toBeNull();
  });
});

describe('partnerships', () => {
  it('adds up to the innings total and matches wicket count', () => {
    const balls = full(3);
    const game = buildGameState(balls);
    for (const card of game.innings) {
      const ps = partnerships(inn(balls, card.innings));
      expect(ps.reduce((s, p) => s + p.runs, 0)).toBe(card.runs);
      expect(ps.filter((p) => p.ended)).toHaveLength(card.wickets);
      expect(ps.every((p) => p.batters.length === 2)).toBe(true);
      ps.forEach((p, i) => expect(p.wicket).toBe(i + 1));
    }
  });
});

describe('chaseWinPct', () => {
  it('stays within 1..99', () => {
    expect(chaseWinPct(0, 60, 3)).toBe(99);
    expect(chaseWinPct(300, 6, 2)).toBe(1);
    expect(chaseWinPct(20, 0, 2)).toBe(1);
    expect(chaseWinPct(20, 30, 10)).toBe(1);
  });

  it('never rises as runs needed grow or wickets fall', () => {
    for (const balls of [0, 1, 12, 36, 72, 119, 120]) {
      for (let w = 0; w <= 10; w += 1) {
        let prev = 100;
        for (let need = 1; need <= 250; need += 1) {
          const p = chaseWinPct(need, balls, w);
          expect(p).toBeLessThanOrEqual(prev);
          prev = p;
        }
      }
      for (const need of [1, 30, 90, 160]) {
        let prev = 100;
        for (let w = 0; w <= 10; w += 1) {
          const p = chaseWinPct(need, balls, w);
          expect(p).toBeLessThanOrEqual(prev);
          prev = p;
        }
      }
    }
  });

  it('is roughly even for a par chase and favours a side needing little', () => {
    expect(chaseWinPct(170, 120, 0)).toBeGreaterThan(40);
    expect(chaseWinPct(170, 120, 0)).toBeLessThan(60);
    expect(chaseWinPct(10, 60, 2)).toBeGreaterThan(90);
  });
});

describe('chase estimate', () => {
  it('is null in the first innings and exact once completed', () => {
    const balls = full(1);
    const firstOnly = inn(balls, 1).slice(0, 30);
    expect(buildInsights(buildGameState(firstOnly), firstOnly).chase).toBeNull();

    const done = buildGameState(balls);
    const c = buildInsights(done, balls).chase!;
    const second = done.innings[1]!;
    const won = second.runs >= second.target!;
    const tied = second.runs === second.target! - 1 && second.runs === done.innings[0]!.runs;
    if (tied) expect([c.chasePct, c.defendPct]).toEqual([50, 50]);
    else expect([c.chasePct, c.defendPct]).toEqual(won ? [100, 0] : [0, 100]);
  });

  it('stays strictly between 0 and 100 while live', () => {
    const balls = full(2);
    const secondStart = balls.findIndex((b) => b.innings === 2);
    for (const n of [secondStart + 1, secondStart + 30, secondStart + 60]) {
      const part = balls.slice(0, n);
      if (part[part.length - 1]!.matchEnd) continue;
      const c = buildInsights(buildGameState(part), part).chase!;
      expect(c.state).toBe('live');
      expect(c.chasePct).toBeGreaterThanOrEqual(1);
      expect(c.chasePct).toBeLessThanOrEqual(99);
      expect(c.chasePct + c.defendPct).toBe(100);
    }
  });

  it('treats level scores as a tie', () => {
    const balls = full(1);
    const first = inn(balls, 1);
    const second = inn(balls, 2).map((b) => ({ ...b }));
    const total = first.reduce((s, b) => s + b.total, 0);
    const bumped = second.map((b) => ({ ...b, target: total + 1 }));
    const have = bumped.reduce((s, b) => s + b.total, 0);
    const last = bumped[bumped.length - 1]!;
    last.total += total - have;
    last.matchEnd = true;
    const all = [...first, ...bumped];
    const c = buildInsights(buildGameState(all), all).chase!;
    expect(c.state).toBe('tied');
  });
});
