// @vitest-environment jsdom
import { createElement as h, useState } from 'react';
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BottomNav } from '../BottomNav';
import { Tabs, type SelectSource, type TabDef } from '../Tabs';
import { INITIAL_SCREENS, selectScreen, type ScreenId } from '../../state/screens';

afterEach(cleanup);

const TABS: TabDef[] = [
  { id: 'live', label: 'Live' },
  { id: 'scorecard', label: 'Scorecard' },
  { id: 'extra', label: 'Extra' },
];

function Harness({ onSelect }: { onSelect?: (id: string, source: SelectSource) => void }) {
  const [selected, setSelected] = useState('live');
  return h(Tabs, {
    label: 'Match views',
    idPrefix: 'main',
    tabs: TABS,
    selected,
    onSelect: (id: string, source: SelectSource) => {
      setSelected(id);
      onSelect?.(id, source);
    },
    children: h('p', null, `panel for ${selected}`),
  });
}

describe('Tabs', () => {
  it('exposes tablist, tab and tabpanel semantics with a roving tabindex', () => {
    render(h(Harness));
    const list = screen.getByRole('tablist', { name: 'Match views' });
    expect(list).toBeTruthy();
    const tabs = screen.getAllByRole('tab');
    expect(tabs.map((t) => t.getAttribute('aria-selected'))).toEqual(['true', 'false', 'false']);
    expect(tabs.map((t) => t.getAttribute('tabindex'))).toEqual(['0', '-1', '-1']);
    const panel = screen.getByRole('tabpanel');
    expect(panel.getAttribute('aria-labelledby')).toBe(tabs[0]!.id);
    expect(tabs[0]!.getAttribute('aria-controls')).toBe(panel.id);
    expect(panel.textContent).toBe('panel for live');
  });

  it('moves focus and selection with ArrowRight / ArrowLeft and wraps around', async () => {
    const onSelect = vi.fn();
    render(h(Harness, { onSelect }));
    const user = userEvent.setup();
    const [live, scorecard, extra] = screen.getAllByRole('tab');
    await user.tab();
    expect(document.activeElement).toBe(live);

    await user.keyboard('{ArrowRight}');
    expect(document.activeElement).toBe(scorecard);
    expect(scorecard!.getAttribute('aria-selected')).toBe('true');
    expect(scorecard!.getAttribute('tabindex')).toBe('0');
    expect(live!.getAttribute('tabindex')).toBe('-1');
    expect(screen.getByRole('tabpanel').textContent).toBe('panel for scorecard');
    expect(onSelect).toHaveBeenLastCalledWith('scorecard', 'arrow');

    await user.keyboard('{ArrowRight}{ArrowRight}');
    expect(document.activeElement).toBe(live);

    await user.keyboard('{ArrowLeft}');
    expect(document.activeElement).toBe(extra);
    expect(screen.getByRole('tabpanel').textContent).toBe('panel for extra');
  });

  it('jumps with Home and End', async () => {
    render(h(Harness));
    const user = userEvent.setup();
    const [live, , extra] = screen.getAllByRole('tab');
    await user.tab();
    await user.keyboard('{End}');
    expect(document.activeElement).toBe(extra);
    await user.keyboard('{Home}');
    expect(document.activeElement).toBe(live);
    expect(live!.getAttribute('aria-selected')).toBe('true');
  });

  it('keeps Tab moving out of the tablist into the panel (only the selected tab is tabbable)', async () => {
    render(h(Harness));
    const user = userEvent.setup();
    await user.tab();
    await user.tab();
    expect(screen.getAllByRole('tab').includes(document.activeElement as HTMLElement)).toBe(false);
  });

  it('reports clicks separately from arrow keys', async () => {
    const onSelect = vi.fn();
    render(h(Harness, { onSelect }));
    await userEvent.click(screen.getByRole('tab', { name: 'Scorecard' }));
    expect(onSelect).toHaveBeenCalledWith('scorecard', 'click');
  });
});

describe('BottomNav', () => {
  it('is a labelled nav with five buttons and aria-current on the active one', async () => {
    const onSelect = vi.fn();
    render(h(BottomNav, { active: 'scorecard', onSelect }));
    expect(screen.getByRole('navigation', { name: 'Match sections' })).toBeTruthy();
    const buttons = screen.getAllByRole('button');
    expect(buttons.map((b) => b.textContent)).toEqual(['Live', 'Scorecard', 'Predict', 'Chat', 'Ask']);
    expect(buttons.map((b) => b.getAttribute('aria-current'))).toEqual([null, 'page', null, null, null]);
    await userEvent.click(screen.getByRole('button', { name: 'Chat' }));
    expect(onSelect).toHaveBeenCalledWith('chat');
  });
});

describe('selectScreen', () => {
  it('keeps the desktop main and side tabs and the phone screen in step', () => {
    let s = INITIAL_SCREENS;
    s = selectScreen(s, 'chat');
    expect(s).toEqual({ active: 'chat', main: 'live', side: 'chat' });
    s = selectScreen(s, 'scorecard');
    expect(s).toEqual({ active: 'scorecard', main: 'scorecard', side: 'chat' });
    const ids: ScreenId[] = ['live', 'predict', 'ask'];
    for (const id of ids) expect(selectScreen(s, id).active).toBe(id);
  });
});
