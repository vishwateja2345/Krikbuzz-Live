// @vitest-environment jsdom
import { createElement as h } from 'react';
import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it } from 'vitest';
import { BallFeed, FEED_PAGE } from '../BallFeed';
import { makeBall, simGame } from '../../lib/__tests__/fixtures';

afterEach(cleanup);

const dismissal = { kind: 'bowled', playerOut: 'Aarav Malhotra', fielder: null, bowlerCredited: true } as const;

function sampleBalls() {
  return [
    makeBall({ seq: 1, over: 0, ball: 1, bowler: 'Rajat Pawar', batter: 'Aarav Malhotra', commentary: 'Defended back to the bowler.', commentarySource: 'template' }),
    makeBall({ seq: 2, over: 0, ball: 2, bowler: 'Rajat Pawar', runs: 4, total: 4, isFour: true, score: { runs: 4, wickets: 0, legalBalls: 2, overs: '0.2', runRate: 12 }, commentary: 'Cracked through the covers.', commentarySource: 'llm' }),
    makeBall({ seq: 3, over: 0, ball: 3, bowler: 'Rajat Pawar', wicket: true, dismissal, score: { runs: 4, wickets: 1, legalBalls: 3, overs: '0.3', runRate: 8 } }),
    makeBall({ seq: 4, over: 0, ball: 4, bowler: 'Rajat Pawar', extraType: 'wide', legal: false, extras: 1, total: 1, score: { runs: 5, wickets: 1, legalBalls: 3, overs: '0.3', runRate: 10 } }),
    makeBall({ seq: 5, over: 0, ball: 4, bowler: 'Rajat Pawar', runs: 1, total: 1, score: { runs: 6, wickets: 1, legalBalls: 4, overs: '0.4', runRate: 9 } }),
    makeBall({ seq: 6, over: 0, ball: 5, bowler: 'Rajat Pawar', score: { runs: 6, wickets: 1, legalBalls: 5, overs: '0.5', runRate: 7.2 } }),
    makeBall({ seq: 7, over: 0, ball: 6, bowler: 'Rajat Pawar', runs: 2, total: 2, score: { runs: 8, wickets: 1, legalBalls: 6, overs: '1.0', runRate: 8 } }),
  ];
}

describe('BallFeed', () => {
  it('shows the empty state before the first ball', () => {
    render(h(BallFeed, { balls: [] }));
    expect(screen.getByText('Waiting for the first ball')).toBeTruthy();
  });

  it('lists balls newest first with notation, names and outcome', () => {
    render(h(BallFeed, { balls: sampleBalls() }));
    const list = screen.getByRole('list', { name: /ball by ball/i });
    const rows = within(list).getAllByRole('listitem');
    expect(rows[0]!.textContent).toContain('End of over 1 - 8 runs - MUM 8/1');
    expect(rows[1]!.textContent).toContain('0.6');
    expect(within(rows[rows.length - 1]!).getByText('0.1')).toBeTruthy();
    expect(screen.getAllByText('Pawar to Malhotra').length).toBeGreaterThan(0);
    expect(screen.getByText('FOUR')).toBeTruthy();
  });

  it('highlights wickets with text, not colour alone', () => {
    const { container } = render(h(BallFeed, { balls: sampleBalls() }));
    const wicketRow = container.querySelector('.feed__row--wicket');
    expect(wicketRow).toBeTruthy();
    expect(wicketRow!.textContent).toContain('WICKET (bowled)');
  });

  it('badges only LLM commentary as AI', () => {
    render(h(BallFeed, { balls: sampleBalls() }));
    const badges = screen.getAllByLabelText('AI generated commentary');
    expect(badges).toHaveLength(1);
    expect(badges[0]!.closest('li')!.textContent).toContain('Cracked through the covers.');
  });

  it('caps the rendered rows and reveals more on request', async () => {
    const balls = simGame(1).slice(0, 150);
    render(h(BallFeed, { balls }));
    const items = () => within(screen.getByRole('list', { name: /ball by ball/i })).getAllByRole('listitem');
    expect(items()).toHaveLength(FEED_PAGE);
    await userEvent.click(screen.getByRole('button', { name: /show earlier/i }));
    expect(items().length).toBeGreaterThan(FEED_PAGE);
  });

  it('shows counts and keeps summary rows only under All', async () => {
    render(h(BallFeed, { balls: sampleBalls() }));
    const group = screen.getByRole('group', { name: /filter balls/i });
    expect(within(group).getByRole('button', { name: /^All 7$/ }).getAttribute('aria-pressed')).toBe('true');
    await userEvent.click(within(group).getByRole('button', { name: /^Wickets 1$/ }));
    const rows = within(screen.getByRole('list', { name: /ball by ball/i })).getAllByRole('listitem');
    expect(rows).toHaveLength(1);
    expect(rows[0]!.textContent).toContain('WICKET');
    await userEvent.click(within(group).getByRole('button', { name: /^Boundaries 1$/ }));
    expect(screen.getByText('FOUR')).toBeTruthy();
  });

  it('explains an empty filter and keeps the choice as balls arrive', async () => {
    const { rerender } = render(h(BallFeed, { balls: sampleBalls().slice(0, 1) }));
    await userEvent.click(screen.getByRole('button', { name: /^Wickets/ }));
    expect(screen.getByText('No wickets yet')).toBeTruthy();
    rerender(h(BallFeed, { balls: sampleBalls() }));
    expect(screen.getByRole('button', { name: /^Wickets/ }).getAttribute('aria-pressed')).toBe('true');
    expect(screen.queryByText('No wickets yet')).toBeNull();
  });

  it('resets paging when the filter changes', async () => {
    render(h(BallFeed, { balls: simGame(1), pageSize: 5 }));
    await userEvent.click(screen.getByRole('button', { name: /show earlier/i }));
    await userEvent.click(screen.getByRole('button', { name: /^Boundaries/ }));
    const rows = within(screen.getByRole('list', { name: /ball by ball/i })).getAllByRole('listitem');
    expect(rows.length).toBeLessThanOrEqual(5);
  });
});
