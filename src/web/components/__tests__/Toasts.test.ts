// @vitest-environment jsdom
import { createElement as h } from 'react';
import { act, cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Ball, ServerEvent } from '../../../shared/types';
import { Emitter } from '../../emitter';
import { LiveContext } from '../../live/context';
import { resetServerClock } from '../../lib/serverClock';
import { makeBall, makeLive } from '../../lib/__tests__/fixtures';
import { MAX_TOASTS, TOAST_MS, toasts } from '../../state/toasts';
import { ToastViewport, useBallToasts } from '../Toasts';

const bowled = { kind: 'bowled', playerOut: 'Aarav Malhotra', fielder: null, bowlerCredited: true } as const;

function Root() {
  useBallToasts();
  return h(ToastViewport);
}

function setup() {
  const emitter = new Emitter<ServerEvent>();
  const live = makeLive([], { subscribe: (fn) => emitter.subscribe(fn) });
  const view = render(h(LiveContext.Provider, { value: live }, h(Root)));
  return { view, emit: (e: Ball) => act(() => emitter.emit(e)) };
}

const liveBall = (over: Partial<Ball> = {}) => makeBall({ ts: Date.now(), ...over });

beforeEach(() => {
  resetServerClock();
  vi.useFakeTimers();
});

afterEach(() => {
  cleanup();
  act(() => toasts.clear());
  vi.useRealTimers();
});

describe('ball toasts', () => {
  it('raises a red wicket toast, a purple six toast and a blue four toast for live balls', () => {
    const { view, emit } = setup();
    emit(liveBall({ seq: 1, wicket: true, dismissal: bowled, bowler: 'Bharath Vijay' }));
    emit(liveBall({ seq: 2, isSix: true, runs: 6, total: 6 }));
    emit(liveBall({ seq: 3, isFour: true, runs: 4, total: 4 }));
    const items = Array.from(view.container.querySelectorAll('.toast'));
    expect(items.map((t) => t.className.match(/toast--(\w+)/)![1])).toEqual(['wicket', 'six', 'four']);
    expect(items[0]!.textContent).toContain('Aarav Malhotra b Vijay');
    expect(items[1]!.textContent).toContain('Six');
    expect(items[2]!.textContent).toContain('Four');
  });

  it('has role=status on every toast and keeps the ones the announcer speaks silent', () => {
    const { emit } = setup();
    emit(liveBall({ seq: 1, isFour: true, runs: 4, total: 4 }));
    const toast = screen.getByRole('status');
    expect(toast.getAttribute('aria-live')).toBe('off');
  });

  it('ignores balls that are not live (replays after a reconnect) and ordinary balls', () => {
    const { view, emit } = setup();
    emit(makeBall({ seq: 1, ts: Date.now() - 60_000, wicket: true, dismissal: bowled }));
    emit(liveBall({ seq: 2, runs: 1, total: 1 }));
    expect(view.container.querySelectorAll('.toast')).toHaveLength(0);
  });

  it('stacks at most three toasts, dropping the oldest', () => {
    const { view, emit } = setup();
    for (let n = 1; n <= MAX_TOASTS + 2; n++) emit(liveBall({ seq: n, isFour: true, runs: 4, total: 4, batter: `Batter ${n}`, nonStriker: 'Rohan Deshmukh' }));
    const items = view.container.querySelectorAll('.toast');
    expect(items).toHaveLength(MAX_TOASTS);
    expect(items[0]!.textContent).toContain('B. 3');
    expect(items[MAX_TOASTS - 1]!.textContent).toContain('B. 5');
  });

  it('dismisses after four seconds', () => {
    const { view, emit } = setup();
    emit(liveBall({ seq: 1, isSix: true, runs: 6, total: 6 }));
    act(() => {
      vi.advanceTimersByTime(TOAST_MS - 1);
    });
    expect(view.container.querySelectorAll('.toast')).toHaveLength(1);
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(view.container.querySelectorAll('.toast')).toHaveLength(0);
  });

  it('can be dismissed by hand', async () => {
    vi.useRealTimers();
    const { view, emit } = setup();
    emit(liveBall({ seq: 1, isSix: true, runs: 6, total: 6 }));
    await userEvent.click(screen.getByRole('button', { name: 'Dismiss notification' }));
    expect(view.container.querySelectorAll('.toast')).toHaveLength(0);
  });
});

describe('system toasts', () => {
  it('shows a persistent update toast with a working Reload action, replaced by key', async () => {
    vi.useRealTimers();
    const reload = vi.fn();
    render(h(ToastViewport));
    act(() => {
      toasts.push({ key: 'sw-update', kind: 'info', text: 'Update available - reload', durationMs: null, action: { label: 'Reload', onClick: reload } });
      toasts.push({ key: 'sw-update', kind: 'info', text: 'Update available - reload', durationMs: null, action: { label: 'Reload', onClick: reload } });
    });
    expect(screen.getAllByText('Update available - reload')).toHaveLength(1);
    const toast = screen.getByRole('status');
    expect(toast.getAttribute('aria-live')).toBe('polite');
    await userEvent.click(within(toast).getByRole('button', { name: 'Reload' }));
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('keeps a persistent toast beyond the auto-dismiss time and auto-dismisses the offline-ready one', () => {
    render(h(ToastViewport));
    act(() => {
      toasts.push({ key: 'sw-update', kind: 'info', text: 'Update available - reload', durationMs: null });
      toasts.push({ kind: 'success', text: 'Ready to work offline' });
    });
    expect(screen.getAllByRole('status')).toHaveLength(2);
    act(() => {
      vi.advanceTimersByTime(TOAST_MS);
    });
    expect(screen.queryByText('Ready to work offline')).toBeNull();
    expect(screen.getByText('Update available - reload')).toBeTruthy();
  });
});
