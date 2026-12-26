// GET /api/matches/:id/snapshot: everything a client needs to render, then connect with since=lastSeq.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { fetchBalls, pollUntil, sleep } from '../helpers/contract';
import { createManualMatch, simulateBalls, startTestServer, type TestServer } from '../helpers/server';
import { WsClient, seqFault } from '../helpers/ws';
import type { Ball } from '../../src/shared/types';

let srv: TestServer;

beforeAll(async () => {
  srv = await startTestServer({ simEnabled: false });
});

afterAll(async () => {
  await srv?.stop();
});

const snapshot = async (id: string) => (await srv.getJson(`/api/matches/${id}/snapshot`)).json;

describe('shape', () => {
  it('has the documented fields, the current game\'s balls and a server clock', async () => {
    const id = await createManualMatch(srv, 1);
    const delivered = await simulateBalls(srv, id, { balls: 3, event: 'single' });
    const before = Date.now();
    const res = await srv.getJson(`/api/matches/${id}/snapshot`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('application/json');
    expect(res.headers.get('cache-control')).toBe('no-store');
    const snap = res.json;
    expect(Object.keys(snap).sort()).toEqual(['balls', 'lastSeq', 'match', 'prediction', 'serverTime', 'summaries', 'viewers']);
    expect(Math.abs(snap.serverTime - before)).toBeLessThan(2000);
    expect(snap.lastSeq).toBe(3);
    expect(snap.viewers).toBe(0);
    expect(snap.summaries).toEqual([]);

    // The balls are the REST balls of the game, and the match block says the same as the match list.
    const rest = (await fetchBalls(srv, 0, id)).balls;
    expect(snap.balls).toEqual(rest);
    expect(snap.balls.map((b: Ball) => b.seq)).toEqual(delivered.map((b) => b.seq));
    expect(snap.match).toMatchObject({ id, status: 'live', mode: 'manual', game: 1, innings: 1, lastSeq: 3, oversPerInnings: 1, score: delivered.at(-1)!.score });
    expect(snap.match.teams.home.code).toEqual(expect.any(String));
    const list = (await srv.getJson('/api/matches')).json.matches.find((m: { id: string }) => m.id === id);
    expect(snap.match).toEqual({ ...list, viewers: snap.match.viewers, updatedAt: expect.any(Number) });

    // The window to predict in is the one the predictions endpoint reports.
    const open = (await srv.getJson(`/api/matches/${id}/predictions/open`)).json.open;
    expect(snap.prediction).toEqual({ open });
    expect(open).toEqual({ innings: 2, over: 0 });
  });

  it('is complete before the first ball: no balls, seq 0, the first over open', async () => {
    const id = await createManualMatch(srv, 2);
    const snap = await snapshot(id);
    expect(snap).toMatchObject({ balls: [], lastSeq: 0, summaries: [], prediction: { open: { innings: 1, over: 0 } } });
    expect(snap.match.score).toBeNull();
  });

  it('answers 404 for an unknown match and for an impossible id', async () => {
    expect((await srv.getJson('/api/matches/no-such-match/snapshot')).status).toBe(404);
    expect((await srv.getJson('/api/matches/UPPER/snapshot')).status).toBe(404);
  });
});

describe('freshness', () => {
  it('shows the new ball as soon as it is bowled, and a clock that moves even when nothing else does', async () => {
    const id = await createManualMatch(srv, 2);
    await simulateBalls(srv, id, { balls: 2, event: 'dot' });
    const first = await snapshot(id);
    await sleep(30);
    const second = await snapshot(id);
    expect(second.serverTime).toBeGreaterThan(first.serverTime);
    expect({ ...second, serverTime: 0 }).toEqual({ ...first, serverTime: 0 });
    await simulateBalls(srv, id, { event: 'four' });
    const third = await snapshot(id);
    expect(third.lastSeq).toBe(3);
    expect(third.balls).toHaveLength(3);
    expect(third.balls.at(-1)).toMatchObject({ seq: 3, runs: 4, isFour: true });
    expect(third.match.score.runs).toBe(4);
  });

  it('counts the people watching, live', async () => {
    const id = await createManualMatch(srv, 2);
    expect((await snapshot(id)).viewers).toBe(0);
    const watchers = await WsClient.connectMany(srv.wsBase, 3, { matchId: id });
    try {
      expect((await snapshot(id)).viewers).toBe(3);
      expect((await srv.getJson(`/api/matches/${id}`)).json.match.viewers).toBe(3);
      watchers[0]!.terminate();
      await pollUntil(async () => (await snapshot(id)).viewers === 2, { what: 'the viewer count to drop' });
    } finally {
      watchers.forEach((w) => w.terminate());
    }
    await pollUntil(async () => (await snapshot(id)).viewers === 0, { what: 'every viewer to leave' });
  });

  it('gives a client that connects with since=lastSeq the next ball and nothing it already has', async () => {
    const id = await createManualMatch(srv, 2);
    await simulateBalls(srv, id, { balls: 4, event: 'single' });
    const snap = await snapshot(id);
    const sock = await WsClient.connect(srv.wsBase, { matchId: id, since: snap.lastSeq });
    try {
      await simulateBalls(srv, id, { balls: 2, event: 'single' });
      await sock.waitForBalls(2, 3000);
      expect(sock.seqs).toEqual([snap.lastSeq + 1, snap.lastSeq + 2]);
      expect(seqFault([...snap.balls.map((b: Ball) => b.seq), ...sock.seqs])).toBeNull();
    } finally {
      sock.terminate();
    }
  });
});

describe('games and innings summaries', () => {
  it('lists only the current game\'s balls, and the innings summary of the finished innings', async () => {
    const id = await createManualMatch(srv, 1);
    const listener = await WsClient.connect(srv.wsBase, { matchId: id });
    try {
      // One-over innings: six sixes make 36, and the innings ends on the sixth ball.
      await simulateBalls(srv, id, { balls: 6, event: 'six' });
      const frame = await listener.waitForFrame('innings_summary', () => true, 5000);
      expect(frame.data.summary).toMatchObject({ matchId: id, game: 1, innings: 1, source: 'template' });
      expect(frame.data.summary.highlights).toHaveLength(3);
      expect(frame.data.summary.score).toContain('36/0');
      expect(frame.data.summary.headline).toEqual(expect.any(String));

      const stored = (await srv.getJson(`/api/matches/${id}/summaries`)).json.summaries;
      expect(stored).toHaveLength(1);
      expect(stored[0]).toMatchObject({ innings: 1, source: 'template' });
      expect((await srv.getJson(`/api/matches/${id}/summaries?game=1`)).json.summaries).toHaveLength(1);
      expect((await srv.getJson(`/api/matches/${id}/summaries?game=2`)).json.summaries).toEqual([]);

      // The next ball renews the snapshot, which carries the summary too.
      await simulateBalls(srv, id, { event: 'six' });
      const snap = await snapshot(id);
      expect(snap.summaries).toHaveLength(1);
      expect(snap.summaries[0].headline).toBe(frame.data.summary.headline);

      // Finish the game: the snapshot keeps showing it, with its result, until the next game's first ball.
      await simulateBalls(srv, id, { balls: 5, event: 'six' });
      const finished = await snapshot(id);
      expect(finished.balls.every((b: Ball) => b.game === 1)).toBe(true);
      expect(finished.balls).toHaveLength(12);
      // The chase made 36, exactly the first innings' total: a tie.
      expect(finished.match.result).toBe('Match tied');
      expect(finished.prediction.open).toEqual({ innings: 1, over: 0 });

      const [next] = await simulateBalls(srv, id, { event: 'dot' });
      const fresh = await snapshot(id);
      expect(next.game).toBe(2);
      expect(fresh.balls.map((b: Ball) => b.seq)).toEqual([13]);
      expect(fresh.match).toMatchObject({ game: 2, result: null, lastSeq: 13 });
      expect(fresh.summaries).toEqual([]);
    } finally {
      listener.terminate();
    }
  });
});
