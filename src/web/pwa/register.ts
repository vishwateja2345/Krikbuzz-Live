import { Workbox } from 'workbox-window';
import { API_CACHE, SWR_CACHE } from './swRoutes';

export interface RegisterOptions {
  /** Called when a new version is waiting; call `applyUpdate` to activate it and reload the page. */
  onUpdate?: (applyUpdate: () => void) => void;
  /** Called once, the first time the app has been cached for offline use. */
  onOfflineReady?: () => void;
}

const SW_URL = '/sw.js';
const OWNED_CACHES: readonly string[] = [API_CACHE.name, SWR_CACHE.name];

const hasServiceWorker = (): boolean => typeof navigator !== 'undefined' && 'serviceWorker' in navigator;

/** UI callbacks run inside Workbox's event dispatch: a throwing one must not break the worker lifecycle. */
function safely(callback: () => void): void {
  try {
    callback();
  } catch {
    /* ignored on purpose */
  }
}

/** Registers /sw.js in production builds only. Never throws: offline support is best-effort. */
export function registerServiceWorker({ onUpdate, onOfflineReady }: RegisterOptions = {}): void {
  if (!import.meta.env.PROD || !hasServiceWorker()) return;
  try {
    const wb = new Workbox(SW_URL, { scope: '/' });
    let applying = false;
    const applyUpdate = () => {
      if (applying) return;
      applying = true;
      wb.messageSkipWaiting();
    };

    wb.addEventListener('waiting', () => safely(() => onUpdate?.(applyUpdate)));

    // Reload only for an update the user asked for, not for the first install claiming the page.
    wb.addEventListener('controlling', () => {
      if (applying) window.location.reload();
    });

    wb.addEventListener('activated', (event) => {
      if (!event.isUpdate) safely(() => onOfflineReady?.());
    });

    wb.register().catch(() => undefined);
  } catch {
    /* registration is optional */
  }
}

/** Debug helper: removes every registration and the caches this app created. Resolves true if a worker was removed. */
export async function unregisterServiceWorker(): Promise<boolean> {
  try {
    if (!hasServiceWorker()) return false;
    const registrations = await navigator.serviceWorker.getRegistrations();
    const removed = await Promise.all(registrations.map((r) => r.unregister()));
    if (typeof caches !== 'undefined') {
      const names = await caches.keys();
      const ours = names.filter((n) => OWNED_CACHES.includes(n) || n.startsWith('workbox-'));
      await Promise.all(ours.map((n) => caches.delete(n)));
    }
    return removed.some(Boolean);
  } catch {
    return false;
  }
}
