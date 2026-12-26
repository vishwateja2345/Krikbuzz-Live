// Contract checks for the WebSocket feed: replay before live, no gaps, fan-out to 50 clients, reconnect storms.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { EXTERNAL_BASE_URL, fetchBalls, openTarget, stripCommentary as strip, type ContractTarget } from '../helpers/contract';
import { WsClient, arrivalSpreads, seqFault } from '../helpers/ws';

const range = (from: number, count: number): number[] => Array.from({ length: count }, (_, i) => from + i);
const lastSeqOf = async (t: ContractTarget): Promise<number> => (await fetchBalls(t, 0, t.matchId, 1)).lastSeq;

/** How many balls the load checks wait for: 30 locally; a deployed demo needs 2.5 s per ball, so CONTRACT_BALLS can shorten it. */
const WANT = Number(process.env.CONTRACT_BALLS) || 30;
const LOAD_TIMEOUT_MS = EXTERNAL_BASE_URL ? (WANT + 15) * 3500 : 45_000;

describe('replay and live frames (a ball every 2.5 s)', () => {
  let t: ContractTarget;

  beforeAll(async () => {
    t = await openTarget({ kind: 'cadence' });
  });

  afterAll(async () => {
    await t?.close();
  });

  it('after since=lastSeq-5 the first five frames are exactly the five missed balls, then live balls follow in order', async () => {
    const last = await lastSeqOf(t);
    const sock = await WsClient.connect(t.wsBase, { since: last - 5 });
    try {
      await sock.waitForBalls(7, 15_000);
      expect(sock.frames.slice(0, 5).map((f) => f.data.type)).toEqual(['ball', 'ball', 'ball', 'ball', 'ball']);
      expect(sock.frames.slice(0, 5).map((f) => f.data.seq)).toEqual([last - 4, last - 3, last - 2, last - 1, last]);
      expect(seqFault(sock.seqs)).toBeNull();
      // The replay is served at once; the live balls arrive at the pace of the match.
      expect(sock.frames[4]!.t - sock.openedAt).toBeLessThan(1500);
      const rest = (await fetchBalls(t, last - 5)).balls;
      for (const frame of sock.frames.slice(0, 5)) expect(strip(frame.data)).toEqual(strip(rest.find((b) => b.seq === frame.data.seq)!));
    } finally {
      sock.terminate();
    }
  }, 30_000);

  it('every ball frame is JSON with type "ball" and an integer seq that keeps increasing', async () => {
    const last = await lastSeqOf(t);
    const sock = await WsClient.connect(t.wsBase, { since: last - 8 });
    try {
      await sock.waitForBalls(10, 15_000);
      for (const f of sock.frames) {
        expect(f.data, `frame ${f.raw.slice(0, 80)}`).toBeTruthy();
        expect(typeof f.data.type).toBe('string');
      }
      for (const f of sock.ballFrames) expect(Number.isInteger(f.data.seq)).toBe(true);
      const seqs = sock.seqs;
      expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
      expect(new Set(seqs).size).toBe(seqs.length);
    } finally {
      sock.terminate();
    }
  }, 30_000);

  it('since=0 replays the whole retained history in order and continues live', async () => {
    const page = await fetchBalls(t, 0);
    const sock = await WsClient.connect(t.wsBase, { since: 0 });
    try {
      await sock.waitForSeq(page.lastSeq + 1, 15_000);
      expect(sock.seqs[0]).toBe(page.balls[0]!.seq);
      expect(seqFault(sock.seqs)).toBeNull();
      const got = new Set(sock.seqs);
      for (const b of page.balls) expect(got.has(b.seq), `seq ${b.seq}`).toBe(true);
    } finally {
      sock.terminate();
    }
  }, 30_000);

  it('without since a client only receives live balls', async () => {
    const before = await lastSeqOf(t);
    const sock = await WsClient.connect(t.wsBase);
    try {
      await sock.waitForBalls(2, 15_000);
      expect(sock.seqs[0]).toBeGreaterThan(before);
      expect(seqFault(sock.seqs)).toBeNull();
    } finally {
      sock.terminate();
    }
  }, 30_000);
});

describe('fan-out and reconnects (a ball every 80 ms)', () => {
  let t: ContractTarget;

  beforeAll(async () => {
    t = await openTarget({ kind: 'fast' });
  });

  afterAll(async () => {
    await t?.close();
  });

  it(`50 concurrent clients all receive every ball of a ${WANT}-ball stretch, each ball within 1 s of the others`, async () => {
    const clients = await WsClient.connectMany(t.wsBase, 50);
    try {
      await Promise.all(clients.map((c) => c.waitForBalls(WANT + 3, LOAD_TIMEOUT_MS - 5000)));
      for (const c of clients) expect(seqFault(c.seqs)).toBeNull();
      const start = Math.max(...clients.map((c) => c.seqs[0]!));
      const stretch = range(start, WANT);
      for (const [i, c] of clients.entries()) {
        const have = new Set(c.seqs);
        const missing = stretch.filter((s) => !have.has(s));
        expect(missing, `client ${i} is missing balls`).toEqual([]);
      }
      const spreads = arrivalSpreads(clients, stretch);
      expect(spreads.size).toBe(WANT);
      expect(Math.max(...spreads.values()), 'slowest client behind the fastest, per ball (ms)').toBeLessThan(1000);
      // A local server shares the clock with the test, so the delay from the ball's own timestamp can be bounded too.
      if (!EXTERNAL_BASE_URL) {
        const delays = clients.flatMap((c) => c.ballFrames.filter((f) => stretch.includes(f.data.seq)).map((f) => f.wall - f.data.ts));
        expect(Math.max(...delays), 'fan-out delay after the ball was recorded (ms)').toBeLessThan(1000);
      }
      // Every client got the same ball for the same seq.
      const reference = new Map(clients[0]!.balls.map((b) => [b.seq, strip(b)]));
      for (const c of clients) for (const b of c.balls) if (reference.has(b.seq)) expect(strip(b)).toEqual(reference.get(b.seq));
    } finally {
      clients.forEach((c) => c.terminate());
    }
  }, LOAD_TIMEOUT_MS);

  it('a reconnect storm (25 of 50 clients drop mid-stream) loses no ball, repeats none and keeps the order', async () => {
    const clients = await WsClient.connectMany(t.wsBase, 50);
    const reconnected: WsClient[] = [];
    try {
      await Promise.all(clients.map((c) => c.waitForBalls(5, LOAD_TIMEOUT_MS - 5000)));
      const dropped = clients.slice(0, 25);
      const survivors = clients.slice(25);
      const lastSeen = dropped.map((c) => c.seqs.at(-1)!);
      for (const c of dropped) c.terminate();
      const awayUntil = Math.max(...lastSeen) + 4;
      await Promise.all(survivors.map((c) => c.waitForSeq(awayUntil, LOAD_TIMEOUT_MS - 5000)));

      const back = await Promise.all(dropped.map((_, i) => WsClient.connect(t.wsBase, { since: lastSeen[i] })));
      reconnected.push(...back);
      const goal = Math.max(...survivors.map((c) => c.seqs.at(-1)!)) + 2;
      await Promise.all(back.map((c) => c.waitForSeq(goal, LOAD_TIMEOUT_MS - 5000)));

      const reference = new Map(survivors[0]!.balls.map((b) => [b.seq, strip(b)]));
      for (const [i, c] of back.entries()) {
        expect(c.seqs[0], `client ${i} must resume right after its last seq`).toBe(lastSeen[i]! + 1);
        const whole = [...dropped[i]!.seqs, ...c.seqs];
        expect(seqFault(whole), `client ${i}`).toBeNull();
        for (const b of c.balls) if (reference.has(b.seq)) expect(strip(b)).toEqual(reference.get(b.seq));
      }
      for (const c of survivors) expect(seqFault(c.seqs)).toBeNull();
    } finally {
      [...clients, ...reconnected].forEach((c) => c.terminate());
    }
  }, LOAD_TIMEOUT_MS);

  it('a client that was away for a long stretch replays what it missed before any live ball', async () => {
    const away = EXTERNAL_BASE_URL ? 6 : 25;
    const first = await WsClient.connect(t.wsBase);
    try {
      await first.waitForBalls(3, LOAD_TIMEOUT_MS - 5000);
      const resumeFrom = first.seqs.at(-1)!;
      first.terminate();
      await pollSeq(t, resumeFrom + away);
      const back = await WsClient.connect(t.wsBase, { since: resumeFrom });
      try {
        await back.waitForSeq(resumeFrom + away + 3, LOAD_TIMEOUT_MS - 5000);
        expect(back.seqs[0]).toBe(resumeFrom + 1);
        expect(seqFault(back.seqs)).toBeNull();
      } finally {
        back.terminate();
      }
    } finally {
      first.terminate();
    }
  }, LOAD_TIMEOUT_MS);
});

async function pollSeq(t: ContractTarget, atLeast: number): Promise<void> {
  const deadline = Date.now() + 60_000;
  while ((await lastSeqOf(t)) < atLeast) {
    if (Date.now() > deadline) throw new Error(`the match never reached seq ${atLeast}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}
