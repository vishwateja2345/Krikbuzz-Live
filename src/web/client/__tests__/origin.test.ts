// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { normaliseOrigin } from '../origin';

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.resetModules();
});

describe('backend origin', () => {
  it('accepts what people paste into a dashboard and ignores nonsense', () => {
    expect(normaliseOrigin(undefined)).toBe('');
    expect(normaliseOrigin('  ')).toBe('');
    expect(normaliseOrigin('https://kb.onrender.com/')).toBe('https://kb.onrender.com');
    expect(normaliseOrigin(' kb.onrender.com/api ')).toBe('https://kb.onrender.com');
    expect(normaliseOrigin('http://127.0.0.1:8080')).toBe('http://127.0.0.1:8080');
    expect(normaliseOrigin('https://')).toBe('');
  });

  it('sends REST and the WebSocket to VITE_API_ORIGIN, and to the page itself without it', async () => {
    const fetchMock = vi.fn(async (_url: string) => new Response('{}', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    vi.stubEnv('VITE_API_ORIGIN', 'https://kb.onrender.com/');
    vi.resetModules();
    const split = await import('../http');
    await split.api('/api/config');
    expect(fetchMock.mock.calls[0]![0]).toBe('https://kb.onrender.com/api/config');
    expect(split.wsUrl('/ws?matchId=demo')).toBe('wss://kb.onrender.com/ws?matchId=demo');

    vi.stubEnv('VITE_API_ORIGIN', '');
    vi.resetModules();
    const same = await import('../http');
    await same.api('/api/config');
    expect(fetchMock.mock.calls[1]![0]).toBe('/api/config');
    expect(same.wsUrl('/ws')).toBe(`ws://${location.host}/ws`);
  });
});

describe('vercel.json', () => {
  it('falls back to the app shell for pages only, never for files or the API', () => {
    const { rewrites } = JSON.parse(readFileSync('vercel.json', 'utf8')) as { rewrites: { source: string }[] };
    const page = new RegExp(`^${rewrites.at(-1)!.source}$`);
    for (const p of ['/', '/match/demo']) expect(page.test(p), p).toBe(true);
    for (const p of ['/api/health', '/ws', '/sw.js', '/assets/index-abc.js']) expect(page.test(p), p).toBe(false);
  });
});
