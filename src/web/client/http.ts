/** Thin fetch wrapper shared by every part of the web client. Owns the bearer token. */
import { API_ORIGIN } from './origin';

const TOKEN_KEY = 'kb.token';

function readToken(): string | null {
  try {
    return localStorage.getItem(TOKEN_KEY);
  } catch {
    return null;
  }
}

let token: string | null = readToken();
const listeners = new Set<(t: string | null) => void>();

export function getToken(): string | null {
  return token;
}

export function setToken(next: string | null): void {
  token = next;
  try {
    if (next) localStorage.setItem(TOKEN_KEY, next);
    else localStorage.removeItem(TOKEN_KEY);
  } catch {
    /* storage unavailable (private mode): keep the token in memory only */
  }
  for (const l of [...listeners]) l(next);
}

export function onTokenChange(listener: (t: string | null) => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly body?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'ApiError';
  }

  /** Seconds the server asked us to wait (429 responses). */
  get retryAfterSeconds(): number | null {
    const v = this.body?.retryAfterSeconds;
    return typeof v === 'number' ? v : null;
  }
}

export interface RequestOptions {
  method?: 'GET' | 'POST' | 'PUT' | 'DELETE';
  body?: unknown;
  signal?: AbortSignal;
  /** Send the bearer token when one exists (default true). */
  auth?: boolean;
}

/** JSON in, JSON out. Network failures surface as ApiError(0, 'network_error'). A 401 on a stored token clears it. */
export async function api<T>(path: string, opts: RequestOptions = {}): Promise<T> {
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
  if (opts.auth !== false && token) headers.Authorization = `Bearer ${token}`;
  let res: Response;
  try {
    res = await fetch(API_ORIGIN + path, {
      method: opts.method ?? (opts.body !== undefined ? 'POST' : 'GET'),
      headers,
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
      signal: opts.signal,
    });
  } catch (err) {
    if ((err as Error).name === 'AbortError') throw err;
    throw new ApiError(0, 'network_error', 'Cannot reach the server. Check your connection.');
  }
  let data: Record<string, unknown> | undefined;
  try {
    data = (await res.json()) as Record<string, unknown>;
  } catch {
    data = undefined;
  }
  if (!res.ok) {
    if (res.status === 401 && token && opts.auth !== false) setToken(null);
    const code = typeof data?.error === 'string' ? data.error : `http_${res.status}`;
    const message = typeof data?.message === 'string' ? data.message : status5xx(res.status) ? 'The server had a problem. Please try again in a moment.' : 'The request failed. Please try again.';
    throw new ApiError(res.status, code, message, data);
  }
  return data as T;
}

/** A proxy error page is not JSON, so there is no server message to show. */
const status5xx = (status: number): boolean => status >= 500;

/** ws:// or wss:// URL on the backend's origin, e.g. wsUrl('/ws?matchId=demo'). */
export function wsUrl(pathAndQuery: string): string {
  if (API_ORIGIN) return API_ORIGIN.replace(/^http/, 'ws') + pathAndQuery;
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${proto}//${location.host}${pathAndQuery}`;
}
