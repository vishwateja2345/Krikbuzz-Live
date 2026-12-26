// GET /api/matches/:id/catchup: public, no-store, rate limited per IP like Ask.
import { afterAll, describe, expect, it } from 'vitest';
import { createManualMatch, simulateBalls, startTestServer, type TestServer } from '../helpers/server';

let srv: TestServer | undefined;
afterAll(async () => {
  await srv?.stop();
});

describe('catch me up route', () => {
  it('answers not-ready, then three points, never cached, and limits repeat callers', async () => {
    srv = await startTestServer({ simEnabled: false, env: { ASK_RATE_LIMIT: '4', ASK_RATE_WINDOW_MS: '60000' } });
    expect((await srv.getJson('/api/matches/nope/catchup')).status).toBe(404);

    const id = await createManualMatch(srv, 5);
    await simulateBalls(srv, id, { balls: 3, event: 'dot' });
    const early = await srv.getJson(`/api/matches/${id}/catchup`);
    expect(early.status).toBe(200);
    expect(early.headers.get('cache-control')).toBe('no-store');
    expect(early.json).toMatchObject({ points: [], fromOver: 0, toOver: 0, source: 'template' });

    await simulateBalls(srv, id, { balls: 15, event: 'single' });
    const res = await srv.getJson(`/api/matches/${id}/catchup`);
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({ game: 1, innings: 1, fromOver: 1, toOver: 3, source: 'template' });
    expect(res.json.points).toHaveLength(3);
    expect(Object.keys(res.json).sort()).toEqual(['battingTeam', 'fromOver', 'game', 'headline', 'innings', 'lastSeq', 'points', 'score', 'source', 'toOver']);

    expect((await srv.getJson(`/api/matches/${id}/catchup`)).status).toBe(200);
    expect((await srv.getJson(`/api/matches/${id}/catchup`)).status).toBe(200);
    const limited = await srv.getJson(`/api/matches/${id}/catchup`);
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
  });
});
