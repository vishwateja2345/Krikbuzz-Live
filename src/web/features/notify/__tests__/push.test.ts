import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  PUSH_PREF_KEY,
  PushUnavailableError,
  currentEndpoint,
  isPushSupported,
  loadPushPref,
  savePushPref,
  subscribeToPush,
  unsubscribeFromPush,
  urlBase64ToUint8Array,
  waitForServiceWorker,
} from '../push';

afterEach(() => {
  vi.useRealTimers();
});

function fakeSubscription(endpoint: string, key: Uint8Array | null) {
  return {
    endpoint,
    options: { applicationServerKey: key ? (key.buffer as ArrayBuffer) : null },
    unsubscribe: vi.fn(async () => true),
  };
}

function fakeRegistration(existing: ReturnType<typeof fakeSubscription> | null = null) {
  const created = fakeSubscription('https://push.example/new', null);
  const pushManager = {
    getSubscription: vi.fn(async () => existing),
    subscribe: vi.fn(async (_options: PushSubscriptionOptionsInit) => created),
  };
  return { registration: { pushManager } as unknown as ServiceWorkerRegistration, pushManager, created };
}

describe('urlBase64ToUint8Array', () => {
  it('decodes URL-safe base64 without padding', () => {
    expect([...urlBase64ToUint8Array('AQAB')]).toEqual([1, 0, 1]);
    expect([...urlBase64ToUint8Array('-_-_')]).toEqual([251, 255, 191]);
    expect([...urlBase64ToUint8Array('AQI')]).toEqual([1, 2]);
    expect([...urlBase64ToUint8Array('AQ')]).toEqual([1]);
  });

  it('round-trips a 65-byte VAPID public key', () => {
    const bytes = Uint8Array.from({ length: 65 }, (_, i) => (i * 37 + 11) % 256);
    const encoded = btoa(String.fromCharCode(...bytes))
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/, '');
    expect(encoded).not.toContain('=');
    const decoded = urlBase64ToUint8Array(encoded);
    expect(decoded).toBeInstanceOf(Uint8Array);
    expect([...decoded]).toEqual([...bytes]);
  });

  it('returns an empty array for an empty key', () => {
    expect(urlBase64ToUint8Array('')).toHaveLength(0);
  });
});

describe('isPushSupported', () => {
  const full = { navigator: { serviceWorker: {} }, PushManager: class {}, Notification: class {} };

  it('needs a service worker, PushManager and Notification', () => {
    expect(isPushSupported(full)).toBe(true);
    expect(isPushSupported({ ...full, navigator: {} })).toBe(false);
    expect(isPushSupported({ ...full, PushManager: undefined })).toBe(false);
    expect(isPushSupported({ ...full, Notification: undefined })).toBe(false);
  });
});

describe('subscribeToPush', () => {
  it('subscribes with the server key and user-visible notifications', async () => {
    const { registration, pushManager, created } = fakeRegistration();
    const sub = await subscribeToPush(registration, 'AQAB');

    expect(sub).toBe(created);
    expect(pushManager.subscribe).toHaveBeenCalledTimes(1);
    const options = pushManager.subscribe.mock.calls[0]![0];
    expect(options.userVisibleOnly).toBe(true);
    expect([...(options.applicationServerKey as Uint8Array)]).toEqual([1, 0, 1]);
  });

  it('reuses a subscription made with the same key', async () => {
    const existing = fakeSubscription('https://push.example/old', Uint8Array.from([1, 0, 1]));
    const { registration, pushManager } = fakeRegistration(existing);

    expect(await subscribeToPush(registration, 'AQAB')).toBe(existing);
    expect(pushManager.subscribe).not.toHaveBeenCalled();
    expect(existing.unsubscribe).not.toHaveBeenCalled();
  });

  it('replaces a subscription made with an older server key', async () => {
    const existing = fakeSubscription('https://push.example/old', Uint8Array.from([9, 9, 9]));
    const { registration, pushManager, created } = fakeRegistration(existing);

    expect(await subscribeToPush(registration, 'AQAB')).toBe(created);
    expect(existing.unsubscribe).toHaveBeenCalledTimes(1);
    expect(pushManager.subscribe).toHaveBeenCalledTimes(1);
  });
});

describe('unsubscribeFromPush', () => {
  it('removes the browser subscription and returns its endpoint', async () => {
    const existing = fakeSubscription('https://push.example/old', null);
    const { registration } = fakeRegistration(existing);

    expect(await unsubscribeFromPush(registration)).toBe('https://push.example/old');
    expect(existing.unsubscribe).toHaveBeenCalledTimes(1);
  });

  it('returns null when nothing was subscribed', async () => {
    const { registration } = fakeRegistration(null);
    expect(await unsubscribeFromPush(registration)).toBeNull();
    expect(await currentEndpoint(registration)).toBeNull();
  });

  it('reports the current endpoint', async () => {
    const { registration } = fakeRegistration(fakeSubscription('https://push.example/old', null));
    expect(await currentEndpoint(registration)).toBe('https://push.example/old');
  });
});

describe('waitForServiceWorker', () => {
  it('resolves with the registration once the worker is ready', async () => {
    const { registration } = fakeRegistration();
    await expect(waitForServiceWorker(1000, { ready: Promise.resolve(registration) })).resolves.toBe(registration);
  });

  it('gives up instead of waiting forever when no worker is registered', async () => {
    vi.useFakeTimers();
    const waiting = waitForServiceWorker(1000, { ready: new Promise<ServiceWorkerRegistration>(() => undefined) });
    const outcome = expect(waiting).rejects.toBeInstanceOf(PushUnavailableError);
    await vi.advanceTimersByTimeAsync(1000);
    await outcome;
  });
});

describe('remembered choice', () => {
  it('round-trips and tolerates broken storage', () => {
    const store = new Map<string, string>();
    const storage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) };
    expect(loadPushPref(storage)).toBe(false);
    savePushPref(true, storage);
    expect(store.get(PUSH_PREF_KEY)).toBe('1');
    expect(loadPushPref(storage)).toBe(true);
    savePushPref(false, storage);
    expect(loadPushPref(storage)).toBe(false);

    const broken = {
      getItem: () => {
        throw new Error('denied');
      },
      setItem: () => {
        throw new Error('denied');
      },
    };
    expect(loadPushPref(broken)).toBe(false);
    expect(() => savePushPref(true, broken)).not.toThrow();
    expect(loadPushPref(null)).toBe(false);
  });
});
