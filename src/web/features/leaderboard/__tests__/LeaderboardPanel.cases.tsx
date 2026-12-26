import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { LeaderboardEntry } from '../../../../shared/types';
import { makeUser, mockFetch, renderApp } from '../../shared/__tests__/testkit';
import LeaderboardPanel from '../LeaderboardPanel';

const entry = (rank: number, userId: string, name: string, points: number, correct = 0, near = 0): LeaderboardEntry => ({
  rank,
  userId,
  name,
  points,
  correct,
  near,
  scored: correct + near,
});

const ROUTE = 'GET /api/matches/demo/leaderboard';
const TOP = [entry(1, 'u9', 'Meera', 40, 4, 0), entry(2, 'u2', 'Karan', 33, 3, 1), entry(3, 'u3', 'Isha', 20, 2, 0)];

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('LeaderboardPanel', () => {
  it('shows a loading state, then a captioned table with the requested limit', async () => {
    const net = mockFetch({ [ROUTE]: { body: { leaderboard: TOP, me: null, updatedAt: 1 } } });
    renderApp(<LeaderboardPanel />);

    expect(screen.getByRole('heading', { name: 'Leaderboard', level: 2 })).toBeTruthy();
    expect(screen.getByRole('status').getAttribute('aria-busy')).toBe('true');

    const table = await screen.findByRole('table', { name: /Prediction leaderboard/ });
    expect(within(table).getAllByRole('columnheader').map((h) => h.textContent)).toEqual(['Rank', 'Fan', 'Points', 'Exact', 'Near']);
    const rows = within(table).getAllByRole('row').slice(1);
    expect(rows.map((r) => within(r).getAllByRole('cell')[0]?.textContent)).toEqual(['1', '2', '3']);
    expect(within(rows[0]!).getByText('Meera')).toBeTruthy();
    expect(within(rows[0]!).getByText('4 exact, 0 near')).toBeTruthy();
    expect(net.requests[0]?.query).toBe('?limit=20');
  });

  it('highlights the signed-in fan inside the list', async () => {
    mockFetch({ [ROUTE]: { body: { leaderboard: TOP, me: TOP[1], updatedAt: 1 } } });
    renderApp(<LeaderboardPanel />, { auth: { user: makeUser({ id: 'u2', name: 'Karan' }) } });

    const mine = (await screen.findByText('Karan')).closest('tr');
    expect(mine?.getAttribute('aria-current')).toBe('true');
    expect(within(mine as HTMLElement).getByText('You')).toBeTruthy();
    expect(screen.getByText('Meera').closest('tr')?.hasAttribute('aria-current')).toBe(false);
    expect(screen.getAllByText('You')).toHaveLength(1);
  });

  it('pins the fan below the list when they are outside the top', async () => {
    mockFetch({ [ROUTE]: { body: { leaderboard: TOP, me: entry(42, 'u1', 'Asha', 3, 0, 1), updatedAt: 1 } } });
    renderApp(<LeaderboardPanel />, { auth: { user: makeUser({ id: 'u1' }) } });

    const pinned = (await screen.findByText('Asha')).closest('tr') as HTMLElement;
    expect(pinned.getAttribute('aria-current')).toBe('true');
    expect(within(pinned).getAllByRole('cell')[0]?.textContent).toBe('42');
    const table = screen.getByRole('table');
    expect(within(table).getAllByRole('row').at(-1)).toBe(pinned);
  });

  it('does not highlight anyone for a signed-out visitor', async () => {
    mockFetch({ [ROUTE]: { body: { leaderboard: TOP, me: null, updatedAt: 1 } } });
    renderApp(<LeaderboardPanel />);
    await screen.findByRole('table');
    expect(document.querySelector('[aria-current="true"]')).toBeNull();
  });

  it('counts the pinned fan in the table caption and uses the singular for one fan', async () => {
    mockFetch({ [ROUTE]: { body: { leaderboard: [], me: entry(1, 'u1', 'Asha', 0), updatedAt: 1 } } });
    renderApp(<LeaderboardPanel />, { auth: { user: makeUser({ id: 'u1' }) } });
    expect(await screen.findByRole('table', { name: 'Prediction leaderboard, 1 fan. Your row is highlighted.' })).toBeTruthy();
    cleanup();

    mockFetch({ [ROUTE]: { body: { leaderboard: TOP, me: entry(42, 'u1', 'Asha', 3), updatedAt: 1 } } });
    renderApp(<LeaderboardPanel />, { auth: { user: makeUser({ id: 'u1' }) } });
    expect(await screen.findByRole('table', { name: 'Prediction leaderboard, top 4 fans. Your row is highlighted.' })).toBeTruthy();
  });

  it('replaces the rows when a leaderboard event arrives and keeps the pinned fan', async () => {
    mockFetch({ [ROUTE]: { body: { leaderboard: TOP, me: entry(42, 'u1', 'Asha', 3), updatedAt: 1 } } });
    const { live } = renderApp(<LeaderboardPanel />, { auth: { user: makeUser({ id: 'u1' }) } });
    await screen.findByText('Meera');

    act(() =>
      live.emit({
        type: 'leaderboard',
        matchId: 'demo',
        leaderboard: [entry(1, 'u3', 'Isha', 50, 5, 0), entry(2, 'u9', 'Meera', 40, 4, 0)],
        scoredOver: { game: 1, innings: 1, over: 3 },
      }),
    );

    const names = screen.getAllByRole('row').slice(1).map((r) => r.querySelector('.lb__name')?.textContent);
    expect(names).toEqual(['Isha', 'Meera', 'Asha']);
    expect(screen.queryByText('Karan')).toBeNull();
  });

  it('refetches after an over when signed in, so the fan row stays current', async () => {
    const net = mockFetch({ [ROUTE]: { body: { leaderboard: TOP, me: entry(42, 'u1', 'Asha', 3), updatedAt: 1 } } });
    const { live } = renderApp(<LeaderboardPanel />, { auth: { user: makeUser({ id: 'u1' }) } });
    await screen.findByText('Asha');

    net.route(ROUTE, { body: { leaderboard: TOP, me: entry(17, 'u1', 'Asha', 13, 1, 1), updatedAt: 2 } });
    act(() =>
      live.emit({
        type: 'over',
        matchId: 'demo',
        over: { matchId: 'demo', game: 1, innings: 1, over: 3, runs: 9, wickets: 0, legalBalls: 6, complete: true, bucket: '6-10', bowler: 'X', ts: 0 },
        prediction: { innings: 1, over: 4 },
      }),
    );

    await waitFor(() => expect(screen.getByText('Asha').closest('tr')?.textContent).toContain('17'));
    expect(net.calls(ROUTE)).toHaveLength(2);
  });

  it('does not refetch after an over for a signed-out visitor', async () => {
    const net = mockFetch({ [ROUTE]: { body: { leaderboard: TOP, me: null, updatedAt: 1 } } });
    const { live } = renderApp(<LeaderboardPanel />);
    await screen.findByRole('table');

    act(() =>
      live.emit({
        type: 'over',
        matchId: 'demo',
        over: { matchId: 'demo', game: 1, innings: 1, over: 3, runs: 9, wickets: 0, legalBalls: 6, complete: true, bucket: '6-10', bowler: 'X', ts: 0 },
        prediction: null,
      }),
    );
    expect(net.calls(ROUTE)).toHaveLength(1);
  });

  it('shows an empty state before anything is scored', async () => {
    mockFetch({ [ROUTE]: { body: { leaderboard: [], me: null, updatedAt: 1 } } });
    renderApp(<LeaderboardPanel />);
    expect(await screen.findByText('No predictions have been scored yet')).toBeTruthy();
    expect(screen.queryByRole('table')).toBeNull();
  });

  it('shows an error with a retry that loads the table', async () => {
    const user = userEvent.setup();
    let calls = 0;
    mockFetch({
      [ROUTE]: () => {
        calls += 1;
        return calls === 1 ? { status: 500, body: { error: 'internal', message: 'boom' } } : { body: { leaderboard: TOP, me: null, updatedAt: 1 } };
      },
    });
    renderApp(<LeaderboardPanel />);

    expect((await screen.findByRole('alert')).textContent).toContain('The server had a problem');
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByRole('table')).toBeTruthy();
  });
});
