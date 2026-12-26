// @vitest-environment jsdom
import { createElement as h } from 'react';
import { act, cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import App from '../App';
import { AuthContext, type AuthApi } from '../auth/context';
import { DESKTOP_QUERY } from '../lib/useMediaQuery';
import { makeLive, simGame } from '../lib/__tests__/fixtures';
import { LiveContext, type LiveApi } from '../live/context';
import { toasts } from '../state/toasts';

// The feature panels belong to other modules and talk to the network; stand-ins keep this a test of the shell.
vi.mock('../features/predict/PredictPanel', async () => {
  const { createElement } = await import('react');
  return { default: () => createElement('section', { 'aria-label': 'Predictions' }, createElement('h2', null, 'Predict the over'), 'predict panel') };
});
vi.mock('../features/leaderboard/LeaderboardPanel', async () => {
  const { createElement } = await import('react');
  return { default: () => createElement('section', { 'aria-label': 'Leaderboard' }, createElement('h2', null, 'Leaderboard'), 'leaderboard panel') };
});
vi.mock('../features/chat/ChatPanel', async () => {
  const { createElement } = await import('react');
  return { default: () => createElement('section', { 'aria-label': 'Fan chat' }, createElement('h2', null, 'Fan chat'), 'chat panel') };
});
vi.mock('../features/ask/AskPanel', async () => {
  const { createElement } = await import('react');
  return { default: () => createElement('section', { 'aria-label': 'Ask the match' }, createElement('h2', null, 'Ask the match'), 'ask panel') };
});
vi.mock('../features/notify/NotifyButton', async () => {
  const { createElement } = await import('react');
  return { default: () => createElement('button', { type: 'button' }, 'Wicket alerts') };
});
vi.mock('../features/summary/InningsSummaryCard', async () => {
  const { createElement } = await import('react');
  return { default: () => createElement('section', { 'aria-label': 'Innings summary' }, 'innings summary') };
});

function setViewport(wide: boolean) {
  window.matchMedia = ((query: string) => ({
    matches: wide && query === DESKTOP_QUERY,
    media: query,
    onchange: null,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    addListener: () => undefined,
    removeListener: () => undefined,
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
}

const auth: AuthApi = {
  user: null,
  token: null,
  ready: true,
  login: async () => {
    throw new Error('unused');
  },
  signup: async () => {
    throw new Error('unused');
  },
  logout: () => undefined,
  openAuth: async () => false,
};

function renderApp(live: LiveApi) {
  return render(h(AuthContext.Provider, { value: auth }, h(LiveContext.Provider, { value: live }, h(App))));
}

const midGame = () => makeLive(simGame(1).slice(0, 45));

beforeEach(() => {
  localStorage.clear();
  document.title = '';
});

afterEach(() => {
  cleanup();
  act(() => toasts.clear());
  window.history.replaceState(null, '', '/');
});

describe('App on a phone', () => {
  beforeEach(() => setViewport(false));

  it.each([
    ['ask', 'Ask', 'ask panel'],
    ['predict', 'Predict', 'predict panel'],
    ['scorecard', 'Scorecard', null],
    ['CHAT', 'Chat', 'chat panel'],
  ])('opens the screen named by ?tab=%s (manifest shortcuts)', (tab, nav, text) => {
    window.history.replaceState(null, '', `/?tab=${tab}`);
    renderApp(midGame());
    expect(screen.getByRole('button', { name: nav }).getAttribute('aria-current')).toBe('page');
    expect(screen.getByRole('button', { name: 'Live' }).getAttribute('aria-current')).toBe(nav === 'Live' ? 'page' : null);
    if (text) expect(screen.getByText(text)).toBeTruthy();
  });

  it('ignores an unknown ?tab= value and does not steal focus on load', () => {
    window.history.replaceState(null, '', '/?tab=nonsense');
    renderApp(midGame());
    expect(screen.getByRole('button', { name: 'Live' }).getAttribute('aria-current')).toBe('page');
    expect(document.activeElement).toBe(document.body);
  });

  it('has the header, main and navigation landmarks, a skip link, and the pinned score', () => {
    const { container } = renderApp(midGame());
    expect(screen.getByRole('banner')).toBeTruthy();
    expect(screen.getByRole('main')).toBeTruthy();
    expect(screen.getByRole('navigation', { name: 'Match sections' })).toBeTruthy();
    const skip = screen.getByRole('link', { name: 'Skip to main content' });
    expect(skip.getAttribute('href')).toBe('#main');
    expect(container.querySelector('.sticky-score .score--compact')).toBeTruthy();
    expect(screen.queryByRole('tablist')).toBeNull();
  });

  it('moves focus to main from the skip link', async () => {
    renderApp(midGame());
    await userEvent.click(screen.getByRole('link', { name: 'Skip to main content' }));
    expect(document.activeElement).toBe(screen.getByRole('main'));
  });

  it('starts on Live: summary card first, then the situation and the ball feed', () => {
    renderApp(midGame());
    const live = screen.getByRole('region', { name: 'Live feed' });
    const parts = Array.from(live.children).map((el) => el.getAttribute('aria-label') ?? el.getAttribute('aria-labelledby') ?? el.tagName);
    expect(parts.slice(1)).toEqual(['Innings summary', 'Match situation', 'feed-title']);
    expect(screen.getByRole('list', { name: /ball by ball/i })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Live' }).getAttribute('aria-current')).toBe('page');
  });

  it('switches sections from the bottom nav, marks the current one and focuses its heading', async () => {
    renderApp(midGame());
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Scorecard' }));
    expect(screen.getByRole('button', { name: 'Scorecard' }).getAttribute('aria-current')).toBe('page');
    expect(screen.getByRole('button', { name: 'Live' }).getAttribute('aria-current')).toBeNull();
    expect(screen.getAllByRole('table').length).toBeGreaterThan(1);
    expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Scorecard' }));

    await user.click(screen.getByRole('button', { name: 'Predict' }));
    expect(screen.getByText('predict panel')).toBeTruthy();
    expect(screen.getByText('leaderboard panel')).toBeTruthy();
    expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Predict the over' }));

    await user.click(screen.getByRole('button', { name: 'Chat' }));
    expect(screen.getByText('chat panel')).toBeTruthy();
    expect(screen.queryByText('predict panel')).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Fan chat' }));

    await user.click(screen.getByRole('button', { name: 'Ask' }));
    expect(screen.getByText('ask panel')).toBeTruthy();
    expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Ask the match' }));
  });

  it('moves focus to the heading even when the current section is selected again', async () => {
    renderApp(midGame());
    const user = userEvent.setup();
    const heading = screen.getByRole('heading', { name: 'Live feed' });
    await user.click(screen.getByRole('button', { name: 'Live' }));
    expect(document.activeElement).toBe(heading);
    (document.activeElement as HTMLElement).blur();
    await user.click(screen.getByRole('button', { name: 'Live' }));
    expect(document.activeElement).toBe(heading);
  });

  it('updates the document title with the score', () => {
    const live = midGame();
    renderApp(live);
    const c = live.game.current!;
    expect(document.title).toBe(`${c.battingTeam} ${c.runs}/${c.wickets} (${c.overs}) - Krikbuzz Live`);
  });

  it('shows a loading skeleton while nothing is cached and hides the navigation', () => {
    const { container } = renderApp(makeLive([], { match: null, loading: true }));
    expect(container.querySelector('[aria-busy="true"]')).toBeTruthy();
    expect(screen.queryByRole('navigation')).toBeNull();
    expect(document.title).toBe('Krikbuzz Live');
  });

  it('shows an error with a Retry button that reloads', async () => {
    const refresh = vi.fn(async () => undefined);
    renderApp(makeLive([], { match: null, loading: false, error: 'Cannot reach the server. Check your connection.', refresh }));
    const alert = screen.getByRole('alert');
    expect(alert.textContent).toContain('Cannot reach the server. Check your connection.');
    await userEvent.click(within(alert).getByRole('button', { name: 'Retry' }));
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it('shows the offline banner above the stale scorecard', () => {
    renderApp(makeLive(simGame(1).slice(0, 12), { stale: true, connection: 'offline', updatedAt: new Date(2026, 11, 26, 19, 42).getTime() }));
    expect(screen.getAllByRole('status').some((s) => /^Offline - showing the scorecard saved at \d{1,2}:42/.test(s.textContent ?? ''))).toBe(true);
  });
});

describe('App on a large screen', () => {
  beforeEach(() => setViewport(true));

  it('opens the tab named by ?tab= in its own group and leaves the other group on its default', () => {
    window.history.replaceState(null, '', '/?tab=chat');
    renderApp(midGame());
    expect(screen.getByRole('tab', { name: 'Chat' }).getAttribute('aria-selected')).toBe('true');
    expect(screen.getByRole('tab', { name: 'Live' }).getAttribute('aria-selected')).toBe('true');
    expect(screen.getByText('chat panel')).toBeTruthy();
    cleanup();

    window.history.replaceState(null, '', '/?tab=scorecard');
    renderApp(midGame());
    expect(screen.getByRole('tab', { name: 'Scorecard' }).getAttribute('aria-selected')).toBe('true');
    expect(screen.getByRole('tab', { name: 'Predict' }).getAttribute('aria-selected')).toBe('true');
  });

  it('shows the full scoreboard, two tab groups and no bottom navigation', () => {
    const { container } = renderApp(midGame());
    expect(screen.queryByRole('navigation')).toBeNull();
    expect(screen.getByRole('tablist', { name: 'Match views' })).toBeTruthy();
    expect(screen.getByRole('tablist', { name: 'Fan zone' })).toBeTruthy();
    expect(screen.getByRole('complementary', { name: 'Fan zone' })).toBeTruthy();
    expect(container.querySelector('.layout--wide')).toBeTruthy();
    expect(container.querySelector('.sticky-score')).toBeNull();
    expect(container.querySelector('.scoreboard .situation')).toBeTruthy();
    expect(screen.getByRole('tab', { name: 'Live' }).getAttribute('aria-selected')).toBe('true');
    expect(screen.getByRole('tab', { name: 'Predict' }).getAttribute('aria-selected')).toBe('true');
    expect(screen.getByText('predict panel')).toBeTruthy();
    expect(screen.getByText('leaderboard panel')).toBeTruthy();
    expect(screen.queryByText('chat panel')).toBeNull();
  });

  it('moves between the fan-zone tabs with the arrow keys and keeps the main tab untouched', async () => {
    renderApp(midGame());
    const user = userEvent.setup();
    const predict = screen.getByRole('tab', { name: 'Predict' });
    predict.focus();
    await user.keyboard('{ArrowRight}');
    expect(document.activeElement).toBe(screen.getByRole('tab', { name: 'Chat' }));
    expect(screen.getByText('chat panel')).toBeTruthy();
    await user.keyboard('{End}');
    expect(document.activeElement).toBe(screen.getByRole('tab', { name: 'Ask' }));
    expect(screen.getByText('ask panel')).toBeTruthy();
    await user.keyboard('{ArrowRight}');
    expect(document.activeElement).toBe(predict);
    expect(screen.getByRole('tab', { name: 'Live' }).getAttribute('aria-selected')).toBe('true');
  });

  it('shows the scorecard in the main column from its tab', async () => {
    renderApp(midGame());
    await userEvent.click(screen.getByRole('tab', { name: 'Scorecard' }));
    expect(screen.getByRole('tab', { name: 'Scorecard' }).getAttribute('aria-selected')).toBe('true');
    expect(screen.getAllByRole('table').length).toBeGreaterThan(2);
    expect(screen.queryByRole('list', { name: /ball by ball/i })).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Scorecard' }));
  });
});
