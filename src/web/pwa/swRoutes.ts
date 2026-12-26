/** Pure service-worker rules (no Workbox or DOM imports) so they run under Vitest; sw.ts wires them into Workbox. */

export const SHELL_URL = '/index.html';

export const API_CACHE = {
  name: 'kb-api',
  maxEntries: 40,
  maxAgeSeconds: 24 * 60 * 60,
  networkTimeoutSeconds: 3,
} as const;

export const SWR_CACHE = {
  name: 'kb-api-swr',
  maxEntries: 20,
  maxAgeSeconds: 24 * 60 * 60,
} as const;

/** Navigations the SPA fallback must not answer: the API, the WebSocket upgrade, and anything that looks like a file. */
export const NAVIGATION_DENYLIST: RegExp[] = [/^\/api\//, /^\/ws/, /\/[^/?]+\.[^/]+$/];

export type CacheStrategy = 'network-first' | 'stale-while-revalidate';

export interface ApiRequest {
  url: URL;
  method: string;
  sameOrigin: boolean;
  hasAuthorization: boolean;
}

const MATCH_ID = '[A-Za-z0-9][A-Za-z0-9_-]{0,63}';
// The snapshot is left out on purpose: the app keeps its own saved copy (IndexedDB) and labels it as stale, so a cached
// snapshot answered by the worker would look fresh and hide the "showing the scorecard saved at ..." banner.
const NETWORK_FIRST = new RegExp(`^/api/matches(?:/${MATCH_ID}(?:/(?:scorecard|balls|summaries))?)?$`);
const CONFIG = /^\/api\/config$/;
const LEADERBOARD = new RegExp(`^/api/matches/${MATCH_ID}/leaderboard$`);

/**
 * Allowlist: only these public reads are ever cached. Everything else (POSTs, auth, chat, ask, predictions,
 * push, /ws) returns null and goes straight to the network.
 */
export function cacheStrategyFor({ url, method, sameOrigin, hasAuthorization }: ApiRequest): CacheStrategy | null {
  if (!sameOrigin || method !== 'GET') return null;
  const { pathname } = url;
  if (NETWORK_FIRST.test(pathname)) return 'network-first';
  if (CONFIG.test(pathname)) return 'stale-while-revalidate';
  // The leaderboard body carries the caller's own rank (`me`), so signed-in reads must not share a cache entry.
  if (LEADERBOARD.test(pathname) && !hasAuthorization) return 'stale-while-revalidate';
  return null;
}
