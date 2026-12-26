import { ApiError } from '../../client/http';

export function isAbortError(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { name?: unknown }).name === 'AbortError';
}

/** Short user-facing text for any failure coming out of api(). */
export function describeError(err: unknown, fallback = 'Something went wrong. Please try again.'): string {
  if (!(err instanceof ApiError)) return fallback;
  if (err.status === 0) return err.message;
  if (err.status === 429) {
    const wait = err.retryAfterSeconds;
    return wait ? `Too many requests. Try again in ${wait}s.` : 'Too many requests. Please wait a moment and try again.';
  }
  if (err.status >= 500) return 'The server had a problem. Please try again in a moment.';
  // An unknown route (an old server, a wrong proxy) answers with a path: that is for developers, not for fans.
  if (err.status === 404 && (err.code === 'not_found' || err.code === 'http_404')) return 'This is not available right now. Please try again in a moment.';
  return err.message || fallback;
}
