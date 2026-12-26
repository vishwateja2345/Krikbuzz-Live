import { describe, expect, it } from 'vitest';
import { newGame, nextDelivery, type StepMeta } from '../../src/server/sim/engine';
import { metaFromStored } from '../../src/server/ai/storedMeta';
import { Activity } from '../../src/server/services/activity';
import type { Ball } from '../../src/shared/types';

function playGame(matchId: string, game: number): { balls: Ball[]; metas: StepMeta[] } {
  let state = newGame(matchId, game, 20);
  const balls: Ball[] = [];
  const metas: StepMeta[] = [];
  while (state.status !== 'completed') {
    const r = nextDelivery(state);
    state = r.state;
    balls.push({ type: 'ball', matchId, seq: balls.length + 1, ts: balls.length, commentary: null, commentarySource: null, ...r.delivery });
    metas.push(r.meta);
  }
  return { balls, metas };
}

describe('metaFromStored', () => {
  it('rebuilds what the live engine reports for every delivery of several games', () => {
    let checked = 0;
    for (const game of [1, 2, 3, 4]) {
      const { balls, metas } = playGame('stored-meta', game);
      balls.forEach((ball, i) => {
        const meta = metas[i]!;
        const got = metaFromStored(ball, balls.filter((b) => b.innings === ball.innings));
        expect(got.batterRuns, `game ${game} ball ${ball.seq} runs`).toBe(meta.batterRuns);
        expect(got.batterBalls, `game ${game} ball ${ball.seq} balls`).toBe(meta.batterBalls);
        expect(got.milestone ?? null, `game ${game} ball ${ball.seq} milestone`).toBe(meta.milestone);
        if (ball.dismissal) {
          expect(got.outRuns, `game ${game} ball ${ball.seq} out runs`).toBe(meta.outRuns);
          expect(got.outBalls, `game ${game} ball ${ball.seq} out balls`).toBe(meta.outBalls);
        }
        checked++;
      });
    }
    expect(checked).toBeGreaterThan(400);
  });

  it('ignores deliveries that came after the ball it describes', () => {
    const { balls, metas } = playGame('stored-meta', 7);
    const first = balls.filter((b) => b.innings === 1);
    const mid = first[Math.floor(first.length / 2)]!;
    const got = metaFromStored(mid, first);
    expect(got.batterRuns).toBe(metas[mid.seq - 1]!.batterRuns);
  });
});

describe('Activity', () => {
  it('is idle until touched, then watched for the window, and the first touch reports the idle spell', () => {
    let now = 1_000_000;
    const a = new Activity(() => 0, 60_000, () => now);
    expect(a.isWatched('m')).toBe(false);
    expect(a.touch('m')).toBe(true);
    expect(a.isWatched('m')).toBe(true);
    now += 59_000;
    expect(a.touch('m')).toBe(false);
    now += 59_000;
    expect(a.isWatched('m')).toBe(true);
    now += 2_000;
    expect(a.isWatched('m')).toBe(false);
    expect(a.touch('m')).toBe(true);
  });

  it('counts connected viewers as watching and keeps matches apart', () => {
    let viewers = 0;
    const now = 5_000_000;
    const a = new Activity((id) => (id === 'a' ? viewers : 0), 1_000, () => now);
    expect(a.isWatched('a')).toBe(false);
    viewers = 2;
    expect(a.isWatched('a')).toBe(true);
    expect(a.isWatched('b')).toBe(false);
    expect(a.touch('a')).toBe(false);
  });

  it('never grows without bound', () => {
    const a = new Activity(() => 0);
    for (let i = 0; i < 2_000; i++) a.touch(`m${i}`);
    expect(a.isWatched('m1999')).toBe(true);
    expect(a.isWatched('m0')).toBe(false);
  });
});
