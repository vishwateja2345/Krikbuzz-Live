import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerServiceWorker, unregisterServiceWorker } from '../register';

const h = vi.hoisted(() => {
  type Listener = (event: { isUpdate?: boolean }) => void;

  class FakeWorkbox {
    static instances: FakeWorkbox[] = [];
    static failConstructor = false;
    static rejectRegistration = false;
    readonly listeners = new Map<string, Listener[]>();
    register = vi.fn(() =>
      FakeWorkbox.rejectRegistration ? Promise.reject(new Error('registration failed')) : Promise.resolve(undefined),
    );
    messageSkipWaiting = vi.fn();

    constructor(
      readonly url: string,
      readonly options: unknown,
    ) {
      if (FakeWorkbox.failConstructor) throw new Error('boom');
      FakeWorkbox.instances.push(this);
    }

    addEventListener(type: string, fn: Listener): void {
      this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]);
    }

    emit(type: string, event: { isUpdate?: boolean } = {}): void {
      for (const fn of this.listeners.get(type) ?? []) fn(event);
    }
  }

  return { FakeWorkbox };
});

vi.mock('workbox-window', () => ({ Workbox: h.FakeWorkbox }));

const { FakeWorkbox } = h;
const reload = vi.fn();

function stubBrowser({ serviceWorker = true }: { serviceWorker?: boolean } = {}) {
  vi.stubGlobal('navigator', serviceWorker ? { serviceWorker: {} } : {});
  vi.stubGlobal('window', { location: { reload } });
}

beforeEach(() => {
  FakeWorkbox.instances.length = 0;
  FakeWorkbox.failConstructor = false;
  FakeWorkbox.rejectRegistration = false;
  reload.mockReset();
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('registerServiceWorker', () => {
  it('does nothing outside production builds', () => {
    stubBrowser();
    registerServiceWorker();
    expect(FakeWorkbox.instances).toHaveLength(0);
  });

  it('does nothing when the browser has no service worker support', () => {
    vi.stubEnv('PROD', true);
    stubBrowser({ serviceWorker: false });
    registerServiceWorker();
    expect(FakeWorkbox.instances).toHaveLength(0);
  });

  it('registers /sw.js with root scope in production', () => {
    vi.stubEnv('PROD', true);
    stubBrowser();
    registerServiceWorker();
    expect(FakeWorkbox.instances).toHaveLength(1);
    const [wb] = FakeWorkbox.instances;
    expect(wb.url).toBe('/sw.js');
    expect(wb.options).toEqual({ scope: '/' });
    expect(wb.register).toHaveBeenCalledTimes(1);
  });

  it('hands the page an applyUpdate that skips waiting once and reloads on controlling', () => {
    vi.stubEnv('PROD', true);
    stubBrowser();
    const onUpdate = vi.fn();
    registerServiceWorker({ onUpdate });
    const [wb] = FakeWorkbox.instances;

    wb.emit('waiting');
    expect(onUpdate).toHaveBeenCalledTimes(1);
    expect(wb.messageSkipWaiting).not.toHaveBeenCalled();

    wb.emit('controlling');
    expect(reload).not.toHaveBeenCalled();

    const applyUpdate = onUpdate.mock.calls[0][0] as () => void;
    applyUpdate();
    applyUpdate();
    expect(wb.messageSkipWaiting).toHaveBeenCalledTimes(1);
    expect(reload).not.toHaveBeenCalled();

    wb.emit('controlling');
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('does not reload when the first install takes control of the page', () => {
    vi.stubEnv('PROD', true);
    stubBrowser();
    registerServiceWorker({ onUpdate: vi.fn() });
    FakeWorkbox.instances[0].emit('controlling');
    expect(reload).not.toHaveBeenCalled();
  });

  it('reports offline readiness on the first activation only', () => {
    vi.stubEnv('PROD', true);
    stubBrowser();
    const onOfflineReady = vi.fn();
    registerServiceWorker({ onOfflineReady });
    const [wb] = FakeWorkbox.instances;

    wb.emit('activated', { isUpdate: true });
    expect(onOfflineReady).not.toHaveBeenCalled();

    wb.emit('activated', { isUpdate: false });
    expect(onOfflineReady).toHaveBeenCalledTimes(1);
  });

  it('works without any callbacks', () => {
    vi.stubEnv('PROD', true);
    stubBrowser();
    registerServiceWorker();
    const [wb] = FakeWorkbox.instances;
    expect(() => {
      wb.emit('waiting');
      wb.emit('activated', { isUpdate: false });
      wb.emit('controlling');
    }).not.toThrow();
  });

  it('swallows a Workbox constructor failure', () => {
    vi.stubEnv('PROD', true);
    stubBrowser();
    FakeWorkbox.failConstructor = true;
    expect(() => registerServiceWorker()).not.toThrow();
  });

  it('swallows a rejected registration (no unhandled rejection)', async () => {
    vi.stubEnv('PROD', true);
    stubBrowser();
    FakeWorkbox.rejectRegistration = true;
    expect(() => registerServiceWorker()).not.toThrow();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(FakeWorkbox.instances[0].register).toHaveBeenCalledTimes(1);
  });

  it('swallows errors thrown by the UI callbacks', () => {
    vi.stubEnv('PROD', true);
    stubBrowser();
    const fail = () => {
      throw new Error('ui');
    };
    registerServiceWorker({ onUpdate: fail, onOfflineReady: fail });
    const [wb] = FakeWorkbox.instances;
    expect(() => {
      wb.emit('waiting');
      wb.emit('activated', { isUpdate: false });
    }).not.toThrow();
  });
});

describe('unregisterServiceWorker', () => {
  const stubCaches = (names: string[]) => {
    const remove = vi.fn((_name: string) => Promise.resolve(true));
    vi.stubGlobal('caches', { keys: () => Promise.resolve(names), delete: remove });
    return remove;
  };

  it('removes every registration and only the caches this app created', async () => {
    const unregister = vi.fn(() => Promise.resolve(true));
    vi.stubGlobal('navigator', { serviceWorker: { getRegistrations: () => Promise.resolve([{ unregister }, { unregister }]) } });
    const remove = stubCaches(['kb-api', 'kb-api-swr', 'workbox-precache-v2-https://x/', 'someone-elses']);

    await expect(unregisterServiceWorker()).resolves.toBe(true);
    expect(unregister).toHaveBeenCalledTimes(2);
    expect(remove.mock.calls.map(([name]) => name).sort()).toEqual(['kb-api', 'kb-api-swr', 'workbox-precache-v2-https://x/']);
  });

  it('resolves false when nothing was registered', async () => {
    vi.stubGlobal('navigator', { serviceWorker: { getRegistrations: () => Promise.resolve([]) } });
    stubCaches([]);
    await expect(unregisterServiceWorker()).resolves.toBe(false);
  });

  it('resolves false without service worker support or on failure', async () => {
    vi.stubGlobal('navigator', {});
    await expect(unregisterServiceWorker()).resolves.toBe(false);

    vi.stubGlobal('navigator', { serviceWorker: { getRegistrations: () => Promise.reject(new Error('denied')) } });
    await expect(unregisterServiceWorker()).resolves.toBe(false);
  });
});
