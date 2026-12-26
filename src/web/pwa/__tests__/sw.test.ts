import { beforeEach, describe, expect, it, vi } from 'vitest';
import { API_CACHE, NAVIGATION_DENYLIST, SWR_CACHE } from '../swRoutes';

const ORIGIN = 'https://krikbuzz.test';

interface MatchArgs {
  url: URL;
  request: { method: string; headers: Headers };
  sameOrigin: boolean;
}
type Matcher = (args: MatchArgs) => boolean;

interface Plugin {
  cacheWillUpdate?: (p: { response: { status: number } }) => Promise<unknown>;
}

const m = vi.hoisted(() => {
  class NavigationRoute {
    constructor(
      readonly handler: unknown,
      readonly options: { denylist: RegExp[] },
    ) {}
  }
  class NetworkFirst {
    constructor(readonly options: { cacheName: string; networkTimeoutSeconds?: number; plugins: unknown[] }) {}
  }
  class StaleWhileRevalidate {
    constructor(readonly options: { cacheName: string; plugins: unknown[] }) {}
  }
  class ExpirationPlugin {
    constructor(readonly config: { maxEntries: number; maxAgeSeconds: number }) {}
  }
  const registered: Array<[unknown, unknown?]> = [];
  return {
    NavigationRoute,
    NetworkFirst,
    StaleWhileRevalidate,
    ExpirationPlugin,
    registered,
    registerRoute: vi.fn((...args: [unknown, unknown?]) => {
      registered.push(args);
    }),
    precacheAndRoute: vi.fn(),
    cleanupOutdatedCaches: vi.fn(),
    createHandlerBoundToURL: vi.fn((url: string) => ({ boundTo: url })),
    clientsClaim: vi.fn(),
  };
});

vi.mock('workbox-routing', () => ({ registerRoute: m.registerRoute, NavigationRoute: m.NavigationRoute }));
vi.mock('workbox-strategies', () => ({ NetworkFirst: m.NetworkFirst, StaleWhileRevalidate: m.StaleWhileRevalidate }));
vi.mock('workbox-expiration', () => ({ ExpirationPlugin: m.ExpirationPlugin }));
vi.mock('workbox-precaching', () => ({
  precacheAndRoute: m.precacheAndRoute,
  cleanupOutdatedCaches: m.cleanupOutdatedCaches,
  createHandlerBoundToURL: m.createHandlerBoundToURL,
}));
vi.mock('workbox-core', () => ({ clientsClaim: m.clientsClaim }));

type Handler = (event: unknown) => void;

interface FakeWindow {
  url: string;
  focus: ReturnType<typeof vi.fn>;
  navigate: ReturnType<typeof vi.fn>;
}

const win = (url: string): FakeWindow => ({
  url: ORIGIN + url,
  focus: vi.fn(() => Promise.resolve(undefined)),
  navigate: vi.fn(() => Promise.resolve(null)),
});

let handlers: Map<string, Handler>;
const scope = {
  __WB_MANIFEST: [{ url: 'index.html', revision: 'r1' }],
  location: { origin: ORIGIN },
  addEventListener: vi.fn(),
  skipWaiting: vi.fn(),
  registration: { showNotification: vi.fn() },
  clients: { matchAll: vi.fn(), openWindow: vi.fn() },
};

beforeEach(async () => {
  vi.resetModules();
  vi.clearAllMocks();
  m.registered.length = 0;
  handlers = new Map();
  scope.addEventListener.mockImplementation((type: string, fn: Handler) => handlers.set(type, fn));
  scope.skipWaiting.mockResolvedValue(undefined);
  scope.registration.showNotification.mockResolvedValue(undefined);
  scope.clients.matchAll.mockResolvedValue([]);
  scope.clients.openWindow.mockResolvedValue(null);
  vi.stubGlobal('self', scope);
  await import('../../sw');
});

const request = (path: string, { method = 'GET', auth = false, sameOrigin = true } = {}): MatchArgs => ({
  url: new URL(path, ORIGIN),
  request: { method, headers: new Headers(auth ? { Authorization: 'Bearer t' } : {}) },
  sameOrigin,
});

const routeFor = <T>(handlerClass: new (...a: never[]) => T) => {
  const entry = m.registered.find(([, handler]) => handler instanceof handlerClass);
  if (!entry) throw new Error(`no route registered for ${handlerClass.name}`);
  return { matches: entry[0] as Matcher, strategy: entry[1] as T };
};

describe('precache and app shell', () => {
  it('precaches the injected manifest and removes outdated caches', () => {
    expect(m.precacheAndRoute).toHaveBeenCalledWith(scope.__WB_MANIFEST);
    expect(m.cleanupOutdatedCaches).toHaveBeenCalledTimes(1);
  });

  it('answers SPA navigations with the precached index.html except for API, ws and file-like paths', () => {
    expect(m.createHandlerBoundToURL).toHaveBeenCalledWith('/index.html');
    const [route] = m.registered.find(([first]) => first instanceof m.NavigationRoute) ?? [];
    const nav = route as InstanceType<typeof m.NavigationRoute>;
    expect(nav.handler).toEqual({ boundTo: '/index.html' });
    expect(nav.options.denylist).toEqual(NAVIGATION_DENYLIST);
  });

  it('takes control of open pages after activation', () => {
    expect(m.clientsClaim).toHaveBeenCalledTimes(1);
  });
});

describe('runtime caching', () => {
  it('uses network-first with a 3s timeout and bounded kb-api cache for match reads', () => {
    const { matches, strategy } = routeFor(m.NetworkFirst);
    expect(strategy.options.cacheName).toBe(API_CACHE.name);
    expect(strategy.options.networkTimeoutSeconds).toBe(3);
    const expiration = strategy.options.plugins.find((p) => p instanceof m.ExpirationPlugin) as InstanceType<typeof m.ExpirationPlugin>;
    expect(expiration.config).toEqual({ maxEntries: 40, maxAgeSeconds: 86_400 });

    for (const path of ['/api/matches', '/api/matches/demo', '/api/matches/demo/scorecard', '/api/matches/demo/balls?since=9', '/api/matches/demo/summaries?game=1']) {
      expect(matches(request(path)), path).toBe(true);
    }
    // The app saves its own copy of the snapshot and flags it as stale; a worker-cached one would look fresh.
    expect(matches(request('/api/matches/demo/snapshot'))).toBe(false);
  });

  it('uses stale-while-revalidate for the leaderboard and config', () => {
    const { matches, strategy } = routeFor(m.StaleWhileRevalidate);
    expect(strategy.options.cacheName).toBe(SWR_CACHE.name);
    expect(matches(request('/api/matches/demo/leaderboard'))).toBe(true);
    expect(matches(request('/api/config'))).toBe(true);
    expect(matches(request('/api/matches/demo/leaderboard', { auth: true }))).toBe(false);
  });

  it('never routes writes, auth, chat, ask, predictions, push, ws or cross-origin reads', () => {
    const matchers = [routeFor(m.NetworkFirst).matches, routeFor(m.StaleWhileRevalidate).matches];
    const blocked: Array<[string, Parameters<typeof request>[1]?]> = [
      ['/api/matches/demo/snapshot', { method: 'POST' }],
      ['/api/auth/login'],
      ['/api/auth/me', { auth: true }],
      ['/api/matches/demo/chat'],
      ['/api/matches/demo/ask', { method: 'POST' }],
      ['/api/matches/demo/predictions/open'],
      ['/api/matches/demo/predictions', { method: 'POST' }],
      ['/api/push/subscribe', { method: 'POST' }],
      ['/api/push/key'],
      ['/ws?matchId=demo'],
      ['/api/matches', { sameOrigin: false }],
    ];
    for (const [path, init] of blocked) {
      for (const matches of matchers) expect(matches(request(path, init)), path).toBe(false);
    }
  });

  it('only stores 200 responses in the runtime caches', async () => {
    for (const { strategy } of [routeFor(m.NetworkFirst), routeFor(m.StaleWhileRevalidate)]) {
      const plugin = strategy.options.plugins.find((p) => (p as Plugin).cacheWillUpdate) as Plugin;
      const ok = { status: 200 };
      await expect(plugin.cacheWillUpdate?.({ response: ok })).resolves.toBe(ok);
      for (const status of [0, 204, 304, 404, 500, 503]) {
        await expect(plugin.cacheWillUpdate?.({ response: { status } })).resolves.toBeNull();
      }
    }
  });
});

describe('push', () => {
  const DEFAULTS = {
    body: 'Open Krikbuzz Live for the latest score.',
    icon: '/icons/icon-192.png',
    badge: '/icons/icon-192.png',
    data: { url: '/' },
    requireInteraction: false,
    vibrate: [120, 60, 120],
  };

  async function push(data: unknown) {
    const event = { data, waitUntil: vi.fn() };
    handlers.get('push')?.(event);
    await event.waitUntil.mock.calls[0][0];
    return scope.registration.showNotification.mock.calls;
  }

  it('maps a full payload to a notification with a replacing tag', async () => {
    const payload = {
      title: 'WICKET! Kohli c Smith b Starc',
      body: 'IND 143/4 (16.2)',
      tag: 'wicket-demo-143',
      url: '/?match=demo',
      icon: '/icons/team.png',
      badge: '/icons/mono.png',
      matchId: 'demo',
      seq: 143,
    };
    const calls = await push({ json: () => payload });
    expect(calls).toEqual([
      [
        'WICKET! Kohli c Smith b Starc',
        {
          body: 'IND 143/4 (16.2)',
          icon: '/icons/team.png',
          badge: '/icons/mono.png',
          tag: 'wicket-demo-143',
          renotify: true,
          data: { url: '/?match=demo' },
          requireInteraction: false,
          vibrate: [120, 60, 120],
        },
      ],
    ]);
  });

  it.each([
    ['no payload', null],
    ['invalid JSON', { json: () => { throw new SyntaxError('Unexpected token'); } }],
    ['a JSON string', { json: () => 'hello' }],
    ['JSON null', { json: () => null }],
    ['an empty object', { json: () => ({}) }],
    ['wrongly typed fields', { json: () => ({ title: 42, body: {}, tag: 7, url: 5, icon: false }) }],
  ])('shows the default notification for %s', async (_label, data) => {
    const calls = await push(data);
    expect(calls).toEqual([['Krikbuzz Live', DEFAULTS]]);
  });

  it('does not set renotify without a tag (it would throw)', async () => {
    const [[, options]] = await push({ json: () => ({ title: 'Four!', body: 'x' }) });
    expect(options).not.toHaveProperty('tag');
    expect(options).not.toHaveProperty('renotify');
  });

  it.each([
    ['https://evil.example/phish', '/'],
    ['//evil.example/x', '/'],
    ['javascript:alert(1)', '/'],
    [`${ORIGIN}/?tab=ask#chat`, '/?tab=ask#chat'],
    ['/match/demo?over=3', '/match/demo?over=3'],
  ])('only links to this app: %s -> %s', async (url, expected) => {
    const [[, options]] = await push({ json: () => ({ title: 't', url }) });
    expect((options as { data: { url: string } }).data.url).toBe(expected);
  });

  it('still shows a plain notification when the rich one is rejected', async () => {
    scope.registration.showNotification.mockRejectedValueOnce(new TypeError('bad options'));
    const calls = await push({ json: () => ({ title: 'Six!', tag: 't' }) });
    expect(calls).toHaveLength(2);
    expect(calls[1]).toEqual(['Krikbuzz Live']);
  });
});

describe('notificationclick', () => {
  async function click(data: unknown, windows: FakeWindow[]) {
    scope.clients.matchAll.mockResolvedValue(windows);
    const notification = { close: vi.fn(), data };
    const event = { notification, waitUntil: vi.fn() };
    handlers.get('notificationclick')?.(event);
    await event.waitUntil.mock.calls[0][0];
    return notification;
  }

  it('closes the notification and focuses a window already on that page', async () => {
    const open = win('/?tab=ask');
    const notification = await click({ url: '/?tab=ask' }, [open]);
    expect(notification.close).toHaveBeenCalledTimes(1);
    expect(open.focus).toHaveBeenCalledTimes(1);
    expect(open.navigate).not.toHaveBeenCalled();
    expect(scope.clients.openWindow).not.toHaveBeenCalled();
  });

  it('navigates the existing window when it shows a different page', async () => {
    const open = win('/');
    await click({ url: '/?match=demo' }, [open]);
    expect(open.focus).toHaveBeenCalledTimes(1);
    expect(open.navigate).toHaveBeenCalledWith('/?match=demo');
    expect(scope.clients.openWindow).not.toHaveBeenCalled();
  });

  it('prefers the window that already shows the target', async () => {
    const other = win('/leaderboard');
    const exact = win('/?match=demo');
    await click({ url: '/?match=demo' }, [other, exact]);
    expect(exact.focus).toHaveBeenCalledTimes(1);
    expect(other.focus).not.toHaveBeenCalled();
  });

  it('opens a new window when none exists, defaulting to /', async () => {
    await click({ url: '/match/demo' }, []);
    expect(scope.clients.openWindow).toHaveBeenLastCalledWith('/match/demo');
    await click(null, []);
    expect(scope.clients.openWindow).toHaveBeenLastCalledWith('/');
  });

  it('opens a new window when the existing one cannot be navigated', async () => {
    const stuck = win('/');
    stuck.navigate.mockRejectedValue(new TypeError('not controlled'));
    await click({ url: '/?match=demo' }, [stuck]);
    expect(scope.clients.openWindow).toHaveBeenCalledWith('/?match=demo');
  });

  it('refuses to open another origin', async () => {
    await click({ url: 'https://evil.example/' }, []);
    expect(scope.clients.openWindow).toHaveBeenCalledWith('/');
  });
});

describe('message', () => {
  it('skips waiting on {type: "SKIP_WAITING"}', () => {
    handlers.get('message')?.({ data: { type: 'SKIP_WAITING' } });
    expect(scope.skipWaiting).toHaveBeenCalledTimes(1);
  });

  it('ignores other messages', () => {
    for (const data of [{ type: 'PING' }, 'SKIP_WAITING', null, undefined]) handlers.get('message')?.({ data });
    expect(scope.skipWaiting).not.toHaveBeenCalled();
  });
});
