import { useCallback, useSyncExternalStore } from 'react';

const ANNOUNCE_EVERY_BALL_KEY = 'kb.announceEveryBall';
const MATCH_ANIMATIONS_KEY = 'kb.matchAnimations';
const listeners = new Set<() => void>();

function read(key: string): boolean {
  try {
    return localStorage.getItem(key) === '1';
  } catch {
    return false;
  }
}

function emit(): void {
  for (const l of [...listeners]) l();
}

export function getAnnounceEveryBall(): boolean {
  return read(ANNOUNCE_EVERY_BALL_KEY);
}

/** On unless the fan switched it off. */
export function getMatchAnimations(): boolean {
  try {
    return localStorage.getItem(MATCH_ANIMATIONS_KEY) !== '0';
  } catch {
    return true;
  }
}

export function setMatchAnimations(value: boolean): void {
  try {
    localStorage.setItem(MATCH_ANIMATIONS_KEY, value ? '1' : '0');
  } catch {
    /* storage unavailable: the choice only lasts for this page view */
  }
  emit();
}

export function setAnnounceEveryBall(value: boolean): void {
  try {
    localStorage.setItem(ANNOUNCE_EVERY_BALL_KEY, value ? '1' : '0');
  } catch {
    /* storage unavailable: the choice only lasts for this page view */
  }
  emit();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  // Keeps several tabs in agreement.
  const onStorage = (e: StorageEvent) => {
    if (e.key === ANNOUNCE_EVERY_BALL_KEY || e.key === MATCH_ANIMATIONS_KEY || e.key === null) listener();
  };
  window.addEventListener('storage', onStorage);
  return () => {
    listeners.delete(listener);
    window.removeEventListener('storage', onStorage);
  };
}

/** "Announce every ball to screen readers", persisted in localStorage. */
export function useAnnounceEveryBall(): [boolean, (value: boolean) => void] {
  const value = useSyncExternalStore(subscribe, getAnnounceEveryBall, () => false);
  const set = useCallback((next: boolean) => setAnnounceEveryBall(next), []);
  return [value, set];
}

/** "Match animations" for fours, sixes and wickets, persisted in localStorage (on by default). */
export function useMatchAnimations(): [boolean, (value: boolean) => void] {
  const value = useSyncExternalStore(subscribe, getMatchAnimations, () => true);
  const set = useCallback((next: boolean) => setMatchAnimations(next), []);
  return [value, set];
}
