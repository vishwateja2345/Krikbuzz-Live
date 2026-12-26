// @vitest-environment jsdom
import { createElement as h } from 'react';
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Ball, ServerEvent } from '../../../shared/types';
import { Emitter } from '../../emitter';
import { LiveContext } from '../../live/context';
import { resetServerClock } from '../../lib/serverClock';
import { makeBall, makeLive } from '../../lib/__tests__/fixtures';
import { Announcer } from '../Announcer';

const bowled = { kind: 'bowled', playerOut: 'Aarav Malhotra', fielder: null, bowlerCredited: true } as const;

function setup(balls: Ball[] = []) {
  const emitter = new Emitter<ServerEvent>();
  const live = makeLive(balls, { subscribe: (fn) => emitter.subscribe(fn) });
  const view = render(h(LiveContext.Provider, { value: live }, h(Announcer)));
  const region = view.container.querySelector('[aria-live="polite"]') as HTMLElement;
  const emit = (e: ServerEvent) => act(() => emitter.emit(e));
  return { region, emit, emitter };
}

const liveBall = (over: Partial<Ball> = {}) => makeBall({ ts: Date.now(), ...over });

beforeEach(() => {
  localStorage.clear();
  resetServerClock();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('Announcer', () => {
  it('renders one visually hidden polite live region', () => {
    const { region } = setup();
    expect(region).toBeTruthy();
    expect(region.className).toContain('sr-only');
    expect(region.getAttribute('aria-live')).toBe('polite');
    expect(region.textContent).toBe('');
  });

  it('announces a live wicket, a six and a four', () => {
    const { region, emit } = setup();
    emit(liveBall({ seq: 1, wicket: true, dismissal: bowled, score: { runs: 54, wickets: 1, legalBalls: 38, overs: '6.2', runRate: 8.5 } }));
    emit(liveBall({ seq: 2, isSix: true, runs: 6, total: 6 }));
    emit(liveBall({ seq: 3, isFour: true, runs: 4, total: 4 }));
    const lines = Array.from(region.querySelectorAll('p')).map((p) => p.textContent);
    expect(lines[0]).toBe('Wicket! Aarav Malhotra is out, bowled. Mumbai Monsoons 54 for 1.');
    expect(lines[1]).toMatch(/^Six! /);
    expect(lines[2]).toMatch(/^Four! /);
  });

  it('stays silent for ordinary balls unless "every ball" is on', () => {
    const { region, emit } = setup();
    emit(liveBall({ seq: 1, runs: 1, total: 1 }));
    expect(region.textContent).toBe('');
    localStorage.setItem('kb.announceEveryBall', '1');
    emit(liveBall({ seq: 2, runs: 1, total: 1, over: 0, ball: 2, bowler: 'Rajat Pawar' }));
    expect(region.textContent).toBe('0.2. Pawar to Malhotra, 1 run.');
  });

  it('announces the end of an over with the runs of that over, counting the balls already shown', () => {
    const earlier = [1, 2, 3, 4, 5].map((n) => makeBall({ seq: n, over: 3, ball: n, runs: 2, total: 2 }));
    const { region, emit } = setup(earlier);
    emit(liveBall({ seq: 6, over: 3, ball: 6, runs: 1, total: 1, score: { runs: 40, wickets: 1, legalBalls: 24, overs: '4.0', runRate: 10 } }));
    expect(region.textContent).toBe('End of over 4. 11 runs. Mumbai Monsoons 40 for 1.');
  });

  it('announces a new innings summary and the match result', () => {
    const { region, emit } = setup();
    emit({
      type: 'innings_summary',
      matchId: 'demo',
      summary: { matchId: 'demo', game: 1, innings: 1, battingTeam: 'MUM', score: '175/5', headline: 'Malhotra anchors a big total', highlights: ['a', 'b', 'c'], source: 'template', ts: Date.now() },
    });
    emit(liveBall({ seq: 9, innings: 2, over: 19, ball: 6, inningsEnd: true, matchEnd: true, result: 'Chennai Chargers won by 3 wickets', battingTeam: 'CHE', bowlingTeam: 'MUM' }));
    const text = region.textContent!;
    expect(text).toContain('Innings summary. Malhotra anchors a big total');
    expect(text).toContain('Match over. Chennai Chargers won by 3 wickets');
  });

  it('never speaks balls replayed after a reconnect', () => {
    const { region, emit } = setup();
    emit(makeBall({ seq: 1, ts: Date.now() - 120_000, wicket: true, dismissal: bowled }));
    emit(makeBall({ seq: 2, ts: Date.now() - 20_000, isSix: true, runs: 6, total: 6 }));
    expect(region.textContent).toBe('');
  });

  it('keeps only the latest few messages and clears them after a while', () => {
    vi.useFakeTimers();
    const { region, emit } = setup();
    for (let n = 1; n <= 7; n++) emit(liveBall({ seq: n, isFour: true, runs: 4, total: 4 }));
    expect(region.querySelectorAll('p')).toHaveLength(4);
    act(() => {
      vi.advanceTimersByTime(10_000);
    });
    expect(region.textContent).toBe('');
  });

  it('stops listening when unmounted', () => {
    const { emitter } = setup();
    expect(emitterSize(emitter)).toBe(1);
    cleanup();
    expect(emitterSize(emitter)).toBe(0);
  });
});

function emitterSize(e: Emitter<ServerEvent>): number {
  return (e as unknown as { handlers: Set<unknown> }).handlers.size;
}
