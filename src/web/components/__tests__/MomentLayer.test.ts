// @vitest-environment jsdom
import { createElement as h } from 'react';
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Ball, ServerEvent } from '../../../shared/types';
import { Emitter } from '../../emitter';
import { LiveContext } from '../../live/context';
import { resetServerClock } from '../../lib/serverClock';
import { makeBall, makeLive } from '../../lib/__tests__/fixtures';
import { setMatchAnimations } from '../../state/settings';
import { MOMENT_MS, MomentLayer } from '../MomentLayer';
import { RollingScore } from '../RollingScore';

const bowled = { kind: 'bowled', playerOut: 'Aarav Malhotra', fielder: null, bowlerCredited: true } as const;
const liveBall = (over: Partial<Ball> = {}) => makeBall({ ts: Date.now(), ...over });
const four = (seq = 1) => liveBall({ seq, isFour: true, runs: 4, total: 4 });
const six = (seq = 2) => liveBall({ seq, isSix: true, runs: 6, total: 6 });
const out = (seq = 3) => liveBall({ seq, wicket: true, dismissal: bowled });

function setup() {
  const emitter = new Emitter<ServerEvent>();
  const live = makeLive([], { subscribe: (fn) => emitter.subscribe(fn) });
  const view = render(h(LiveContext.Provider, { value: live }, h(MomentLayer)));
  return { view, emit: (e: Ball) => act(() => emitter.emit(e)), layer: () => view.container.querySelector('.moment') };
}

function mockMotion(reduce: boolean) {
  window.matchMedia = ((query: string) => ({
    matches: reduce && query.includes('reduce'),
    media: query,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  })) as unknown as typeof window.matchMedia;
}

beforeEach(() => {
  localStorage.clear();
  resetServerClock();
  vi.useFakeTimers();
  mockMotion(false);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('MomentLayer', () => {
  it('picks the scene and lettering from the live delivery and hides from assistive tech', () => {
    const { emit, layer } = setup();
    emit(four());
    expect(layer()!.className).toContain('moment--four');
    expect(layer()!.textContent).toBe('FOUR');
    expect(layer()!.getAttribute('aria-hidden')).toBe('true');
    emit(six());
    expect(layer()!.textContent).toBe('SIX');
    emit(out());
    expect(layer()!.textContent).toBe('OUT');
    expect(layer()!.querySelectorAll('.moment__stump')).toHaveLength(3);
  });

  it('stays silent for replays and ordinary balls', () => {
    const { emit, layer } = setup();
    emit(makeBall({ seq: 1, ts: Date.now() - 60_000, isSix: true }));
    emit(liveBall({ seq: 2, runs: 1, total: 1 }));
    expect(layer()).toBeNull();
  });

  it('lets a newer event replace the current one and cleans up after it ends', () => {
    const { emit, layer } = setup();
    emit(four());
    const first = layer();
    act(() => void vi.advanceTimersByTime(MOMENT_MS - 100));
    emit(six());
    expect(layer()).not.toBe(first);
    expect(layer()!.className).toContain('moment--six');
    act(() => void vi.advanceTimersByTime(MOMENT_MS - 100));
    expect(layer()).not.toBeNull();
    act(() => void vi.advanceTimersByTime(100));
    expect(layer()).toBeNull();
  });

  it('renders nothing with reduced motion or when switched off', () => {
    mockMotion(true);
    const reduced = setup();
    reduced.emit(four());
    expect(reduced.layer()).toBeNull();
    cleanup();
    mockMotion(false);
    act(() => setMatchAnimations(false));
    const off = setup();
    off.emit(four());
    expect(off.layer()).toBeNull();
  });

  it('renders nothing without a LiveProvider', () => {
    const { container } = render(h(MomentLayer));
    expect(container.innerHTML).toBe('');
  });
});

describe('RollingScore', () => {
  it('exposes the plain value once and marks only the changed characters', () => {
    const { container, rerender } = render(h(RollingScore, { value: '145/3', className: 'score__runs' }));
    expect(container.textContent).toBe('145/3');
    expect(container.querySelectorAll('[data-prev]')).toHaveLength(0);
    rerender(h(RollingScore, { value: '146/3', className: 'score__runs' }));
    expect(container.textContent).toBe('146/3');
    const rolled = container.querySelectorAll('[data-prev]');
    expect(rolled).toHaveLength(1);
    expect(rolled[0]!.getAttribute('data-prev')).toBe('5');
    rerender(h(RollingScore, { value: '146/4', className: 'score__runs' }));
    expect(container.textContent).toBe('146/4');
  });
});
