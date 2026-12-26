// The always-live match loops into new games forever: seq never resets, old games are pruned, results and fixtures roll over.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { fetchBalls, pollUntil, scoreboardViolations } from '../helpers/contract';
import { createManualMatch, simulateBalls, startTestServer, type TestServer } from '../helpers/server';
import { WsClient, seqFault } from '../helpers/ws';
import type { Ball } from '../../src/shared/types';

describe('the demo match with one-over innings', () => {
  let srv: TestServer;
  let history: WsClient;

  beforeAll(async () => {
    srv = await startTestServer({ simIntervalMs: 25, overs: 1, env: { RETAIN_GAMES: '2' } });
    history = await WsClient.connect(srv.wsBase, { since: 0 });
    await pollUntil(
      async () => {
        const { rows } = await srv.ctx.db.query<{ n: number }>("select count(*)::int as n from games where match_id = 'demo' and status = 'completed'");
        return rows[0]!.n >= 5;
      },
      { timeoutMs: 30_000, intervalMs: 100, what: 'five finished games' },
    );
    // The row is written before the frame is sent: the client may still be one ball behind.
    await pollUntil(() => history.balls.some((b) => b.game === 5 && b.matchEnd), { timeoutMs: 5_000, intervalMs: 10, what: 'the last ball of game 5' });
  }, 60_000);

  afterAll(async () => {
    history?.terminate();
    await srv?.stop();
  });

  it('keeps seq strictly increasing across games and starts every game at innings 1, over 0', () => {
    const balls = history.balls;
    expect(seqFault(history.seqs)).toBeNull();
    expect(balls[0]!.seq).toBe(1);
    const games = [...new Set(balls.map((b) => b.game))];
    expect(games.slice(0, 5)).toEqual([1, 2, 3, 4, 5]);
    for (const game of games.slice(0, 5)) {
      const own = balls.filter((b) => b.game === game);
      expect(own.at(-1)).toMatchObject({ matchEnd: true });
      expect(own.at(-1)!.result).toEqual(expect.stringMatching(/won by \d+ (runs?|wickets?)|Match tied/));
      expect(own.filter((b) => b.matchEnd)).toHaveLength(1);
      expect(own[0]).toMatchObject({ innings: 1, over: 0, ball: 1, target: null });
      expect(own.some((b) => b.innings === 2)).toBe(true);
      // A game is a complete, correctly scored match.
      expect(scoreboardViolations(own, { oversPerInnings: 1 }), `game ${game}`).toEqual([]);
    }
    for (let i = 1; i < balls.length; i++) {
      if (balls[i]!.game !== balls[i - 1]!.game) expect(balls[i]!.game).toBe(balls[i - 1]!.game + 1);
    }
  });

  it('announces the end of every game with a status frame carrying the result', () => {
    const statuses = history.ofType<{ game: number; result: string; status: string }>('status');
    for (const game of [1, 2, 3, 4]) {
      const last = history.balls.filter((b) => b.game === game).at(-1)!;
      const frame = statuses.find((f) => f.data.game === game);
      expect(frame, `status frame for game ${game}`).toBeTruthy();
      expect(frame!.data).toMatchObject({ type: 'status', status: 'live', game, result: last.result });
    }
  });

  it('never stalls at a game boundary: the gap between balls stays near the interval', () => {
    const frames = history.ballFrames;
    let worst = 0;
    for (let i = 1; i < frames.length; i++) worst = Math.max(worst, frames[i]!.t - frames[i - 1]!.t);
    // The first frames are the replay (back to back); after that one ball per 25 ms. A stall at a boundary would be seconds long.
    expect(worst).toBeLessThan(1000);
  });

  it('prunes games older than RETAIN_GAMES from the database while the match keeps its seq', async () => {
    const { rows: games } = await srv.ctx.db.query<{ game_no: number }>("select distinct game_no from balls where match_id = 'demo' order by game_no");
    const latest = Math.max(...games.map((g) => g.game_no));
    expect(games.length).toBeLessThanOrEqual(2);
    expect(games.map((g) => g.game_no)).toContain(latest);
    // Five games had finished when the setup stopped waiting; the sixth may not have bowled its first ball yet.
    expect(latest).toBeGreaterThanOrEqual(5);
    const { rows } = await srv.ctx.db.query<{ first: number; last: number; n: number }>("select min(seq)::int as first, max(seq)::int as last, count(*)::int as n from balls where match_id = 'demo'");
    // Contiguous seq among what is left: a hole would mean a ball was lost rather than pruned.
    expect(rows[0]!.last - rows[0]!.first + 1).toBe(rows[0]!.n);
    expect(rows[0]!.first).toBeGreaterThan(1);
    const { rows: m } = await srv.ctx.db.query<{ last_seq: number }>("select last_seq from matches where id = 'demo'");
    expect(m[0]!.last_seq).toBeGreaterThanOrEqual(rows[0]!.last);
    // The seq numbers a newly arriving client sees continue where they were; nothing was renumbered.
    const probe = await WsClient.connect(srv.wsBase);
    try {
      await probe.waitForBalls(3, 5000);
      expect(probe.seqs[0]).toBeGreaterThan(rows[0]!.last - 1);
      expect(seqFault(probe.seqs)).toBeNull();
    } finally {
      probe.terminate();
    }
  });

  // The hub's memory forgets a game when the database does, so the balls API never serves more than RETAIN_GAMES games.
  it('serves only the retained games from the balls API', async () => {
    const page = await fetchBalls(srv, 0);
    expect(new Set(page.balls.map((b) => b.game)).size).toBeLessThanOrEqual(2);
  });

  it('answers the balls API without a gap from the first retained ball', async () => {
    const { rows } = await srv.ctx.db.query<{ last: number }>("select max(seq)::int as last from balls where match_id = 'demo'");
    // The API is served from memory, which hears of a ball a moment after the database has it.
    const page = await pollUntil(
      async () => {
        const p = await fetchBalls(srv, 0);
        return p.lastSeq >= rows[0]!.last && p;
      },
      { what: 'the balls API to catch up with the database' },
    );
    expect(seqFault(page.balls.map((b) => b.seq))).toBeNull();
  });

  it('a client behind the pruned history never receives a silent gap', async () => {
    const { rows } = await srv.ctx.db.query<{ first: number }>("select min(seq)::int as first from balls where match_id = 'demo'");
    const behind = await WsClient.connect(srv.wsBase, { since: Math.max(1, rows[0]!.first - 20) });
    try {
      await behind.waitForBalls(5, 5000);
      const resync = behind.ofType('resync');
      if (resync.length === 0) expect(seqFault(behind.seqs)).toBeNull();
      else expect(resync[0]!.data).toMatchObject({ type: 'resync', matchId: 'demo', lastSeq: expect.any(Number) });
    } finally {
      behind.terminate();
    }
  });
});

describe('an admin restart on a manual match', () => {
  let srv: TestServer;

  beforeAll(async () => {
    srv = await startTestServer({ simEnabled: false });
  });

  afterAll(async () => {
    await srv?.stop();
  });

  it('abandons the game, starts the next fixture at once and voids the predictions of the abandoned game', async () => {
    const id = await createManualMatch(srv, 2);
    const fan = await srv.signup();
    expect((await srv.postJson(`/api/matches/${id}/predictions`, { innings: 1, over: 1, bucket: '0-5' }, fan.token)).status).toBe(201);
    const first = await simulateBalls(srv, id, { balls: 3, event: 'single' });
    expect(first.map((b) => b.game)).toEqual([1, 1, 1]);

    const restart = await srv.postJson(`/api/matches/${id}/simulate`, { restart: true }, await srv.adminToken());
    expect(restart.status).toBe(200);
    expect(restart.json.balls).toEqual([]);
    const open = await srv.getJson(`/api/matches/${id}/predictions/open`);
    expect(open.json).toMatchObject({ game: 2, open: { innings: 1, over: 0 } });

    const [next] = await simulateBalls(srv, id, { event: 'dot' });
    expect(next).toMatchObject({ game: 2, innings: 1, over: 0, ball: 1, seq: 4 });
    expect(next.score).toMatchObject({ runs: 0, wickets: 0, legalBalls: 1 });
    const { rows } = await srv.ctx.db.query<{ game_no: number; status: string }>('select game_no, status from games where match_id = $1 order by game_no', [id]);
    expect(rows).toEqual([{ game_no: 1, status: 'abandoned' }, { game_no: 2, status: 'live' }]);

    // The sweep that runs every few seconds settles what belongs to the abandoned game.
    await srv.ctx.overs.reconcile(id, null);
    const list = (await srv.getJson(`/api/matches/${id}/predictions/mine`, fan.token)).json.predictions as Array<{ game: number; status: string }>;
    expect(list.map((p) => [p.game, p.status])).toEqual([[1, 'void']]);
    const balls: Ball[] = (await fetchBalls(srv, 0, id)).balls;
    expect(balls.map((b) => b.seq)).toEqual([1, 2, 3, 4]);
  });

  it('can restart with a new set of balls in the same call', async () => {
    const id = await createManualMatch(srv, 2);
    await simulateBalls(srv, id, { balls: 2, event: 'dot' });
    const balls = await simulateBalls(srv, id, { restart: true, balls: 2, event: 'four' });
    expect(balls.map((b) => [b.seq, b.game, b.runs])).toEqual([[3, 2, 4], [4, 2, 4]]);
  });
});
