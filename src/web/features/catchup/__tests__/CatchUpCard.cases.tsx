import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { buildGameState } from '../../../../shared/scoreboard';
import type { CatchUpDTO } from '../../../../shared/types';
import { legalBalls, makeBall, makeMatch, mockFetch, renderApp } from '../../shared/__tests__/testkit';
import CatchUpCard from '../CatchUpCard';

const ROUTE = 'GET /api/matches/demo/catchup';

const result = (over: Partial<CatchUpDTO> = {}): CatchUpDTO => ({
  game: 1,
  innings: 1,
  fromOver: 1,
  toOver: 2,
  battingTeam: 'MUM',
  score: '24/1 (2.0 ov)',
  headline: 'Mumbai Monsoons made 24/1 in overs 1 to 2',
  points: ['Mumbai Monsoons added 24 runs and lost 1 wicket', 'Aarav Malhotra led the way with 15 off 9 balls', 'Bharath Vijay took 1 wicket for 10'],
  source: 'llm',
  lastSeq: 12,
  ...over,
});

const live = (n: number) => {
  const balls = legalBalls(n);
  return { balls, game: buildGameState(balls, 20) };
};

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('CatchUpCard', () => {
  it('asks nothing until the button is pressed', () => {
    const net = mockFetch({ [ROUTE]: { body: result() } });
    renderApp(<CatchUpCard />, { live: live(12) });
    expect(screen.getByRole('button', { name: 'Catch me up' })).toBeTruthy();
    expect(net.calls(ROUTE)).toHaveLength(0);
  });

  it('shows the headline, exactly three points, the span and an AI badge', async () => {
    const user = userEvent.setup();
    mockFetch({ [ROUTE]: { body: result({ points: [...result().points, 'A fourth point that is never shown']  }) } });
    renderApp(<CatchUpCard />, { live: live(12) });
    await user.click(screen.getByRole('button', { name: 'Catch me up' }));

    expect(await screen.findByText('Mumbai Monsoons made 24/1 in overs 1 to 2')).toBeTruthy();
    expect(within(screen.getByRole('list')).getAllByRole('listitem')).toHaveLength(3);
    expect(screen.getByText('AI')).toBeTruthy();
    expect(screen.getByText(/Covers overs 1 to 2 of the 1st innings/).textContent).toContain('24/1 (2.0 ov)');
    expect(document.querySelector('[aria-live="polite"]')?.textContent).toContain('Aarav Malhotra');
    expect(screen.queryByText('More overs have finished since.')).toBeNull();
  });

  it('has no AI badge for template text', async () => {
    const user = userEvent.setup();
    mockFetch({ [ROUTE]: { body: result({ source: 'template', fromOver: 3, toOver: 3 }) } });
    renderApp(<CatchUpCard />, { live: live(18) });
    await user.click(screen.getByRole('button', { name: 'Catch me up' }));
    expect(await screen.findByText(/Covers over 3 of/)).toBeTruthy();
    expect(screen.queryByText('AI')).toBeNull();
  });

  it('says when no over has finished and lets the fan check again', async () => {
    const user = userEvent.setup();
    const net = mockFetch({ [ROUTE]: { body: result({ points: [], headline: '', fromOver: 0, toOver: 0 }) } });
    renderApp(<CatchUpCard />, { live: live(3) });
    await user.click(screen.getByRole('button', { name: 'Catch me up' }));
    expect(await screen.findByText(/No over has finished yet/)).toBeTruthy();

    net.route(ROUTE, { body: result() });
    await user.click(screen.getByRole('button', { name: 'Check again' }));
    expect(await screen.findByText('Mumbai Monsoons made 24/1 in overs 1 to 2')).toBeTruthy();
  });

  it('shows an error with a retry that works', async () => {
    const user = userEvent.setup();
    const net = mockFetch({ [ROUTE]: { status: 500, body: { error: 'boom', message: 'boom' } } });
    renderApp(<CatchUpCard />, { live: live(12) });
    await user.click(screen.getByRole('button', { name: 'Catch me up' }));
    expect((await screen.findByRole('alert')).textContent).toContain('The server had a problem');

    net.route(ROUTE, { body: result() });
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('Mumbai Monsoons made 24/1 in overs 1 to 2')).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('tells the fan to wait when rate limited', async () => {
    const user = userEvent.setup();
    mockFetch({ [ROUTE]: { status: 429, body: { error: 'rate_limited', message: 'slow down', retryAfterSeconds: 7 } } });
    renderApp(<CatchUpCard />, { live: live(12) });
    await user.click(screen.getByRole('button', { name: 'Catch me up' }));
    expect(await screen.findByText('Too many requests. Try again in 7s.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy();
  });

  it('offers a prominent refresh once newer overs have closed', async () => {
    const user = userEvent.setup();
    const net = mockFetch({ [ROUTE]: { body: result() } });
    const { update } = renderApp(<CatchUpCard />, { live: live(12) });
    await user.click(screen.getByRole('button', { name: 'Catch me up' }));
    await screen.findByText(/Covers overs/);
    expect(screen.queryByText('More overs have finished since.')).toBeNull();

    update({ live: live(24) });
    expect(screen.getByText('More overs have finished since.')).toBeTruthy();

    net.route(ROUTE, { body: result({ toOver: 4, fromOver: 1, headline: 'Updated headline' }) });
    await user.click(screen.getByRole('button', { name: 'Refresh' }));
    expect(await screen.findByText('Updated headline')).toBeTruthy();
    expect(net.calls(ROUTE)).toHaveLength(2);
    expect(screen.queryByText('More overs have finished since.')).toBeNull();
  });

  it('resets when the game changes', async () => {
    const user = userEvent.setup();
    mockFetch({ [ROUTE]: { body: result() } });
    const { update } = renderApp(<CatchUpCard />, { live: live(12) });
    await user.click(screen.getByRole('button', { name: 'Catch me up' }));
    await screen.findByText(/Covers overs/);

    const balls = [makeBall({ seq: 500, game: 2 })];
    update({ live: { balls, game: buildGameState(balls, 20), match: makeMatch({ game: 2 }) } });
    await waitFor(() => expect(screen.queryByText(/Covers overs/)).toBeNull());
    expect(screen.getByRole('button', { name: 'Catch me up' })).toBeTruthy();
  });
});
