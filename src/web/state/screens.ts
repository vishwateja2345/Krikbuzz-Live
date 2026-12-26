import { useCallback, useState } from 'react';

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

export function useScreens(): ScreenState & { select(id: ScreenId): void } {
  const [state, setState] = useState<ScreenState>(INITIAL_SCREENS);
  const select = useCallback((id: ScreenId) => setState((s) => selectScreen(s, id)), []);
  return { ...state, select };
}
