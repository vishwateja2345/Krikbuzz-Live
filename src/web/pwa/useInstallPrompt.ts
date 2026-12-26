import { useMemo, useSyncExternalStore } from 'react';

export interface InstallPrompt {
  canInstall: boolean;
  installed: boolean;
  promptInstall(): Promise<'accepted' | 'dismissed' | 'unavailable'>;
}

interface BeforeInstallPromptEvent extends Event {
  prompt(): Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>;
}

interface Snapshot {
  deferred: BeforeInstallPromptEvent | null;
  installed: boolean;
}

const STANDALONE = '(display-mode: standalone)';

const isStandalone = (): boolean =>
  window.matchMedia?.(STANDALONE).matches === true ||
  (navigator as Navigator & { standalone?: boolean }).standalone === true;

let snapshot: Snapshot = { deferred: null, installed: false };
const listeners = new Set<() => void>();

function update(patch: Partial<Snapshot>): void {
  snapshot = { ...snapshot, ...patch };
  listeners.forEach((l) => l());
}

// Listening from module load: the browser fires beforeinstallprompt once, possibly before any component mounts.
if (typeof window !== 'undefined') {
  snapshot = { deferred: null, installed: isStandalone() };
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    update({ deferred: e as BeforeInstallPromptEvent });
  });
  window.addEventListener('appinstalled', () => update({ deferred: null, installed: true }));
  window.matchMedia?.(STANDALONE).addEventListener?.('change', (e) => {
    if (e.matches) update({ installed: true });
  });
}

async function promptInstall(): Promise<'accepted' | 'dismissed' | 'unavailable'> {
  const event = snapshot.deferred;
  if (!event) return 'unavailable';
  update({ deferred: null }); // a captured prompt can be shown only once
  try {
    await event.prompt();
    return (await event.userChoice).outcome;
  } catch {
    return 'unavailable';
  }
}

const subscribe = (listener: () => void): (() => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};
const getSnapshot = (): Snapshot => snapshot;

export function useInstallPrompt(): InstallPrompt {
  const { deferred, installed } = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  return useMemo(
    () => ({ canInstall: deferred !== null && !installed, installed, promptInstall }),
    [deferred, installed],
  );
}
