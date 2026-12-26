/// <reference lib="webworker" />
import { clientsClaim } from 'workbox-core';
import type { RouteMatchCallback, WorkboxPlugin } from 'workbox-core';
import { ExpirationPlugin } from 'workbox-expiration';
import { cleanupOutdatedCaches, createHandlerBoundToURL, precacheAndRoute } from 'workbox-precaching';
import { NavigationRoute, registerRoute } from 'workbox-routing';
import { NetworkFirst, StaleWhileRevalidate } from 'workbox-strategies';
import { API_ORIGIN } from './client/origin';
import { API_CACHE, NAVIGATION_DENYLIST, SHELL_URL, SWR_CACHE, cacheStrategyFor } from './pwa/swRoutes';
import type { CacheStrategy } from './pwa/swRoutes';

declare const self: ServiceWorkerGlobalScope & { __WB_MANIFEST: Array<{ url: string; revision: string | null }> };

const DEFAULT_TITLE = 'Krikbuzz Live';
const DEFAULT_BODY = 'Open Krikbuzz Live for the latest score.';
const DEFAULT_ICON = '/icons/icon-192.png';

/** The DOM typings omit these two Notification options. */
type PushNotificationOptions = NotificationOptions & { renotify?: boolean; vibrate?: number[] };

precacheAndRoute(self.__WB_MANIFEST);
cleanupOutdatedCaches();
registerRoute(new NavigationRoute(createHandlerBoundToURL(SHELL_URL), { denylist: NAVIGATION_DENYLIST }));

// Equivalent to CacheableResponsePlugin({ statuses: [200] }); workbox-cacheable-response is not a declared dependency.
const onlyOk: WorkboxPlugin = {
  cacheWillUpdate: async ({ response }) => (response.status === 200 ? response : null),
};

const routedTo =
  (wanted: CacheStrategy): RouteMatchCallback =>
  ({ url, request, sameOrigin }) =>
    cacheStrategyFor({
      url,
      method: request.method,
      // The backend may live on another origin (VITE_API_ORIGIN); its scores are cached for offline use all the same.
      sameOrigin: sameOrigin || url.origin === API_ORIGIN,
      hasAuthorization: request.headers.has('Authorization'),
    }) === wanted;

registerRoute(
  routedTo('network-first'),
  new NetworkFirst({
    cacheName: API_CACHE.name,
    networkTimeoutSeconds: API_CACHE.networkTimeoutSeconds,
    plugins: [onlyOk, new ExpirationPlugin({ maxEntries: API_CACHE.maxEntries, maxAgeSeconds: API_CACHE.maxAgeSeconds })],
  }),
);

registerRoute(
  routedTo('stale-while-revalidate'),
  new StaleWhileRevalidate({
    cacheName: SWR_CACHE.name,
    plugins: [onlyOk, new ExpirationPlugin({ maxEntries: SWR_CACHE.maxEntries, maxAgeSeconds: SWR_CACHE.maxAgeSeconds })],
  }),
);

const asText = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() !== '' ? v : undefined);

function readPayload(event: PushEvent): Record<string, unknown> {
  try {
    const parsed: unknown = event.data?.json();
    return parsed !== null && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** Same-origin path for a notification target; anything else falls back to the app root. */
function toAppPath(raw: unknown): string {
  try {
    const u = new URL(typeof raw === 'string' ? raw : '/', self.location.origin);
    return u.origin === self.location.origin ? u.pathname + u.search + u.hash : '/';
  } catch {
    return '/';
  }
}

self.addEventListener('push', (event) => {
  const payload = readPayload(event);
  const tag = asText(payload.tag);
  const options: PushNotificationOptions = {
    body: asText(payload.body) ?? DEFAULT_BODY,
    icon: asText(payload.icon) ?? DEFAULT_ICON,
    badge: asText(payload.badge) ?? DEFAULT_ICON,
    data: { url: toAppPath(payload.url) },
    requireInteraction: false,
    vibrate: [120, 60, 120],
    // renotify without a tag makes showNotification throw.
    ...(tag ? { tag, renotify: true } : {}),
  };
  event.waitUntil(
    self.registration
      .showNotification(asText(payload.title) ?? DEFAULT_TITLE, options)
      .catch(() => self.registration.showNotification(DEFAULT_TITLE)),
  );
});

const isSamePage = (a: string, b: string): boolean => {
  const x = new URL(a, self.location.origin);
  const y = new URL(b, self.location.origin);
  return x.pathname + x.search === y.pathname + y.search;
};

async function focusOrOpen(url: string): Promise<void> {
  const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
  const target = windows.find((c) => isSamePage(c.url, url)) ?? windows[0];
  if (!target) {
    await self.clients.openWindow(url);
    return;
  }
  try {
    await target.focus();
    if (!isSamePage(target.url, url)) await target.navigate(url);
  } catch {
    await self.clients.openWindow(url);
  }
}

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const data = event.notification.data as { url?: unknown } | null;
  event.waitUntil(focusOrOpen(toAppPath(data?.url)));
});

self.addEventListener('message', (event) => {
  if (event.data?.type === 'SKIP_WAITING') void self.skipWaiting();
});

clientsClaim();
