// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { api, ApiError } from '../http';

afterEach(() => vi.unstubAllGlobals());

async function failure(res: Response): Promise<ApiError> {
  vi.stubGlobal('fetch', vi.fn(async () => res));
  return api('/api/x').then(
    () => {
      throw new Error('expected a rejection');
    },
    (err: ApiError) => err,
  );
}

describe('api() error messages', () => {
  it('never shows a proxy status line such as "Bad Gateway"', async () => {
    const err = await failure(new Response('<html>502</html>', { status: 502, statusText: 'Bad Gateway' }));
    expect(err).toMatchObject({ status: 502, code: 'http_502' });
    expect(err.message).toBe('The server had a problem. Please try again in a moment.');
  });

  it('uses plain wording for a non-JSON 4xx and keeps the server message when there is one', async () => {
    expect((await failure(new Response('nope', { status: 413, statusText: 'Payload Too Large' }))).message).toBe('The request failed. Please try again.');
    const err = await failure(new Response(JSON.stringify({ error: 'blocked_by_moderation', message: 'That message was blocked.' }), { status: 422 }));
    expect(err.message).toBe('That message was blocked.');
  });
});
