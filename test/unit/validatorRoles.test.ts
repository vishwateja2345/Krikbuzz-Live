import { describe, expect, it } from 'vitest';
import { reasonCode, validateCommentaryLine } from '../../src/server/ai/validators';
import { templateCommentary, type BallLike, type CommentaryContext } from '../../src/server/ai/templates';
import { surname } from '../../src/shared/cricket';
import type { DismissalKind } from '../../src/shared/types';
import { playDelivered } from '../helpers/aiFixtures';

const BATTER = 'Aarav Malhotra';
const NON_STRIKER = 'Rohan Deshmukh';
const BOWLER = 'Bharath Vijay';
const KEEPER = 'Naveen Murali';

const KINDS: DismissalKind[] = ['bowled', 'caught', 'caught_bowled', 'lbw', 'stumped', 'runout', 'hitwicket'];

function ball(over: Partial<BallLike> = {}): BallLike {
  return {
    seq: 100, game: 1, innings: 1, over: 4, ball: 3, legal: true, battingTeam: 'MUM', bowlingTeam: 'CHE',
    batter: BATTER, nonStriker: NON_STRIKER, bowler: BOWLER, runs: 0, extras: 0, extraType: null, total: 0,
    isFour: false, isSix: false, wicket: false, dismissal: null, freeHit: false, shot: 'defends', direction: 'back to the bowler',
    delivery: 'good length', score: { runs: 38, wickets: 1, legalBalls: 27, overs: '4.3', runRate: 8.44 }, target: null,
    crease: { striker: BATTER, nonStriker: NON_STRIKER }, inningsEnd: false, matchEnd: false, result: null,
    ...over,
  };
}

const CTX: CommentaryContext = { batterRuns: 23, batterBalls: 17, milestone: null, oversPerInnings: 20, outRuns: 23, outBalls: 17 };

/** The batter is out, taken by KEEPER where the kind has a fielder. */
function wicket(kind: DismissalKind, playerOut = BATTER): BallLike {
  const fielder = kind === 'caught' || kind === 'stumped' || kind === 'runout' ? KEEPER : null;
  return ball({
    wicket: true,
    dismissal: { kind, playerOut, fielder, bowlerCredited: kind !== 'runout' },
    shot: 'mistimes it in the air',
    direction: null,
    score: { runs: 38, wickets: 2, legalBalls: 27, overs: '4.3', runRate: 8.44 },
  });
}

const ok = (b: BallLike, text: string) => expect(validateCommentaryLine(b, CTX, text), text).toEqual({ ok: true });

function rejected(b: BallLike, text: string, code: string) {
  const v = validateCommentaryLine(b, CTX, text);
  expect(v.ok, `"${text}" should be rejected`).toBe(false);
  if (!v.ok) expect(reasonCode(v.reason), `${text} -> ${v.reason}`).toBe(code);
}

describe('role checks on a wicket', () => {
  it('rejects the known holes', () => {
    const caught = wicket('caught');
    rejected(caught, 'OUT! Murali is out for 23, caught off Vijay.', 'role_mismatch');
    rejected(caught, 'Malhotra is caught by Vijay.', 'role_mismatch');
    rejected(wicket('caught', NON_STRIKER), 'Malhotra is caught by Murali.', 'role_mismatch');
    rejected(caught, 'OUT! Malhotra is bowled by Vijay.', 'event_mismatch');
    rejected(caught, 'Kohli would be proud of that catch by Murali.', 'unknown_proper_noun');
  });

  it('rejects a name attached to the wrong job', () => {
    rejected(wicket('caught'), 'Vijay takes the catch and Malhotra is out.', 'role_mismatch');
    rejected(wicket('stumped'), 'Malhotra is out and Vijay whips off the bails.', 'role_mismatch');
    rejected(wicket('runout'), 'Murali is run out by Malhotra.', 'role_mismatch');
    rejected(wicket('lbw'), 'Malhotra is lbw to Deshmukh.', 'role_mismatch');
    rejected(wicket('bowled'), 'Deshmukh dismisses Malhotra, bowled.', 'role_mismatch');
    rejected(wicket('caught_bowled'), 'Caught and bowled by Deshmukh, Malhotra is out.', 'role_mismatch');
    rejected(wicket('caught'), 'Deshmukh is out, caught by Murali off Vijay.', 'role_mismatch');
  });

  it('accepts lines with every name in its own role', () => {
    ok(wicket('caught'), 'Malhotra is caught by Murali off Vijay for 23.');
    ok(wicket('caught'), 'Vijay gets the breakthrough as Murali takes the catch and Malhotra is out for 23.');
    ok(wicket('caught', NON_STRIKER), 'Deshmukh is caught by Murali off Vijay, and Malhotra stays on strike.');
    ok(wicket('caught_bowled'), 'Caught and bowled by Vijay, and Malhotra is out for 23.');
    ok(wicket('bowled'), 'Vijay bowls Malhotra with a good-length ball, out for 23.');
    ok(wicket('lbw'), 'Malhotra is lbw to Vijay for 23.');
    ok(wicket('stumped'), 'Malhotra is stumped by Murali off Vijay.');
    ok(wicket('runout', NON_STRIKER), 'Deshmukh is run out by Murali, and Malhotra survives.');
    ok(wicket('hitwicket'), 'Malhotra is out, hit wicket off Vijay.');
  });
});

describe('role checks on ordinary deliveries', () => {
  it('rejects batting and bowling swapped', () => {
    rejected(ball(), 'Malhotra to Vijay, good length. No run.', 'role_mismatch');
    rejected(ball(), 'Vijay defends back to the bowler.', 'role_mismatch');
    rejected(ball(), 'Malhotra bowls a good-length ball and Vijay defends.', 'role_mismatch');
    rejected(ball(), 'Deshmukh defends it back to the bowler.', 'role_mismatch');
    rejected(ball({ legal: false, extraType: 'wide', extras: 1, total: 1, shot: null, direction: null, delivery: null }), 'Wide from Malhotra.', 'role_mismatch');
  });

  it('accepts them in the right places', () => {
    ok(ball(), 'Vijay to Malhotra, good length. Malhotra defends back to the bowler. No run.');
    ok(ball(), 'Vijay bowls a good-length ball and Malhotra defends back to the bowler.');
    ok(ball(), 'Malhotra defends while Deshmukh watches from the other end.');
    ok(ball({ runs: 1, total: 1, shot: 'pushes', direction: 'to mid-off' }), 'One run off Vijay as Malhotra pushes to mid-off.');
  });
});

describe('sentence-initial words', () => {
  const b = ball();
  it('rejects an unknown name that starts a sentence', () => {
    rejected(b, 'Kohli would be proud of that defence. Malhotra defends back to the bowler.', 'unknown_proper_noun');
    rejected(b, 'Malhotra defends back to the bowler. Dhoni would approve.', 'unknown_proper_noun');
    rejected(b, 'KOHLI WOULD APPROVE. Malhotra defends back to the bowler.', 'unknown_proper_noun');
  });

  it('keeps ordinary openers', () => {
    ok(b, 'Brilliantly done. Malhotra defends back to the bowler.');
    ok(b, 'Solid defence! Malhotra defends back to the bowler.');
    ok(b, 'Good length from Vijay, and Malhotra defends back to the bowler.');
    ok(b, "That's a careful defence from Malhotra.");
    ok(b, 'A dot ball as Malhotra defends back to the bowler.');
  });
});

describe('templates still pass', () => {
  it.each(KINDS)('every template line for a %s, with and without a fielder', (kind) => {
    for (const fielder of [null, KEEPER]) {
      for (const seq of [1, 2, 3, 4, 5, 6, 7, 8]) {
        const b = { ...wicket(kind), seq };
        b.dismissal = { ...b.dismissal!, fielder };
        const text = templateCommentary(b, CTX);
        const v = validateCommentaryLine(b, CTX, text);
        expect(v.ok, `${text} -> ${v.ok ? '' : v.reason}`).toBe(true);
      }
    }
  });

  it('rejects the template with two roles swapped across simulated games', () => {
    let swapped = 0;
    for (let g = 1; g <= 40; g++) {
      for (const d of playDelivered('roles', g)) {
        const b = d.ball;
        const dis = b.dismissal;
        if (!b.wicket || !dis) continue;
        const other = dis.kind === 'caught' || dis.kind === 'stumped' || dis.kind === 'runout' ? dis.fielder : dis.kind === 'bowled' || dis.kind === 'lbw' ? b.bowler : null;
        if (!other || surname(other) === surname(dis.playerOut)) continue;
        const ctx = { ...d.meta, oversPerInnings: d.before.oversPerInnings };
        const a = surname(dis.playerOut);
        const c = surname(other);
        const text = templateCommentary(b, d.meta).replaceAll(a, '\u0000').replaceAll(c, a).replaceAll('\u0000', c);
        const v = validateCommentaryLine(b, ctx, text);
        swapped++;
        expect(v.ok, text).toBe(false);
      }
    }
    expect(swapped).toBeGreaterThan(100);
  });

  it('stays fast on long repetitive input', () => {
    const text = `${'Vijay '.repeat(36)}to Malhotra.`.slice(0, 220);
    const t0 = performance.now();
    validateCommentaryLine(ball(), CTX, text);
    expect(performance.now() - t0).toBeLessThan(200);
  });
});
