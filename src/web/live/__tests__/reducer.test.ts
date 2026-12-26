import { describe, expect, it } from 'vitest';
import type { Ball } from '../../../shared/types';
import type { StoredSnapshot } from '../../pwa/snapshotStore';
import { makeBall, makeMatch, simGame, T0 } from '../../lib/__tests__/fixtures';
import {
  DEFAULT_BALL_INTERVAL_MS,
  applyBall,
  applyCommentary,
  applyMatch,
  applySnapshot,
  applyStatus,
  applyStored,
  emptyCore,
  estimateBallInterval,
  isAutoTicking,
  mergeBalls,
  type LiveCore,
  type SnapshotResponse,
} from '../reducer';

const ball = (seq: number, over: Partial<Ball> = {}) => makeBall({ seq, ts: T0 + seq * 2500, ...over });

function coreWith(balls: Ball[]): LiveCore {
  let core: LiveCore = { ...emptyCore(), match: makeMatch() };
  for (const b of balls) core = applyBall(core, b, T0).core;
  return core;
}

function snapshot(balls: Ball[], over: Partial<SnapshotResponse> = {}): SnapshotResponse {
  return {
    match: makeMatch({ lastSeq: balls[balls.length - 1]?.seq ?? 0 }),
    balls,
    lastSeq: balls[balls.length - 1]?.seq ?? 0,
    serverTime: T0,
    prediction: { open: null },
    viewers: 7,
    summaries: [],
    ...over,
  };
}

describe('applyBall', () => {
  it('appends contiguous balls and tracks lastSeq', () => {
    let core = coreWith([]);
    const r1 = applyBall(core, ball(1), T0 + 10);
    expect(r1.result).toBe('applied');
    core = r1.core;
    core = applyBall(core, ball(2), T0 + 20).core;
    expect(core.balls.map((b) => b.seq)).toEqual([1, 2]);
    expect(core.lastSeq).toBe(2);
    expect(core.updatedAt).toBe(T0 + 20);
    expect(core.stale).toBe(false);
  });

  it('ignores a ball it has already seen (dedupe by seq)', () => {
    const core = coreWith([ball(1), ball(2)]);
    const again = applyBall(core, ball(2), T0);
    expect(again.result).toBe('duplicate');
    expect(again.core).toBe(core);
    expect(applyBall(core, ball(1), T0).result).toBe('duplicate');
  });

  it('reports a gap instead of applying a ball that skips a seq', () => {
    const core = coreWith([ball(1), ball(2)]);
    const r = applyBall(core, ball(4), T0);
    expect(r.result).toBe('gap');
    expect(r.core).toBe(core);
  });

  it('starts a fresh array when a ball of a newer game arrives and keeps only that game', () => {
    const core = coreWith([ball(1), ball(2), ball(3)]);
    const r = applyBall(core, ball(4, { game: 2 }), T0);
    expect(r.result).toBe('applied');
    expect(r.core.balls.map((b) => [b.seq, b.game])).toEqual([[4, 2]]);
    expect(r.core.lastSeq).toBe(4);
  });

  it('ignores a ball of an older game', () => {
    const core = coreWith([ball(1, { game: 2 })]);
    expect(applyBall(core, ball(2, { game: 1 }), T0).result).toBe('ignored');
  });

  it('applies commentary that arrived before its ball', () => {
    let core = coreWith([ball(1)]);
    core = applyCommentary(core, 2, { text: 'Lovely shot.', source: 'llm' });
    expect(core.balls).toHaveLength(1);
    expect(core.pending.get(2)).toEqual({ text: 'Lovely shot.', source: 'llm' });
    core = applyBall(core, ball(2, { commentary: 'Template line.', commentarySource: 'template' }), T0).core;
    const b = core.balls[1]!;
    expect(b.commentary).toBe('Lovely shot.');
    expect(b.commentarySource).toBe('llm');
    expect(core.pending.size).toBe(0);
  });

  it('updates commentary of a known ball without touching the others and never downgrades an LLM line', () => {
    let core = coreWith([ball(1), ball(2)]);
    const first = core.balls[0]!;
    core = applyCommentary(core, 2, { text: 'AI line', source: 'llm' });
    expect(core.balls[0]).toBe(first);
    expect(core.balls[1]!.commentary).toBe('AI line');
    const same = applyCommentary(core, 2, { text: 'Template line', source: 'template' });
    expect(same).toBe(core);
    expect(same.balls[1]!.commentary).toBe('AI line');
  });

  it('drops commentary for balls older than anything held', () => {
    const core: LiveCore = { ...emptyCore(), match: makeMatch(), balls: [ball(5), ball(6)], lastSeq: 6 };
    const next = applyCommentary(core, 2, { text: 'old', source: 'llm' });
    expect(next).toBe(core);
    expect(next.pending.size).toBe(0);
  });

  it('caps the pending commentary map', () => {
    let core = coreWith([ball(1)]);
    for (let seq = 2; seq < 200; seq++) core = applyCommentary(core, seq, { text: `t${seq}`, source: 'llm' });
    expect(core.pending.size).toBeLessThanOrEqual(64);
    expect(core.pending.has(199)).toBe(true);
    expect(core.pending.has(2)).toBe(false);
  });
});

describe('mergeBalls', () => {
  it('unions by seq, sorts, and keeps the latest game only', () => {
    const merged = mergeBalls([ball(3), ball(1)], [ball(2), ball(3), ball(4, { game: 2 })]);
    expect(merged.map((b) => b.seq)).toEqual([4]);
    const same = mergeBalls([ball(3), ball(1)], [ball(2), ball(3)]);
    expect(same.map((b) => b.seq)).toEqual([1, 2, 3]);
  });

  it('keeps an LLM line the incoming copy lacks', () => {
    const mine = ball(1, { commentary: 'AI', commentarySource: 'llm' });
    const merged = mergeBalls([mine], [ball(1, { commentary: 'template', commentarySource: 'template' })]);
    expect(merged[0]!.commentary).toBe('AI');
    expect(merged[0]!.commentarySource).toBe('llm');
  });
});

describe('applySnapshot', () => {
  it('replaces the state with the fresh snapshot', () => {
    const core = applyStored(emptyCore(), { matchId: 'demo', savedAt: T0 - 5000, match: makeMatch(), balls: [ball(1), ball(2)], lastSeq: 2 });
    expect(core.stale).toBe(true);
    const next = applySnapshot(core, snapshot([ball(1), ball(2), ball(3), ball(4)]), T0 + 99);
    expect(next.balls.map((b) => b.seq)).toEqual([1, 2, 3, 4]);
    expect(next.lastSeq).toBe(4);
    expect(next.stale).toBe(false);
    expect(next.updatedAt).toBe(T0 + 99);
  });

  it('does not rewind when the snapshot is older than balls already delivered by the socket', () => {
    const core = coreWith([ball(1), ball(2), ball(3), ball(4), ball(5)]);
    const next = applySnapshot(core, snapshot([ball(1), ball(2), ball(3)]));
    expect(next.balls.map((b) => b.seq)).toEqual([1, 2, 3, 4, 5]);
    expect(next.lastSeq).toBe(5);
  });

  it('replaces everything when the server restarted and seq is far behind', () => {
    const core: LiveCore = { ...emptyCore(), match: makeMatch(), balls: [ball(500), ball(501)], lastSeq: 501 };
    const next = applySnapshot(core, snapshot([ball(1), ball(2)]));
    expect(next.balls.map((b) => b.seq)).toEqual([1, 2]);
    expect(next.lastSeq).toBe(2);
  });

  it('keeps lastSeq of a snapshot with no balls yet in the new game', () => {
    const next = applySnapshot(emptyCore(), snapshot([], { lastSeq: 480, match: makeMatch({ game: 2 }) }));
    expect(next.balls).toEqual([]);
    expect(next.lastSeq).toBe(480);
  });

  it('keeps LLM commentary the snapshot has not caught up with', () => {
    let core = coreWith([ball(1), ball(2)]);
    core = applyCommentary(core, 2, { text: 'AI', source: 'llm' });
    const next = applySnapshot(core, snapshot([ball(1), ball(2, { commentary: 'template', commentarySource: 'template' }), ball(3)]));
    expect(next.balls[1]!.commentary).toBe('AI');
  });

  it('applies pending commentary to balls that arrive through the snapshot', () => {
    let core = coreWith([ball(1)]);
    core = applyCommentary(core, 3, { text: 'AI three', source: 'llm' });
    const next = applySnapshot(core, snapshot([ball(1), ball(2), ball(3)]));
    expect(next.balls[2]!.commentary).toBe('AI three');
    expect(next.pending.size).toBe(0);
  });
});

describe('applyStored and applyStatus', () => {
  const stored: StoredSnapshot = { matchId: 'demo', savedAt: T0 - 60_000, match: makeMatch(), balls: [ball(2), ball(1)], lastSeq: 2 };

  it('paints the cache as stale, sorted, with its save time', () => {
    const core = applyStored(emptyCore(), stored);
    expect(core.balls.map((b) => b.seq)).toEqual([1, 2]);
    expect(core.stale).toBe(true);
    expect(core.updatedAt).toBe(T0 - 60_000);
  });

  it('ignores the cache once something fresher is on screen', () => {
    const fresh = applySnapshot(emptyCore(), snapshot([ball(1), ball(2), ball(3)]));
    expect(applyStored(fresh, stored)).toBe(fresh);
  });

  it('patches status and result from a status frame, leaving the team details to a match refresh', () => {
    const core = coreWith([ball(1)]);
    const next = applyStatus(core, { type: 'status', matchId: 'demo', status: 'completed', game: 2, result: 'MUM won by 4 runs', ts: T0 });
    expect(next.match?.status).toBe('completed');
    expect(next.match?.result).toBe('MUM won by 4 runs');
    expect(next.match?.game).toBe(1);
    expect(applyStatus(next, { type: 'status', matchId: 'demo', status: 'completed', game: 2, result: 'MUM won by 4 runs', ts: T0 })).toBe(next);
    expect(applyStatus(emptyCore(), { type: 'status', matchId: 'demo', status: 'live', game: 1, result: null, ts: T0 }).match).toBeNull();
  });
});

describe('applyMatch', () => {
  const del = { code: 'DEL', name: 'Delhi Dragons', color: '#ef4444' };
  const kol = { code: 'KOL', name: 'Kolkata Kestrels', color: '#8b5cf6' };

  it('takes the teams and title of a new game', () => {
    const core = coreWith([ball(1)]);
    const next = applyMatch(core, makeMatch({ game: 2, title: 'Delhi Dragons v Kolkata Kestrels', teams: { home: del, away: kol } }));
    expect(next.match?.teams.home.code).toBe('DEL');
    expect(next.match?.game).toBe(2);
    expect(next.balls).toBe(core.balls);
  });

  it('keeps the same object when only viewers, score or lastSeq moved', () => {
    const core = coreWith([ball(1)]);
    expect(applyMatch(core, makeMatch({ viewers: 999, lastSeq: 55, updatedAt: T0 + 5 }))).toBe(core);
  });

  it('sets the match when there was none', () => {
    expect(applyMatch(emptyCore(), makeMatch()).match).not.toBeNull();
  });
});

describe('estimateBallInterval', () => {
  const at = (...gaps: number[]): Ball[] => {
    let ts = T0;
    const out = [ball(1, { ts })];
    gaps.forEach((g, i) => {
      ts += g;
      out.push(ball(i + 2, { ts }));
    });
    return out;
  };

  it('defaults to 2.5 s without enough history', () => {
    expect(estimateBallInterval([])).toBe(DEFAULT_BALL_INTERVAL_MS);
    expect(estimateBallInterval(at())).toBe(DEFAULT_BALL_INTERVAL_MS);
  });

  it('uses the median gap of the last six balls', () => {
    expect(estimateBallInterval(at(9000, 9000, 9000, 2000, 2200, 2400, 2600, 2800))).toBe(2400);
  });

  it('averages the middle two when the count is even', () => {
    expect(estimateBallInterval(at(2000, 3000, 2000, 3000, 2000))).toBe(2000);
    expect(estimateBallInterval(at(2000, 3000))).toBe(2500);
  });

  it('clamps to 1..6 seconds and skips non-positive gaps', () => {
    expect(estimateBallInterval(at(200, 200, 200))).toBe(1000);
    expect(estimateBallInterval(at(60_000, 60_000))).toBe(6000);
    expect(estimateBallInterval(at(0, 0, 0))).toBe(DEFAULT_BALL_INTERVAL_MS);
  });

  it('works on a real simulated game', () => {
    expect(estimateBallInterval(simGame(1).slice(0, 30))).toBe(2500);
  });
});

describe('isAutoTicking', () => {
  it('is true only for a live auto match', () => {
    expect(isAutoTicking(makeMatch())).toBe(true);
    expect(isAutoTicking(makeMatch({ mode: 'manual' }))).toBe(false);
    expect(isAutoTicking(makeMatch({ status: 'completed' }))).toBe(false);
    expect(isAutoTicking(null)).toBe(false);
  });
});
