// @vitest-environment jsdom
import { createElement as h } from 'react';
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildGameState } from '../../../shared/scoreboard';
import { ShareScore, shareScoreText } from '../ShareScore';
import { toasts } from '../../state/toasts';
import { makeBall, makeMatch } from '../../lib/__tests__/fixtures';

const balls = [makeBall({ seq: 1, runs: 4, total: 4, isFour: true, score: { runs: 4, wickets: 0, legalBalls: 1, overs: '0.1', runRate: 24 } })];
const game = buildGameState(balls, 20);
const match = makeMatch();

function setNav(nav: Record<string, unknown>) {
  for (const k of ['share', 'clipboard']) Object.defineProperty(navigator, k, { value: nav[k], configurable: true });
}

beforeEach(() => toasts.clear());
afterEach(() => {
  cleanup();
  setNav({});
});

describe('shareScoreText', () => {
  it('is null before the first ball and built from stored scores after', () => {
    expect(shareScoreText(match, buildGameState([], 20))).toBeNull();
    expect(shareScoreText(match, game)).toContain('4/0 (0.1 ov)');
  });
});

describe('ShareScore', () => {
  it('uses navigator.share with the score and origin', async () => {
    const share = vi.fn().mockResolvedValue(undefined);
    setNav({ share });
    render(h(ShareScore, { match, game }));
    await userEvent.click(screen.getByRole('button', { name: 'Share score' }));
    expect(share).toHaveBeenCalledWith({ text: expect.stringContaining('4/0'), url: window.location.origin });
  });

  it('links back to a non-demo match', async () => {
    const share = vi.fn().mockResolvedValue(undefined);
    setNav({ share });
    render(h(ShareScore, { match: { ...match, id: 'cup-final' }, game }));
    await userEvent.click(screen.getByRole('button', { name: 'Share score' }));
    expect(share).toHaveBeenCalledWith(expect.objectContaining({ url: `${window.location.origin}/?match=cup-final` }));
  });

  it('treats a cancelled share sheet as nothing happened', async () => {
    const writeText = vi.fn();
    setNav({ share: vi.fn().mockRejectedValue(new DOMException('x', 'AbortError')), clipboard: { writeText } });
    render(h(ShareScore, { match, game }));
    await userEvent.click(screen.getByRole('button', { name: 'Share score' }));
    expect(writeText).not.toHaveBeenCalled();
    expect(toasts.getSnapshot()).toHaveLength(0);
    expect(screen.queryByRole('textbox')).toBeNull();
  });

  it('falls back to the clipboard with a toast', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    setNav({ clipboard: { writeText } });
    render(h(ShareScore, { match, game }));
    await userEvent.click(screen.getByRole('button', { name: 'Share score' }));
    expect(writeText).toHaveBeenCalledWith(expect.stringContaining(window.location.origin));
    expect(toasts.getSnapshot()[0]?.text).toMatch(/copied/i);
  });

  it('shows a selectable field when nothing else works', async () => {
    setNav({});
    render(h(ShareScore, { match, game }));
    await userEvent.click(screen.getByRole('button', { name: 'Share score' }));
    const field = screen.getByRole('textbox', { name: /copy this text/i }) as HTMLTextAreaElement;
    expect(field.readOnly).toBe(true);
    expect(field.value).toContain(window.location.origin);
  });
});
