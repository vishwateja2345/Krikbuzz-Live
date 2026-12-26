// @vitest-environment jsdom
import { createElement as h } from 'react';
import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it } from 'vitest';
import { buildGameState } from '../../../shared/scoreboard';
import { ScorecardView } from '../ScorecardView';
import { makeMatch, simGame } from '../../lib/__tests__/fixtures';
import { teamLabel } from '../../lib/format';

afterEach(cleanup);

const match = makeMatch();

/** First innings up to a few balls after the second wicket falls. */
function afterTwoWickets() {
  const all = simGame(1);
  let wickets = 0;
  const idx = all.findIndex((b) => b.wicket && ++wickets === 2);
  return all.slice(0, idx + 6);
}
describe('ScorecardView', () => {
  it('asks for the first ball when there is nothing to show', () => {
    render(h(ScorecardView, { game: buildGameState([]), match }));
    expect(screen.getByText(/first ball/)).toBeTruthy();
  });

  it('renders semantic batting and bowling tables with captions, scopes and a scrollable labelled region', () => {
    const game = buildGameState(afterTwoWickets());
    const card = game.current!;
    const batting = teamLabel(match, card.battingTeam).name;
    const bowling = teamLabel(match, card.bowlingTeam).name;
    render(h(ScorecardView, { game, match }));

    const batTable = screen.getByRole('table', { name: `${batting} batting` });
    expect(within(batTable).getAllByRole('columnheader').map((c) => c.textContent)).toEqual(['Batter', 'How out', 'R', 'B', '4s', '6s', 'SR']);
    expect(within(batTable).getAllByRole('rowheader')).toHaveLength(card.batters.length);
    expect(within(batTable).getAllByRole('columnheader').every((c) => c.getAttribute('scope') === 'col')).toBe(true);

    const bowlTable = screen.getByRole('table', { name: `${bowling} bowling` });
    expect(within(bowlTable).getAllByRole('columnheader').map((c) => c.textContent)).toEqual(['Bowler', 'O', 'M', 'R', 'W', 'Econ']);
    expect(within(bowlTable).getAllByRole('rowheader')).toHaveLength(card.bowlers.length);

    const region = screen.getByRole('region', { name: `${batting} batting scorecard, scrollable` });
    expect(region.getAttribute('tabindex')).toBe('0');
    expect(region.contains(batTable)).toBe(true);
    expect(screen.getByRole('region', { name: `${bowling} bowling scorecard, scrollable` }).getAttribute('tabindex')).toBe('0');
  });

  it('shows how batters were out, who is not out, the striker, yet to bat, extras, total and fall of wickets', () => {
    const game = buildGameState(afterTwoWickets());
    const card = game.current!;
    render(h(ScorecardView, { game, match }));
    const batTable = screen.getByRole('table', { name: /batting$/ });
    const how = Array.from(batTable.querySelectorAll('td.scorecard__how')).map((td) => td.textContent);
    expect(how).toEqual(card.batters.map((b) => (b.out ? b.howOut : 'not out')));
    expect(how.filter((t) => t !== 'not out').length).toBeGreaterThanOrEqual(2);
    // phones read the same text under the name
    const inline = Array.from(batTable.querySelectorAll('.scorecard__how-inline')).map((s) => s.textContent);
    expect(inline).toEqual(how);
    expect(within(batTable).getByRole('rowheader', { name: new RegExp(`^${card.striker}\\*`) })).toBeTruthy();
    expect(screen.getByText(/^Extras \d+/)).toBeTruthy();
    expect(screen.getByText(`${card.runs}/${card.wickets} (${card.overs} overs)`)).toBeTruthy();
    expect(screen.getByText('Yet to bat:').parentElement!.textContent).toContain(card.yetToBat[0]!);
    expect(screen.getByText('Fall of wickets:').parentElement!.textContent).toContain(`1-${card.fow[0]!.runs} (${card.fow[0]!.player}`);
  });

  it('follows the live innings, and lets the viewer switch with a segmented control', async () => {
    const all = simGame(1);
    const firstSecond = all.findIndex((b) => b.innings === 2);
    const game = buildGameState(all.slice(0, firstSecond + 25));
    const [first, second] = game.innings;
    render(h(ScorecardView, { game, match }));
    const group = screen.getByRole('group', { name: 'Choose innings' });
    const buttons = within(group).getAllByRole('button');
    expect(buttons.map((b) => b.getAttribute('aria-pressed'))).toEqual(['false', 'true']);
    expect(screen.getByRole('table', { name: `${teamLabel(match, second!.battingTeam).name} batting` })).toBeTruthy();

    await userEvent.click(buttons[0]!);
    expect(within(group).getAllByRole('button').map((b) => b.getAttribute('aria-pressed'))).toEqual(['true', 'false']);
    expect(screen.getByRole('table', { name: `${teamLabel(match, first!.battingTeam).name} batting` })).toBeTruthy();
    expect(screen.queryByText('Yet to bat:')).toBeNull();
  });

  it('renders every prefix of a whole game without errors', () => {
    const all = simGame(2);
    for (let n = 1; n <= all.length; n += 11) {
      const { unmount } = render(h(ScorecardView, { game: buildGameState(all.slice(0, n)), match }));
      unmount();
    }
  });
});
