import { useCallback, useEffect, useState } from 'react';

export type ScreenId = 'live' | 'scorecard' | 'predict' | 'chat' | 'ask';
export type MainScreen = Extract<ScreenId, 'live' | 'scorecard'>;
export type SideScreen = Extract<ScreenId, 'predict' | 'chat' | 'ask'>;

export interface ScreenMeta {
  id: ScreenId;
  label: string;
}

export const SCREENS: readonly ScreenMeta[] = [
  { id: 'live', label: 'Live' },
  { id: 'scorecard', label: 'Scorecard' },
  { id: 'predict', label: 'Predict' },
  { id: 'chat', label: 'Chat' },
  { id: 'ask', label: 'Ask' },
];

export const MAIN_SCREENS = SCREENS.filter((s): s is ScreenMeta & { id: MainScreen } => s.id === 'live' || s.id === 'scorecard');
export const SIDE_SCREENS = SCREENS.filter((s): s is ScreenMeta & { id: SideScreen } => s.id === 'predict' || s.id === 'chat' || s.id === 'ask');

/** Phones show `active`; desktop shows `main` and `side` side by side. Picking a screen updates all three consistently. */
export interface ScreenState {
  active: ScreenId;
  main: MainScreen;
  side: SideScreen;
}

export const INITIAL_SCREENS: ScreenState = { active: 'live', main: 'live', side: 'predict' };

export function selectScreen(state: ScreenState, id: ScreenId): ScreenState {
  if (id === 'live' || id === 'scorecard') return { ...state, active: id, main: id };
  return { ...state, active: id, side: id };
}

/** `?tab=ask` (the manifest shortcuts) opens that screen; anything unknown keeps the default. */
export function screenFromSearch(search: string): ScreenId | null {
  const raw = new URLSearchParams(search).get('tab')?.trim().toLowerCase();
  return SCREENS.find((s) => s.id === raw)?.id ?? null;
}

export function useScreens(initial: ScreenId | null = null): ScreenState & { select(id: ScreenId): void } {
  const [state, setState] = useState<ScreenState>(() => (initial ? selectScreen(INITIAL_SCREENS, initial) : INITIAL_SCREENS));
  useEffect(() => {
    const restore = () => setState(selectScreen(INITIAL_SCREENS, screenFromSearch(location.search) ?? 'live'));
    window.addEventListener('popstate', restore);
    return () => window.removeEventListener('popstate', restore);
  }, []);
  const select = useCallback((id: ScreenId) => {
    const url = new URL(window.location.href);
    if (id === 'live') url.searchParams.delete('tab');
    else url.searchParams.set('tab', id);
    if (url.href !== window.location.href) history.pushState(null, '', url);
    setState(s => selectScreen(s, id));
  }, []);
  return { ...state, select };
}
