import { describe, expect, it } from 'vitest';
import { API_CACHE, NAVIGATION_DENYLIST, SHELL_URL, SWR_CACHE, cacheStrategyFor } from '../swRoutes';

const ORIGIN = 'https://krikbuzz.test';

interface Init {
  method?: string;
  sameOrigin?: boolean;
  auth?: boolean;
}

const strategy = (path: string, { method = 'GET', sameOrigin = true, auth = false }: Init = {}) =>
  cacheStrategyFor({ url: new URL(path, ORIGIN), method, sameOrigin, hasAuthorization: auth });

describe('cacheStrategyFor', () => {
  it.each([
    '/api/matches',
    '/api/matches/demo',
    '/api/matches/demo/scorecard',
    '/api/matches/demo/balls',
    '/api/matches/demo/balls?since=120&limit=500',
    '/api/matches/demo/summaries?game=2',
    '/api/matches/ind-vs-aus_2026/scorecard',
  ])('serves %s network-first', (path) => {
    expect(strategy(path)).toBe('network-first');
  });

  it.each(['/api/config', '/api/matches/demo/leaderboard', '/api/matches/demo/leaderboard?limit=20'])(
    'serves %s stale-while-revalidate',
    (path) => {
      expect(strategy(path)).toBe('stale-while-revalidate');
    },
  );

  it.each([
    '/api/auth/login',
    '/api/auth/signup',
    '/api/auth/me',
    '/api/matches/demo/chat',
    '/api/matches/demo/chat?limit=50&before=3',
    '/api/matches/demo/ask',
    '/api/matches/demo/predictions',
    '/api/matches/demo/predictions/open',
    '/api/matches/demo/predictions/mine',
    '/api/matches/demo/simulate',
    '/api/push/key',
    '/api/push/subscribe',
    '/api/push/unsubscribe',
    '/api/push/test',
    '/api/health',
    '/api/ready',
    '/ws',
    '/ws?matchId=demo&since=3',
    '/',
    '/index.html',
    '/assets/index-abc123.js',
    '/api/matches/',
    '/api/matches/demo/snapshot',
    '/api/matches/demo/snapshot/extra',
    '/api/matches//snapshot',
    '/api/matches/demo/leaderboard/extra',
    '/api/matches/../auth/me',
  ])('never caches %s', (path) => {
    expect(strategy(path)).toBeNull();
  });

  it.each(['POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'])('never caches %s requests to cacheable URLs', (method) => {
    expect(strategy('/api/matches/demo/scorecard', { method })).toBeNull();
    expect(strategy('/api/matches/demo/leaderboard', { method })).toBeNull();
    expect(strategy('/api/config', { method })).toBeNull();
  });

  it('ignores cross-origin requests', () => {
    expect(strategy('/api/matches', { sameOrigin: false })).toBeNull();
    expect(strategy('/api/config', { sameOrigin: false })).toBeNull();
  });

  it('keeps public reads cacheable for signed-in users', () => {
    expect(strategy('/api/matches/demo/scorecard', { auth: true })).toBe('network-first');
    expect(strategy('/api/config', { auth: true })).toBe('stale-while-revalidate');
  });

  it('keeps the personalised leaderboard out of the shared cache', () => {
    expect(strategy('/api/matches/demo/leaderboard', { auth: true })).toBeNull();
  });
});

describe('cache limits', () => {
  it('matches the agreed API cache policy', () => {
    expect(API_CACHE).toEqual({ name: 'kb-api', maxEntries: 40, maxAgeSeconds: 86_400, networkTimeoutSeconds: 3 });
  });

  it('keeps stale-while-revalidate entries in their own cache', () => {
    expect(SWR_CACHE.name).not.toBe(API_CACHE.name);
    expect(SWR_CACHE.maxAgeSeconds).toBe(86_400);
  });

  it('falls back to the precached app shell', () => {
    expect(SHELL_URL).toBe('/index.html');
  });
});

describe('NAVIGATION_DENYLIST', () => {
  // Workbox tests the denylist against pathname + search.
  const denied = (path: string) => {
    const url = new URL(path, ORIGIN);
    return NAVIGATION_DENYLIST.some((re) => re.test(url.pathname + url.search));
  };

  it.each([
    '/api/matches',
    '/api/anything/at/all',
    '/ws',
    '/ws?matchId=demo',
    '/robots.txt',
    '/sw.js',
    '/manifest.webmanifest',
    '/assets/app-1a2b3c.js',
    '/icons/icon-192.png',
    '/data/file.json?x=1',
  ])('leaves %s to the network', (path) => {
    expect(denied(path)).toBe(true);
  });

  it.each(['/', '/?tab=ask', '/?tab=predict', '/match/demo', '/match/demo?over=1.5', '/leaderboard'])(
    'serves the app shell for %s',
    (path) => {
      expect(denied(path)).toBe(false);
    },
  );
});
