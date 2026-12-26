/** Web Push helpers: key conversion, support detection and subscribe/unsubscribe on a service worker registration. */

export const PUSH_PREF_KEY = 'kb.wicketAlerts';

export class PushUnavailableError extends Error {
  constructor() {
    super('The service worker is not active');
    this.name = 'PushUnavailableError';
  }
}

/** VAPID public keys are URL-safe base64; pushManager.subscribe wants the raw bytes. */
export function urlBase64ToUint8Array(base64String: string): Uint8Array<ArrayBuffer> {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const raw = atob(base64);
  const bytes = new Uint8Array(new ArrayBuffer(raw.length));
  for (let i = 0; i < raw.length; i += 1) bytes[i] = raw.charCodeAt(i);
  return bytes;
}

export interface PushEnv {
  navigator: { serviceWorker?: unknown };
  PushManager?: unknown;
  Notification?: unknown;
}

export function isPushSupported(env: PushEnv = window as unknown as PushEnv): boolean {
  return Boolean(env.navigator?.serviceWorker && env.PushManager && env.Notification);
}

type PushRegistration = Pick<ServiceWorkerRegistration, 'pushManager'>;

/** `navigator.serviceWorker.ready`, but it gives up instead of waiting forever when no worker is registered (dev builds). */
export function waitForServiceWorker(
  timeoutMs = 4000,
  container: Pick<ServiceWorkerContainer, 'ready'> = navigator.serviceWorker,
): Promise<ServiceWorkerRegistration> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new PushUnavailableError()), timeoutMs);
    container.ready.then(
      (registration) => {
        clearTimeout(timer);
        resolve(registration);
      },
      (err: unknown) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

function sameKey(current: ArrayBuffer | null | undefined, expected: Uint8Array): boolean {
  if (!current) return false;
  const bytes = new Uint8Array(current);
  return bytes.length === expected.length && bytes.every((byte, i) => byte === expected[i]);
}

/** Reuses the existing subscription when it was made with the same server key; otherwise replaces it. */
export async function subscribeToPush(registration: PushRegistration, publicKey: string): Promise<PushSubscription> {
  const applicationServerKey = urlBase64ToUint8Array(publicKey);
  const existing = await registration.pushManager.getSubscription();
  if (existing) {
    if (sameKey(existing.options?.applicationServerKey, applicationServerKey)) return existing;
    await existing.unsubscribe();
  }
  return registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey });
}

/** Removes the browser-side subscription and returns its endpoint (null when there was none). */
export async function unsubscribeFromPush(registration: PushRegistration): Promise<string | null> {
  const subscription = await registration.pushManager.getSubscription();
  if (!subscription) return null;
  const { endpoint } = subscription;
  await subscription.unsubscribe();
  return endpoint;
}

export async function currentEndpoint(registration: PushRegistration): Promise<string | null> {
  return (await registration.pushManager.getSubscription())?.endpoint ?? null;
}

export async function requestNotificationPermission(): Promise<NotificationPermission> {
  if (Notification.permission !== 'default') return Notification.permission;
  return Notification.requestPermission();
}

function defaultStorage(): Storage | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

export function loadPushPref(storage: Pick<Storage, 'getItem'> | null = defaultStorage()): boolean {
  try {
    return storage?.getItem(PUSH_PREF_KEY) === '1';
  } catch {
    return false;
  }
}

export function savePushPref(on: boolean, storage: Pick<Storage, 'setItem'> | null = defaultStorage()): void {
  try {
    storage?.setItem(PUSH_PREF_KEY, on ? '1' : '0');
  } catch {
    /* storage unavailable: the choice only lasts for this visit */
  }
}
