// @vitest-environment jsdom
import { createElement as h } from 'react';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { buildGameState } from '../../../../shared/scoreboard';
import { makeMatch, simGame } from '../../../lib/__tests__/fixtures';
import { lineColor } from '../colors';
import MatchInsights from '../MatchInsights';
import { spreadLabels } from '../WormChart';

afterEach(cleanup);

const balls = simGame(1);
const mid = balls.slice(0, balls.findIndex((b) => b.innings === 2) + 40);

function view(b = balls, over = {}) {
  const game = buildGameState(b);
  return render(h(MatchInsights, { game, balls: b, match: makeMatch(), ...over }));
}

describe('MatchInsights', () => {
  it('shows an empty state before any ball', () => {
    view([]);
    expect(screen.getByText(/fills in as soon as the first over/)).toBeTruthy();
    expect(screen.queryByRole('slider')).toBeNull();
  });

  it('renders the worm, labelled estimate, phase and partnership tables', () => {
    view(mid);
    expect(screen.getByRole('img', { name: /Run progression by over/ })).toBeTruthy();
    expect(screen.getByText('Estimate')).toBeTruthy();
    expect(screen.getByText(/runs needed/)).toBeTruthy();
    const phases = screen.getByRole('table', { name: /by phase/ });
    expect(within(phases).getByText('Powerplay')).toBeTruthy();
    expect(screen.getAllByRole('table', { name: /(Chargers|Monsoons) partnerships/ })).toHaveLength(2);
  });

  it('first innings has no win estimate', () => {
    view(balls.filter((b) => b.innings === 1).slice(0, 30));
    expect(screen.getByText(/starts once the chase begins/)).toBeTruthy();
  });

  it('shows the final result without an estimate once completed', () => {
    view();
    expect(screen.getByText('Final')).toBeTruthy();
    expect(screen.queryByText('Estimate')).toBeNull();
  });

  it('scrubbing reads out both teams at that over', () => {
    view(mid);
    const slider = screen.getByRole('slider');
    fireEvent.change(slider, { target: { value: '3' } });
    expect(screen.getByText('After over 3')).toBeTruthy();
    expect(slider.getAttribute('aria-valuetext')).toMatch(/After over 3: [A-Z]{3} \d+\/\d+, [A-Z]{3} \d+\/\d+/);
  });

  it('omits phases for short matches', () => {
    view(mid, { oversPerInnings: 5 });
    expect(screen.getByText(/matches of 10 overs or more/)).toBeTruthy();
  });

  it('keeps the line colours readable on the dark surface', () => {
    expect(lineColor('#000000')).not.toBe('#000000');
    expect(lineColor('#eab308')).toBe('#eab308');
    expect(lineColor('red')).toBeNull();
  });
});

describe('spreadLabels', () => {
  it('separates close line ends and keeps their order', () => {
    const out = spreadLabels([100, 101]);
    expect(out[1]! - out[0]!).toBeGreaterThanOrEqual(14);
    expect(out[0]!).toBeLessThan(out[1]!);
  });
});
