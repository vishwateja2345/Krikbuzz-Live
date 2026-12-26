import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { buildGameState } from '../../../../shared/scoreboard';
import type { InningsSummaryDTO } from '../../../../shared/types';
import { legalBalls, mockFetch, renderApp } from '../../shared/__tests__/testkit';
import InningsSummaryCard from '../InningsSummaryCard';

const SUMMARIES = 'GET /api/matches/demo/summaries';

const summary = (over: Partial<InningsSummaryDTO> = {}): InningsSummaryDTO => ({
  matchId: 'demo',
  game: 1,
  innings: 1,
  battingTeam: 'MUM',
  score: '168/7 (20.0)',
  headline: 'Mumbai Monsoons post a competitive 168',
  highlights: ['Aarav Malhotra made 54 off 31', 'Nikhil Sawant took 3 wickets', 'Eleven sixes in the innings'],
  source: 'llm',
  ts: 1_000,
  ...over,
});

const LIVE = { balls: legalBalls(3) };

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('InningsSummaryCard', () => {
  it('renders nothing while there is no summary', async () => {
    const net = mockFetch({ [SUMMARIES]: { body: { summaries: [] } } });
    const { container } = renderApp(<InningsSummaryCard />, { live: LIVE });

    await waitFor(() => expect(net.calls(SUMMARIES)).toHaveLength(1));
    expect(container.innerHTML).toBe('');
  });

  it('loads the summaries of the current game', async () => {
    const net = mockFetch({ [SUMMARIES]: { body: { summaries: [summary()] } } });
    renderApp(<InningsSummaryCard />, { live: LIVE });

    expect(await screen.findByText('Mumbai Monsoons post a competitive 168')).toBeTruthy();
    expect(net.calls(SUMMARIES)[0]?.query).toBe('?game=1');
  });

  it('shows the newest summary with its score, exactly three highlights and an AI badge', async () => {
    mockFetch({
      [SUMMARIES]: {
        body: {
          summaries: [
            summary(),
            summary({ innings: 2, battingTeam: 'CHE', score: '171/5 (19.2)', headline: 'Chennai Chargers chase it down', ts: 2_000 }),
          ],
        },
      },
    });
    renderApp(<InningsSummaryCard />, { live: LIVE });

    expect(await screen.findByText('Chennai Chargers chase it down')).toBeTruthy();
    expect(screen.queryByText('Mumbai Monsoons post a competitive 168')).toBeNull();
    expect(screen.getByRole('region', { name: 'Innings summary' })).toBeTruthy();
    expect(screen.getByText('AI summary')).toBeTruthy();
    expect(screen.getByText(/2nd innings: Chennai Chargers/).textContent).toContain('171/5 (19.2)');
    expect(within(screen.getByRole('list')).getAllByRole('listitem').map((li) => li.textContent)).toEqual([
      'Aarav Malhotra made 54 off 31',
      'Nikhil Sawant took 3 wickets',
      'Eleven sixes in the innings',
    ]);
  });

  it('labels template summaries as automatic and never shows more than three highlights', async () => {
    mockFetch({ [SUMMARIES]: { body: { summaries: [summary({ source: 'template', highlights: ['One', 'Two', 'Three', 'Four'] })] } } });
    renderApp(<InningsSummaryCard />, { live: LIVE });

    expect(await screen.findByText('Auto summary')).toBeTruthy();
    expect(screen.queryByText('AI summary')).toBeNull();
    expect(screen.getAllByRole('listitem')).toHaveLength(3);
  });

  it('ignores summaries of other games', async () => {
    const net = mockFetch({ [SUMMARIES]: { body: { summaries: [summary({ game: 2 })] } } });
    const { container } = renderApp(<InningsSummaryCard />, { live: LIVE });

    await waitFor(() => expect(net.calls(SUMMARIES)).toHaveLength(1));
    expect(container.innerHTML).toBe('');
  });

  it('does not ask for summaries before a game has started', () => {
    const net = mockFetch({ [SUMMARIES]: { body: { summaries: [] } } });
    const { container } = renderApp(<InningsSummaryCard />, { live: { game: buildGameState([], 20) } });
    expect(net.calls(SUMMARIES)).toHaveLength(0);
    expect(container.innerHTML).toBe('');
  });

  it('appears when a summary event arrives and leaves the announcing to the global Announcer', async () => {
    mockFetch({ [SUMMARIES]: { body: { summaries: [] } } });
    const { live, container } = renderApp(<InningsSummaryCard />, { live: LIVE });
    await waitFor(() => expect(container.innerHTML).toBe(''));

    act(() => live.emit({ type: 'innings_summary', matchId: 'demo', summary: summary() }));

    expect(await screen.findByText('Mumbai Monsoons post a competitive 168')).toBeTruthy();
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(container.querySelector('[aria-live], [role="status"], [role="alert"]')).toBeNull();
    expect(screen.queryByText(/New 1st innings summary/)).toBeNull();
  });

  it('is a level-3 section, because it sits under the "Live feed" heading', async () => {
    mockFetch({ [SUMMARIES]: { body: { summaries: [summary()] } } });
    renderApp(<InningsSummaryCard />, { live: LIVE });
    expect((await screen.findByRole('heading', { name: 'Innings summary' })).tagName).toBe('H3');
  });

  it('replaces the card with a newer innings summary', async () => {
    mockFetch({ [SUMMARIES]: { body: { summaries: [summary()] } } });
    const { live } = renderApp(<InningsSummaryCard />, { live: LIVE });
    await screen.findByText('Mumbai Monsoons post a competitive 168');

    act(() =>
      live.emit({
        type: 'innings_summary',
        matchId: 'demo',
        summary: summary({ innings: 2, battingTeam: 'CHE', headline: 'Chennai Chargers chase it down', ts: 5_000, source: 'template' }),
      }),
    );

    expect(await screen.findByText('Chennai Chargers chase it down')).toBeTruthy();
    expect(screen.getByText('Auto summary')).toBeTruthy();
    expect(screen.queryByText('Mumbai Monsoons post a competitive 168')).toBeNull();
  });

  it('can be dismissed, and comes back for the next summary', async () => {
    const user = userEvent.setup();
    mockFetch({ [SUMMARIES]: { body: { summaries: [summary()] } } });
    const { live, container } = renderApp(<InningsSummaryCard />, { live: LIVE });
    await screen.findByText('Mumbai Monsoons post a competitive 168');

    await user.click(screen.getByRole('button', { name: 'Dismiss innings summary' }));
    expect(container.innerHTML).toBe('');

    act(() => live.emit({ type: 'innings_summary', matchId: 'demo', summary: summary({ innings: 2, headline: 'Second innings done', ts: 9_000 }) }));
    expect(await screen.findByText('Second innings done')).toBeTruthy();
  });

  it('does not show a summary twice when its event repeats one the server already listed', async () => {
    mockFetch({ [SUMMARIES]: { body: { summaries: [summary()] } } });
    const { live } = renderApp(<InningsSummaryCard />, { live: LIVE });
    await screen.findByText('Mumbai Monsoons post a competitive 168');

    act(() => live.emit({ type: 'innings_summary', matchId: 'demo', summary: summary() }));
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(screen.getAllByText('Mumbai Monsoons post a competitive 168')).toHaveLength(1);
  });
});
