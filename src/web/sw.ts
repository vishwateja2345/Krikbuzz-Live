/// <reference lib="webworker" />
import { precacheAndRoute } from 'workbox-precaching';

declare const self: ServiceWorkerGlobalScope & { __WB_MANIFEST: Array<{ url: string; revision: string | null }> };

/** STUB: replaced by the real service worker (offline scorecard, push notifications). */
precacheAndRoute(self.__WB_MANIFEST);
