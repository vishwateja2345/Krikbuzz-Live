// The WebSocket endpoint: upgrade validation, connection caps, the tiny inbound protocol, resync rules, dead peers, and
// replay-to-live handover under a fast stream.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { pollUntil } from '../helpers/contract';
import { createManualMatch, simulateBalls, startTestServer, type TestServer } from '../helpers/server';
import { UpgradeRejected, WsClient, seqFault } from '../helpers/ws';

describe('upgrade, caps and protocol', () => {
  let srv: TestServer;
  let matchId: string;

  beforeAll(async () => {
    srv = await startTestServer({ simEnabled: false, env: { WS_MAX_PER_IP: '6', WS_MAX_REPLAY: '8', WS_PING_INTERVAL_MS: '150' } });
    matchId = await createManualMatch(srv, 20);
    await simulateBalls(srv, matchId, { balls: 12, event: 'single' });
  });

  afterAll(async () => {
    await srv?.stop();
  });

  const rejection = async (o: Parameters<typeof WsClient.connect>[1]): Promise<UpgradeRejected> => {
    const err = await WsClient.connect(srv.wsBase, o).then(
      (c) => {
        c.terminate();
        return null;
      },
      (e: unknown) => e,
    );
    expect(err, 'the upgrade should have been refused').toBeInstanceOf(UpgradeRejected);
    return err as UpgradeRejected;
  };

  it('answers a malformed since with HTTP 400 before upgrading', async () => {
    for (const since of ['abc', '-1', '1.5', '99999999999', '1e3', '0x10', ' 5']) {
      const err = await rejection({ matchId, since });
      expect(err.status, `since=${since}`).toBe(400);
      expect(JSON.parse(err.body)).toMatchObject({ error: 'invalid_since' });
    }
  });

  it('treats an empty since as "live only"', async () => {
    const sock = await WsClient.connect(srv.wsBase, { pathAndQuery: `/ws?matchId=${matchId}&since=` });
    try {
      await sock.waitFor(() => true, 100, 'nothing');
      await simulateBalls(srv, matchId, { event: 'dot' });
      await sock.waitForBalls(1, 5000);
      expect(sock.balls[0]!.seq).toBeGreaterThan(12);
    } finally {
      sock.terminate();
    }
  });

  it('answers 404 for an unknown match, an impossible match id and any path other than /ws', async () => {
    for (const o of [{ matchId: 'no-such-match' }, { matchId: 'UPPER' }, { matchId: 'x'.repeat(80) }, { pathAndQuery: '/socket' }, { pathAndQuery: '/ws/extra?matchId=' + matchId }, { pathAndQuery: '/' }]) {
      const err = await rejection(o);
      expect(err.status, JSON.stringify(o)).toBe(404);
      expect(JSON.parse(err.body).error).toEqual(expect.any(String));
    }
    // Asking for a match that does not exist leaves nothing behind in the hub.
    expect(Object.keys(srv.ctx.hub.stats().matches)).not.toContain('no-such-match');
  });

  it('caps connections per address (WS_MAX_PER_IP) with 429, and frees the slot when a client leaves', async () => {
    const open = await WsClient.connectMany(srv.wsBase, 6, { matchId });
    try {
      const err = await rejection({ matchId });
      expect(err.status).toBe(429);
      expect(JSON.parse(err.body).error).toBe('too_many_connections');
      expect(srv.ctx.hub.stats().connections).toBe(6);
      const matchRow = (await srv.getJson(`/api/matches/${matchId}`)).json.match;
      expect(matchRow.viewers).toBe(6);

      open[0]!.terminate();
      const replacement = await pollUntil(() => WsClient.connect(srv.wsBase, { matchId }).catch(() => null), { timeoutMs: 3000, intervalMs: 50, what: 'a free connection slot' });
      expect(replacement).toBeInstanceOf(WsClient);
      replacement.terminate();
    } finally {
      open.forEach((c) => c.terminate());
    }
    await pollUntil(() => srv.ctx.hub.stats().connections === 0, { timeoutMs: 3000, what: 'every connection to be released' });
  });

  it('answers the text "ping" with a pong and ignores everything else', async () => {
    const sock = await WsClient.connect(srv.wsBase, { matchId });
    try {
      sock.send('hello');
      sock.send('{"type":"ping"}');
      sock.send('PING');
      sock.send('ping');
      const pong = await sock.waitForFrame('pong', () => true, 2000);
      expect(Math.abs(pong.data.t - Date.now())).toBeLessThan(2000);
      expect(sock.frames).toHaveLength(1);
    } finally {
      sock.terminate();
    }
  });

  it('closes a client that sends more than 1 KB at once (1009) and leaves the others alone', async () => {
    const [noisy, bystander] = await WsClient.connectMany(srv.wsBase, 2, { matchId });
    try {
      noisy!.send('x'.repeat(2000));
      expect((await noisy!.waitClosed(3000)).code).toBe(1009);
      await simulateBalls(srv, matchId, { event: 'dot' });
      await bystander!.waitForBalls(1, 5000);
      expect(bystander!.closed).toBeNull();
    } finally {
      noisy!.terminate();
      bystander!.terminate();
    }
  });

  it('closes a client that floods it with messages (1008)', async () => {
    const sock = await WsClient.connect(srv.wsBase, { matchId });
    try {
      for (let i = 0; i < 120; i++) sock.send('ping');
      const closed = await sock.waitClosed(3000);
      expect(closed.code).toBe(1008);
    } finally {
      sock.terminate();
    }
  });

  it('tells a client that is ahead of the server to start over (resync), then streams live from the server\'s seq', async () => {
    const id = await createManualMatch(srv, 20);
    await simulateBalls(srv, id, { balls: 5, event: 'dot' });
    const sock = await WsClient.connect(srv.wsBase, { matchId: id, since: 10_000 });
    try {
      const resync = await sock.waitForFrame('resync', () => true, 3000);
      expect(resync.data).toEqual({ type: 'resync', matchId: id, reason: 'since_ahead_of_server', lastSeq: 5 });
      expect(sock.balls).toHaveLength(0);
      await simulateBalls(srv, id, { event: 'dot' });
      await sock.waitForBalls(1, 3000);
      expect(sock.seqs).toEqual([6]);
    } finally {
      sock.terminate();
    }
  });

  it('answers resync instead of an endless replay when the client is more than WS_MAX_REPLAY balls behind', async () => {
    const id = await createManualMatch(srv, 20);
    await simulateBalls(srv, id, { balls: 12, event: 'dot' });
    const exactly = await WsClient.connect(srv.wsBase, { matchId: id, since: 4 });
    const tooFar = await WsClient.connect(srv.wsBase, { matchId: id, since: 3 });
    try {
      await exactly.waitForBalls(8, 3000);
      expect(exactly.seqs).toEqual([5, 6, 7, 8, 9, 10, 11, 12]);
      expect(exactly.ofType('resync')).toHaveLength(0);
      const resync = await tooFar.waitForFrame('resync', () => true, 3000);
      expect(resync.data).toMatchObject({ reason: 'too_far_behind', lastSeq: 12 });
      expect(tooFar.balls).toHaveLength(0);
      await simulateBalls(srv, id, { event: 'dot' });
      await tooFar.waitForBalls(1, 3000);
      expect(tooFar.seqs).toEqual([13]);
    } finally {
      exactly.terminate();
      tooFar.terminate();
    }
  });

  it('drops a peer that stops answering protocol pings and keeps one that does', async () => {
    const dead = await WsClient.connect(srv.wsBase, { matchId, autoPong: false });
    const alive = await WsClient.connect(srv.wsBase, { matchId });
    try {
      const closed = await dead.waitClosed(3000);
      expect(closed.code).toBe(1006);
      await new Promise((r) => setTimeout(r, 600));
      expect(alive.closed).toBeNull();
    } finally {
      dead.terminate();
      alive.terminate();
    }
  });
});

describe('replay hands over to live without a gap or a repeat, even while balls arrive every 15 ms', () => {
  let srv: TestServer;

  beforeAll(async () => {
    srv = await startTestServer({ simIntervalMs: 15 });
    await pollUntil(() => srv.ctx.hub.lastSeq('demo') >= 60, { timeoutMs: 10_000, what: 'sixty balls' });
  });

  afterAll(async () => {
    await srv?.stop();
  });

  it('forty clients joining at random moments, each from a different since, all see a contiguous stream', async () => {
    const joined: Array<{ client: WsClient; since: number }> = [];
    await Promise.all(
      Array.from({ length: 40 }, async (_, i) => {
        await new Promise((r) => setTimeout(r, Math.floor(Math.random() * 120)));
        const since = Math.max(0, srv.ctx.hub.lastSeq('demo') - 5 - i * 3);
        joined.push({ client: await WsClient.connect(srv.wsBase, { since }), since });
      }),
    );
    try {
      const goal = Math.max(...joined.map((j) => j.since)) + 80;
      await Promise.all(joined.map((j) => j.client.waitForSeq(goal, 20_000)));
      for (const { client, since } of joined) {
        expect(client.seqs[0], `a client with since=${since} starts right after it`).toBe(since + 1);
        expect(seqFault(client.seqs), `since=${since}`).toBeNull();
        expect(client.ofType('resync')).toHaveLength(0);
      }
    } finally {
      joined.forEach((j) => j.client.terminate());
    }
  }, 40_000);
});
