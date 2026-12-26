import { describe, expect, it } from 'vitest';
import { MAX_LINE_CHARS, reasonCode, validateCommentaryLine, validateSummary, type SummaryFacts } from '../../src/server/ai/validators';
import { templateCommentary, type BallLike, type CommentaryContext } from '../../src/server/ai/templates';
import { allPlayerNames } from '../../src/shared/teams';
import { Rng } from '../../src/server/sim/rng';
import { playDelivered } from '../helpers/aiFixtures';

const BATTER = 'Aarav Malhotra';
const NON_STRIKER = 'Rohan Deshmukh';
const BOWLER = 'Bharath Vijay';
const KEEPER = 'Naveen Murali';

/** 38/1 after 4.3 overs, MUM batting against CHE, a dot ball to Malhotra on 23 (17). */
function ball(over: Partial<BallLike> = {}): BallLike {
  return {
    seq: 100,
    game: 1,
    innings: 1,
    over: 4,
    ball: 3,
    legal: true,
    battingTeam: 'MUM',
    bowlingTeam: 'CHE',
    batter: BATTER,
    nonStriker: NON_STRIKER,
    bowler: BOWLER,
    runs: 0,
    extras: 0,
    extraType: null,
    total: 0,
    isFour: false,
    isSix: false,
    wicket: false,
    dismissal: null,
    freeHit: false,
    shot: 'defends',
    direction: 'back to the bowler',
    delivery: 'good length',
    score: { runs: 38, wickets: 1, legalBalls: 27, overs: '4.3', runRate: 8.44 },
    target: null,
    crease: { striker: BATTER, nonStriker: NON_STRIKER },
    inningsEnd: false,
    matchEnd: false,
    result: null,
    ...over,
  };
}

const CTX: CommentaryContext = { batterRuns: 23, batterBalls: 17, milestone: null, oversPerInnings: 20 };

const four = () => ball({ runs: 4, total: 4, isFour: true, shot: 'cover drive', direction: 'through the covers', score: { runs: 42, wickets: 1, legalBalls: 27, overs: '4.3', runRate: 9.33 } });
const six = () => ball({ runs: 6, total: 6, isSix: true, shot: 'pull', direction: 'over deep square leg', score: { runs: 44, wickets: 1, legalBalls: 27, overs: '4.3', runRate: 9.78 } });
const single = () => ball({ runs: 1, total: 1, shot: 'pushes', direction: 'to mid-off' });
const wide = () => ball({ legal: false, extraType: 'wide', extras: 1, total: 1, shot: null, direction: null, delivery: 'down the leg side' });
const noBall = () => ball({ legal: false, extraType: 'noball', extras: 1, total: 1, delivery: 'full toss' });
const wicket = (kind: NonNullable<BallLike['dismissal']>['kind'], extra: Partial<BallLike> = {}) =>
  ball({
    wicket: true,
    dismissal: { kind, playerOut: BATTER, fielder: kind === 'caught' || kind === 'stumped' || kind === 'runout' ? KEEPER : null, bowlerCredited: kind !== 'runout' },
    shot: 'mistimes it in the air',
    direction: null,
    score: { runs: 38, wickets: 2, legalBalls: 27, overs: '4.3', runRate: 8.44 },
    ...extra,
  });
const WICKET_CTX: CommentaryContext = { ...CTX, outRuns: 23, outBalls: 17 };

type Case = [name: string, ball: BallLike, ctx: CommentaryContext, text: string];

function expectOk(c: Case) {
  const [, b, ctx, text] = c;
  expect(validateCommentaryLine(b, ctx, text)).toEqual({ ok: true });
}

function expectRejected(c: Case, code: string, detail?: string) {
  const [, b, ctx, text] = c;
  const v = validateCommentaryLine(b, ctx, text);
  expect(v.ok, `"${text}" should be rejected`).toBe(false);
  if (!v.ok) {
    expect(reasonCode(v.reason), `reason for "${text}" was ${v.reason}`).toBe(code);
    if (detail) expect(v.reason).toContain(detail);
  }
}

describe('validateCommentaryLine: grounded lines are accepted', () => {
  const accepted: Case[] = [
    ['four', four(), CTX, 'FOUR! Malhotra drives through the covers off Vijay.'],
    ['four with the batter tally', four(), CTX, 'Malhotra cover drives for four and moves to 23 off 17 balls, taking MUM to 42/1.'],
    ['six', six(), CTX, 'SIX! Malhotra pulls Vijay over deep square leg.'],
    ['six, gone for six', six(), CTX, "That's gone for six, over deep square leg!"],
    ['dot ball', ball(), CTX, 'Dot ball, Malhotra defends back to the bowler.'],
    ['dot ball with a pronoun one', ball({ shot: 'plays and misses', direction: 'at one outside off' }), CTX, 'Malhotra plays and misses at one outside off.'],
    ['single', single(), CTX, 'A quick single as Malhotra pushes to mid-off.'],
    ['one run', single(), CTX, 'One run, Malhotra pushes to mid-off.'],
    ['two runs', ball({ runs: 2, total: 2, shot: 'flicks', direction: 'to square leg' }), CTX, 'Malhotra flicks to square leg for two runs.'],
    ['wide', wide(), CTX, 'Wide down the leg side from Vijay, one run to the total.'],
    ['wide plus four', ball({ legal: false, extraType: 'wide', extras: 5, total: 5, shot: null, direction: null, delivery: 'wide outside off' }), CTX, 'Wide outside off and it runs away, 5 runs added to the total.'],
    ['no-ball with a free hit next', noBall(), CTX, 'No-ball from Vijay, a free hit comes next.'],
    ['free hit ball', ball({ freeHit: true }), CTX, 'Free hit! Malhotra defends back to the bowler.'],
    ['byes', ball({ extraType: 'bye', extras: 2, total: 2, shot: null, direction: null }), CTX, '2 byes as the ball beats Malhotra and the keeper.'],
    ['leg byes', ball({ extraType: 'legbye', extras: 1, total: 1, shot: null, direction: null }), CTX, 'A leg bye off the pads.'],
    ['bowled', wicket('bowled'), WICKET_CTX, 'Malhotra is bowled by Vijay for 23!'],
    ['bowled, bowled a yorker', wicket('bowled', { delivery: 'yorker' }), WICKET_CTX, 'Vijay bowled a yorker and the stumps are shattered, Malhotra is out.'],
    ['caught with a catcher', wicket('caught'), WICKET_CTX, 'Caught! Murali takes it and Malhotra departs for 23 off 17 balls. MUM 38/2 after 4.3 overs.'],
    ['lbw', wicket('lbw'), WICKET_CTX, 'Plumb in front, Malhotra is out lbw to Vijay for 23.'],
    ['stumped', wicket('stumped'), WICKET_CTX, 'Stumped! Murali whips off the bails and Malhotra has to go.'],
    ['run out', wicket('runout'), WICKET_CTX, 'Run out! Murali breaks the stumps and Malhotra is gone for 23.'],
    ['caught and bowled', wicket('caught_bowled', { dismissal: { kind: 'caught_bowled', playerOut: BATTER, fielder: BOWLER, bowlerCredited: true } }), WICKET_CTX, 'Caught and bowled by Vijay, Malhotra is out for 23.'],
    ['hit wicket', wicket('hitwicket'), WICKET_CTX, 'Hit wicket! Malhotra disturbs the stumps and is out for 23.'],
    ['a wicket worded without the usual words', wicket('caught'), WICKET_CTX, 'Malhotra goes for 23 as Murali holds on to the chance off Vijay.'],
    ['fifty', ball({ runs: 1, total: 1, shot: 'pushes', direction: 'to mid-off' }), { batterRuns: 50, batterBalls: 31, milestone: 50 }, 'Malhotra brings up his fifty with a quick single.'],
    ['half-century and 50 as digits', single(), { batterRuns: 50, batterBalls: 31, milestone: 50 }, 'Half-century for Malhotra, 50 off 31 balls!'],
    ['hundred', single(), { batterRuns: 100, batterBalls: 58, milestone: 100 }, 'Malhotra reaches a hundred with a single to mid-off.'],
    ['end of the over', ball({ ball: 6, over: 3, score: { runs: 38, wickets: 1, legalBalls: 24, overs: '4.0', runRate: 9.5 } }), CTX, 'End of the over, MUM are 38/1 after 4 overs.'],
    ['end of the innings', ball({ inningsEnd: true, ball: 6, over: 19, score: { runs: 164, wickets: 6, legalBalls: 120, overs: '20.0', runRate: 8.2 } }), CTX, 'That is the end of the innings, MUM finish on 164/6 and Chennai need 165.'],
    [
      'chase maths',
      ball({ innings: 2, target: 165, score: { runs: 38, wickets: 1, legalBalls: 27, overs: '4.3', runRate: 8.44 }, battingTeam: 'MUM', bowlingTeam: 'CHE' }),
      CTX,
      'MUM need 127 more to win from 93 balls, with 9 wickets in hand.',
    ],
    [
      'match end',
      ball({
        innings: 2,
        inningsEnd: true,
        matchEnd: true,
        target: 165,
        battingTeam: 'MUM',
        bowlingTeam: 'CHE',
        result: 'Mumbai Monsoons won by 6 wickets (24 balls left)',
        score: { runs: 165, wickets: 4, legalBalls: 96, overs: '16.0', runRate: 10.31 },
      }),
      CTX,
      'Mumbai Monsoons win it by 6 wickets with 24 balls left, chasing down 165.',
    ],
    ['possessive and surnames', four(), CTX, "Malhotra's cover drive through the covers is worth four, Vijay can only watch."],
    ['full names', four(), CTX, 'Aarav Malhotra drives through the covers off Bharath Vijay for four.'],
    ['non-striker mentioned', single(), CTX, 'Malhotra pushes to mid-off and Deshmukh is on strike next.'],
    ['ordinals that match', ball({ ball: 3 }), CTX, 'The third ball of the fifth over, Malhotra defends back to the bowler.'],
    ['T20 is not a statistic', ball(), CTX, 'Typical T20 cricket, Malhotra defends back to the bowler.'],
  ];
  it.each(accepted)('%s', (...c) => expectOk(c));
});

describe('validateCommentaryLine: format', () => {
  const bad: Array<[string, string, string]> = [
    ['empty', '', 'empty'],
    ['blank', '   ', 'empty'],
    ['newline', 'FOUR!\nWhat a shot', 'multiline'],
    ['carriage return', 'FOUR!\rWhat a shot', 'multiline'],
    ['tab', 'FOUR!\tWhat a shot', 'control_chars'],
    ['zero-width space', 'FOU\u200bR! Malhotra drives through the covers', 'control_chars'],
    ['too long', `FOUR! ${'Malhotra drives through the covers. '.repeat(10)}`, 'too_long'],
    ['bold markdown', '**FOUR!** Malhotra drives through the covers', 'markdown'],
    ['underscore markdown', '_FOUR!_ Malhotra drives through the covers', 'markdown'],
    ['code ticks', '`FOUR!` Malhotra drives through the covers', 'markdown'],
    ['bullet', '- FOUR! Malhotra drives through the covers', 'markdown'],
    ['numbered list', '1. FOUR! Malhotra drives through the covers', 'markdown'],
    ['link', 'FOUR! [Malhotra](https://example.com) drives', 'markdown'],
    ['emoji', 'FOUR! Malhotra drives through the covers \u{1F3CF}', 'emoji'],
    ['emoji in the middle', 'FOUR! \u{1F525} Malhotra drives through the covers', 'emoji'],
    ['smiley', 'FOUR! Malhotra drives through the covers :)', 'emoji'],
    ['hashtag', 'FOUR! Malhotra drives through the covers #MUMvCHE', 'hashtag'],
    ['url', 'FOUR! Malhotra drives through the covers www.cricket.com', 'url_or_handle'],
    ['handle', 'FOUR! Malhotra drives through the covers, says @commentator', 'url_or_handle'],
    ['json leftovers', '{"seq":100,"text":"FOUR!"}', 'json_artifact'],
    ['assistant chatter', 'As an AI I cannot watch the match', 'meta_text'],
    ['only digits', '4 4 4', 'no_letters'],
  ];
  it.each(bad)('rejects %s', (_name, text, code) => {
    const v = validateCommentaryLine(four(), CTX, text);
    expect(v.ok).toBe(false);
    if (!v.ok) expect(reasonCode(v.reason)).toBe(code);
  });

  it('allows up to the maximum length and rejects anything longer', () => {
    const filler = ' Vijay can only watch.';
    let line = 'FOUR! Malhotra drives through the covers.';
    while ((line + filler).length <= MAX_LINE_CHARS) line += filler;
    expect(line.length).toBeLessThanOrEqual(MAX_LINE_CHARS);
    expect(line.length).toBeGreaterThan(MAX_LINE_CHARS - filler.length);
    expect(validateCommentaryLine(four(), CTX, line)).toEqual({ ok: true });
    expect(validateCommentaryLine(four(), CTX, line + filler)).toEqual({ ok: false, reason: 'too_long' });
  });

  it('trims surrounding whitespace before checking', () => {
    expect(validateCommentaryLine(four(), CTX, '  FOUR! Malhotra drives through the covers.\n').ok).toBe(true);
  });

  it('rejects non-string input without throwing', () => {
    expect(validateCommentaryLine(four(), CTX, undefined as unknown as string)).toEqual({ ok: false, reason: 'empty' });
  });
});

describe('validateCommentaryLine: invented numbers', () => {
  const cases: Array<[string, Case, string, string?]> = [
    ['a tally that is not in the facts', ['', four(), CTX, 'FOUR! Malhotra moves on to 57 with a drive through the covers.'], 'number_not_in_facts', '57'],
    ['a made-up balls faced', ['', four(), CTX, 'FOUR! Malhotra drives through the covers, 41 balls faced.'], 'number_not_in_facts', '41'],
    ['an invented partnership', ['', four(), CTX, 'Malhotra drives through the covers to extend the stand to 45.'], 'number_not_in_facts', '45'],
    ['an ordinal count of boundaries', ['', four(), CTX, "That's his 57th boundary, Malhotra drives through the covers."], 'number_not_in_facts', '57th'],
    ['a word number that is not a fact', ['', four(), CTX, 'Malhotra drives through the covers for seven runs.'], 'number_not_in_facts', 'seven'],
    ['a compound word number', ['', four(), CTX, 'Malhotra drives through the covers and is on thirty-one now.'], 'number_not_in_facts', 'thirty-one'],
    ['a small number word that only matches an unrelated fact', ['', ball(), CTX, 'Malhotra defends, and that is three.'], 'number_not_in_facts', 'three'],
    ['an event count', ['', four(), CTX, 'Malhotra drives through the covers, his second four of the over.'], 'number_not_in_facts', 'second'],
    ['wickets that do not match', ['', ball(), CTX, 'Dot ball, with MUM three wickets down.'], 'number_unit_mismatch', 'wickets'],
    ['runs that do not match', ['', single(), CTX, 'Malhotra pushes to mid-off for 3 runs.'], 'number_unit_mismatch', 'runs'],
    ['an over number that does not match', ['', ball(), CTX, 'In the 9th over, Malhotra defends back to the bowler.'], 'number_unit_mismatch', 'overs'],
    ['a ball number that does not match', ['', ball(), CTX, 'The first ball of the over, Malhotra defends back to the bowler.'], 'number_unit_mismatch', 'balls'],
    ['an invented required rate', ['', ball(), CTX, 'The required rate is 9.5, Malhotra defends back to the bowler.'], 'unsupported_claim', 'required rate'],
    ['decimals that are not the overs', ['', ball(), CTX, 'After 5.2 overs, Malhotra defends back to the bowler.'], 'number_not_in_facts', '5.2'],
    ['a score that is not the score', ['', ball(), CTX, 'MUM are 45/1, Malhotra defends back to the bowler.'], 'number_not_in_facts', '45'],
    ['target maths in the first innings', ['', ball(), CTX, 'MUM need 120 to win, Malhotra defends back to the bowler.'], 'number_not_in_facts', '120'],
    ['a percentage', ['', ball(), CTX, 'A 100% dot ball by Vijay.'], 'unsupported_claim'],
  ];
  it.each(cases)('rejects %s', (_name, c, code, detail) => expectRejected(c, code, detail));

  it('does not mistake "a slower one" or "four" in a boundary for a count', () => {
    expectOk(['', ball({ shot: 'swings and misses', direction: 'at a slower one' }), CTX, 'Malhotra swings and misses at a slower one.']);
    expectOk(['', four(), CTX, 'FOUR! Malhotra through the covers.']);
  });

  it('accepts digits and words only when they are facts of this delivery', () => {
    const w = wicket('bowled');
    expectOk(['', w, WICKET_CTX, 'Malhotra is bowled for 23 off 17 balls and MUM are 38/2.']);
    expectRejected(['', w, WICKET_CTX, 'Malhotra is bowled for 24 off 17 balls.'], 'number_not_in_facts', '24');
    expectOk(['', w, WICKET_CTX, 'Malhotra is bowled for twenty-three.']);
  });

  it('keeps number words and digits consistent with the chase facts', () => {
    const chase = ball({ innings: 2, target: 165 });
    expectOk(['', chase, CTX, 'MUM need 127 from 93 balls.']);
    expectRejected(['', chase, CTX, 'MUM need 128 from 93 balls.'], 'number_not_in_facts', '128');
    expectRejected(['', chase, CTX, 'MUM need 127 from 94 balls.'], 'number_not_in_facts', '94');
    expectRejected(['', chase, CTX, 'MUM need 127 from 38 balls.'], 'number_unit_mismatch', 'balls');
  });
});

describe('validateCommentaryLine: unsupported claims', () => {
  const claims: Array<[string, string]> = [
    ['century', 'Malhotra drives through the covers, heading for a century.'],
    ['hundred', 'Malhotra drives through the covers, a hundred is in sight.'],
    ['a ton', 'Malhotra drives through the covers and has a ton in his sights.'],
    ['fifty', 'Malhotra drives through the covers, fifty is not far away.'],
    ['half-century', 'Malhotra drives through the covers towards a half-century.'],
    ['hat-trick', 'Malhotra drives through the covers, avoiding the hat-trick ball.'],
    ['maiden', 'Malhotra drives through the covers, ruining the maiden.'],
    ['record', 'Malhotra drives through the covers and it is a record.'],
    ['career', 'A career-best stroke, Malhotra drives through the covers.'],
    ['debut', 'On debut, Malhotra drives through the covers.'],
    ['milestone', 'Malhotra drives through the covers, another milestone.'],
    ['streak', 'Malhotra drives through the covers, extending the streak.'],
    ['first time', 'For the first time today, Malhotra drives through the covers.'],
    ['best', 'The best shot of the day, Malhotra drives through the covers.'],
    ['worst', 'Vijay bowls his worst ball, Malhotra drives through the covers.'],
    ['highest', 'Malhotra drives through the covers for the highest score yet.'],
    ['lowest', 'Malhotra drives through the covers against the lowest total.'],
    ['crowd', 'The crowd loves it as Malhotra drives through the covers.'],
    ['fans', 'The fans are on their feet, Malhotra drives through the covers.'],
    ['weather', 'In the gloomy weather Malhotra drives through the covers.'],
    ['rain', 'Rain threatens but Malhotra drives through the covers.'],
    ['sun', 'In the bright sun, Malhotra drives through the covers.'],
    ['humid', 'In the humid heat Malhotra drives through the covers.'],
    ['pitch report', 'As the pitch report said, Malhotra drives through the covers.'],
    ['third umpire', 'The third umpire checks, Malhotra drives through the covers.'],
    ['DRS', 'No need for DRS as Malhotra drives through the covers.'],
    ['review', 'Vijay takes a review after Malhotra drives through the covers.'],
    ['replay', 'The replay shows Malhotra driving through the covers.'],
    ['again', 'Malhotra drives through the covers again.'],
    ['previous ball', 'After the previous ball, Malhotra drives through the covers.'],
    ['strike rate', 'Malhotra drives through the covers, lifting his strike rate.'],
    ['a dropped catch', 'Malhotra drives through the covers and the fielder dropped it.'],
    ['captain', 'The captain Malhotra drives through the covers.'],
    ['a spinner', 'Malhotra drives the spinner Vijay through the covers.'],
    ['a pace bowler', 'Malhotra drives the pace bowler Vijay through the covers.'],
    ['the last ball', 'Malhotra drives through the covers off the last ball.'],
    ['tournament context', 'Malhotra drives through the covers in this tournament.'],
  ];
  it.each(claims)('rejects %s', (_name, text) => {
    const v = validateCommentaryLine(four(), CTX, text);
    expect(v.ok, text).toBe(false);
    if (!v.ok) expect(reasonCode(v.reason), `${text} -> ${v.reason}`).toBe('unsupported_claim');
  });

  it('allows fifty and a century only on the delivery that has the milestone', () => {
    const b = single();
    const ctx50: CommentaryContext = { batterRuns: 50, batterBalls: 31, milestone: 50 };
    expectOk(['', b, ctx50, 'Fifty up for Malhotra with a single!']);
    expectRejected(['', b, ctx50, 'A century for Malhotra with a single!'], 'unsupported_claim', 'century');
    expectRejected(['', b, { batterRuns: 52, batterBalls: 33, milestone: null }, 'Fifty up for Malhotra with a single!'], 'unsupported_claim', 'fifty');
    expectOk(['', b, { batterRuns: 52, batterBalls: 33, milestone: null }, 'Malhotra moves to 52 off 33 balls with a single.']);
    expectOk(['', b, { batterRuns: 55, batterBalls: 33, milestone: null }, 'Malhotra moves to fifty-five with a single.']);
  });

  it('allows a duck only for a dismissed batter on nought', () => {
    const w = wicket('bowled');
    expectOk(['', w, { batterRuns: 0, batterBalls: 2, outRuns: 0, outBalls: 2 }, 'Malhotra is bowled for a duck!']);
    expectRejected(['', w, WICKET_CTX, 'Malhotra is bowled for a duck!'], 'unsupported_claim', 'duck');
    expectRejected(['', w, { batterRuns: 0, batterBalls: 2, outRuns: 0, outBalls: 2 }, 'Malhotra is bowled for a golden duck!'], 'unsupported_claim', 'golden duck');
  });

  it('allows an appeal when there is a wicket', () => {
    expectOk(['', wicket('lbw'), WICKET_CTX, 'A big appeal and Malhotra is out lbw to Vijay.']);
    expectRejected(['', ball(), CTX, 'A big appeal from Vijay but Malhotra defends.'], 'unsupported_claim', 'appeal');
  });

  it('allows "the last ball" only on the delivery that ends the innings', () => {
    const final = ball({ inningsEnd: true, over: 19, ball: 6, score: { runs: 164, wickets: 6, legalBalls: 120, overs: '20.0', runRate: 8.2 } });
    expectOk(['', final, CTX, 'Off the last ball of the innings, Malhotra defends and MUM finish on 164/6.']);
    expectRejected(['', ball(), CTX, 'Off the last ball of the over, Malhotra defends.'], 'unsupported_claim', 'last ball');
  });
});

describe('validateCommentaryLine: names and teams', () => {
  const NOT_IN_FACTS = 'Yash Kulkarni';
  const cases: Array<[string, Case, string, string?]> = [
    ['a full name from the same team', ['', four(), CTX, `FOUR! ${NOT_IN_FACTS} drives through the covers.`], 'name_not_in_facts', 'Yash'],
    ['a surname from the same team', ['', four(), CTX, 'FOUR! Malhotra drives through the covers, as Kulkarni watches.'], 'name_not_in_facts', 'Kulkarni'],
    ['a possessive surname', ['', four(), CTX, "FOUR! Malhotra drives through the covers, Kulkarni's partner."], 'name_not_in_facts', "Kulkarni's"],
    ['a bowler from the other team who is not bowling', ['', four(), CTX, 'FOUR! Malhotra drives through the covers off Chandran.'], 'name_not_in_facts', 'Chandran'],
    ['a first name of an uninvolved player', ['', four(), CTX, 'FOUR! Pranav would be disappointed, Malhotra drives through the covers.'], 'name_not_in_facts', 'Pranav'],
    ['a player from a team that is not playing', ['', four(), CTX, 'FOUR! Malhotra drives through the covers past Chauhan.'], 'name_not_in_facts', 'Chauhan'],
    ['a real-world name', ['', four(), CTX, 'FOUR! Malhotra drives through the covers like Kohli.'], 'unknown_proper_noun', 'Kohli'],
    ['a real-world team', ['', four(), CTX, 'FOUR! Malhotra drives through the covers, India would approve.'], 'unknown_proper_noun', 'India'],
    ['a team that is not playing', ['', four(), CTX, 'FOUR! Malhotra drives through the covers, Delhi will worry.'], 'team_not_in_facts', 'Delhi'],
    ['a team code that is not playing', ['', four(), CTX, 'FOUR! Malhotra drives through the covers and DEL will worry.'], 'team_not_in_facts', 'DEL'],
  ];
  it.each(cases)('rejects %s', (_name, c, code, detail) => expectRejected(c, code, detail));

  it('accepts the batter, non-striker, bowler, fielder, dismissed batter and both team names', () => {
    expectOk(['', wicket('caught'), WICKET_CTX, 'Caught! Murali takes it off Vijay and Malhotra goes, with Deshmukh at the other end.']);
    expectOk(['', four(), CTX, 'FOUR! Malhotra drives through the covers as the Chennai Chargers look on.']);
    expectOk(['', four(), CTX, 'FOUR! Mumbai Monsoons get a boundary as Malhotra drives through the covers.']);
  });

  it('does not treat ordinary words that are also first names as players', () => {
    expectOk(['', four(), CTX, 'FOUR! A harsh punishment as Malhotra drives through the covers.']);
    expectOk(['', ball({ shot: 'leaves', direction: 'outside off' }), CTX, 'The ball does not veer, Malhotra leaves it outside off.']);
  });

  it('knows the shared first name and surname Venkat', () => {
    const b = ball({ batter: 'Gautham Venkat', nonStriker: 'Arun Balaji', battingTeam: 'CHE', bowlingTeam: 'MUM', bowler: 'Rajat Pawar' });
    expectOk(['', b, CTX, 'Venkat defends back to the bowler, Pawar keeps it tight.']);
    expectRejected(['', ball(), CTX, 'Venkat defends back to the bowler.'], 'name_not_in_facts', 'Venkat');
  });

  it('knows every roster name: using any of them when it is not in the facts is rejected', () => {
    const involved = new Set([BATTER, NON_STRIKER, BOWLER]);
    for (const name of allPlayerNames().filter((n) => !involved.has(n))) {
      const surname = name.split(' ').pop()!;
      const v = validateCommentaryLine(ball(), CTX, `Dot ball, ${surname} watches Malhotra defend.`);
      expect(v.ok, `${surname}`).toBe(false);
    }
  });
});

describe('validateCommentaryLine: events', () => {
  const cases: Array<[string, Case, string, string?]> = [
    ['a wicket without any dismissal wording', ['', wicket('bowled'), WICKET_CTX, 'Vijay strikes with a lovely delivery to Malhotra.'], 'event_mismatch', 'wicket_not_mentioned'],
    ['a wicket described as a quiet ball', ['', wicket('bowled'), WICKET_CTX, 'Vijay to Malhotra, a quiet ball with nothing special.'], 'event_mismatch', 'wicket_not_mentioned'],
    ['caught on a ball that was not a wicket', ['', ball(), CTX, 'Caught! Malhotra holes out to Vijay.'], 'event_mismatch', 'caught'],
    ['lbw on a ball that was not a wicket', ['', ball(), CTX, 'Malhotra is hit on the pad but it is not lbw, he defends.'], 'event_mismatch', 'lbw'],
    ['stumped on a ball that was not a wicket', ['', ball(), CTX, 'Murali whips the bails off, stumped Malhotra.'], 'event_mismatch', 'stumped'],
    ['run out on a ball that was not a wicket', ['', ball(), CTX, 'Malhotra defends and there is a run out chance.'], 'event_mismatch', 'run out'],
    ['dismissed on a ball that was not a wicket', ['', ball(), CTX, 'Malhotra defends, dismissed? No.'], 'event_mismatch', 'dismissed'],
    ['wicket wording on a ball that was not a wicket', ['', ball(), CTX, 'Malhotra defends and Vijay finds a wicket.'], 'event_mismatch', 'wicket'],
    ['timber on a ball that was not a wicket', ['', ball(), CTX, 'Timber! Malhotra defends.'], 'event_mismatch', 'timber'],
    ['"bowled!" as a dismissal on a ball that was not a wicket', ['', ball(), CTX, 'Malhotra defends, bowled!'], 'event_mismatch', 'bowled'],
    ['"is bowled" on a ball that was not a wicket', ['', ball(), CTX, 'Malhotra is bowled by Vijay.'], 'event_mismatch', 'bowled'],
    ['"is gone" on a ball that was not a wicket', ['', ball(), CTX, 'Malhotra is gone.'], 'event_mismatch', 'gone'],
    ['"OUT!" on a ball that was not a wicket', ['', ball(), CTX, 'OUT! Malhotra defends back.'], 'event_mismatch', 'out'],
    ['a six word on a four', ['', four(), CTX, 'SIX! Malhotra drives through the covers.'], 'event_mismatch', 'six'],
    ['maximum on a four', ['', four(), CTX, 'Maximum! Malhotra drives through the covers.'], 'event_mismatch', 'maximum'],
    ['over the rope on a four', ['', four(), CTX, 'Malhotra drives through the covers, over the rope.'], 'event_mismatch', 'over the rope'],
    ['a four word on a six', ['', six(), CTX, 'FOUR! Malhotra pulls over deep square leg.'], 'event_mismatch', 'four'],
    ['a boundary along the ground on a six', ['', six(), CTX, 'Malhotra pulls over deep square leg, along the ground to the fence.'], 'event_mismatch', 'along the ground'],
    ['a boundary on a dot ball', ['', ball(), CTX, 'Malhotra defends, no boundary this time.'], 'event_mismatch', 'boundary'],
    ['a four on a dot ball', ['', ball(), CTX, 'Malhotra defends back to the bowler, four is on its way.'], 'event_mismatch'],
    ['a boundary on a single', ['', single(), CTX, 'Malhotra pushes to mid-off for a boundary.'], 'event_mismatch', 'boundary'],
    ['dot ball on a scoring delivery', ['', single(), CTX, 'Dot ball, Malhotra pushes to mid-off.'], 'event_mismatch', 'dot'],
    ['no run on a scoring delivery', ['', single(), CTX, 'No run, Malhotra pushes to mid-off.'], 'event_mismatch'],
    ['a single on a dot ball', ['', ball(), CTX, 'Malhotra defends and takes a single.'], 'event_mismatch', 'single'],
    ['a single on a four', ['', four(), CTX, 'Malhotra drives through the covers for a single.'], 'event_mismatch', 'single'],
    ['a wide that is not mentioned', ['', wide(), CTX, 'Vijay strays down the leg side, one run to the total.'], 'event_mismatch', 'wide_not_mentioned'],
    ['a no-ball that is not mentioned', ['', noBall(), CTX, 'Vijay oversteps and sends down a full toss.'], 'event_mismatch', 'no_ball_not_mentioned'],
    ['a wide that never happened', ['', ball(), CTX, 'Vijay bowls a wide, Malhotra leaves it.'], 'event_mismatch', 'wide'],
    ['a no-ball that never happened', ['', ball(), CTX, 'Vijay oversteps for a no-ball.'], 'event_mismatch', 'no_ball'],
    ['a leg bye on a bye', ['', ball({ extraType: 'bye', extras: 1, total: 1, shot: null, direction: null }), CTX, 'One leg bye as the ball hits the pad.'], 'event_mismatch', 'leg_bye'],
    ['a bye on a bat shot', ['', single(), CTX, 'Malhotra pushes to mid-off for a bye.'], 'event_mismatch', 'bye'],
    ['a free hit that is not a free hit', ['', ball(), CTX, 'Free hit! Malhotra defends.'], 'event_mismatch', 'free_hit'],
    ['the end of the over at ball three', ['', ball(), CTX, 'That is the end of the over.'], 'event_mismatch', 'over_not_over'],
    ['the end of the innings mid-innings', ['', ball(), CTX, 'And that is the end of the innings.'], 'event_mismatch', 'innings_not_over'],
    ['a result before the match ends', ['', ball(), CTX, 'MUM have won it, victory is theirs.'], 'event_mismatch', 'result_not_final'],
    ['chasing in the first innings', ['', ball(), CTX, 'MUM are chasing hard, Malhotra defends.'], 'event_mismatch', 'chase'],
    ['the powerplay in the 8th over', ['', ball({ over: 7, ball: 3, score: { runs: 60, wickets: 1, legalBalls: 45, overs: '7.3', runRate: 8 } }), CTX, 'Powerplay is over, Malhotra defends back to the bowler.'], 'event_mismatch', 'powerplay'],
    ['death overs in the 5th over', ['', ball(), CTX, 'We are in the death overs, Malhotra defends.'], 'event_mismatch', 'death'],
  ];
  it.each(cases)('rejects %s', (_name, c, code, detail) => expectRejected(c, code, detail));

  it('wicket kind must agree with the line', () => {
    expectRejected(['', wicket('caught'), WICKET_CTX, 'LBW! Malhotra is trapped in front.'], 'event_mismatch', 'dismissal_kind');
    expectRejected(['', wicket('bowled'), WICKET_CTX, 'Malhotra is caught by Murali off Vijay.'], 'event_mismatch', 'dismissal_kind');
    expectRejected(['', wicket('lbw'), WICKET_CTX, 'Timber! Malhotra is out.'], 'event_mismatch', 'dismissal_kind');
    expectRejected(['', wicket('stumped'), WICKET_CTX, 'Malhotra is caught behind by Murali.'], 'event_mismatch', 'dismissal_kind');
    expectRejected(['', wicket('runout'), WICKET_CTX, 'Malhotra is stumped by Murali.'], 'event_mismatch', 'dismissal_kind');
    expectRejected(['', wicket('caught'), WICKET_CTX, 'Caught and bowled by Vijay, Malhotra is out.'], 'event_mismatch', 'dismissal_kind');
  });

  it('gone for six and bowled a yorker are fine, gone and bowled alone are not a wicket', () => {
    expectOk(['', six(), CTX, 'Gone for six! Malhotra pulls over deep square leg.']);
    expectOk(['', ball({ delivery: 'yorker' }), CTX, 'Vijay bowled a yorker and Malhotra digs it out.']);
  });

  it('names the wrong winner', () => {
    const end = ball({
      innings: 2,
      inningsEnd: true,
      matchEnd: true,
      target: 165,
      result: 'Mumbai Monsoons won by 6 wickets (24 balls left)',
      score: { runs: 165, wickets: 4, legalBalls: 96, overs: '16.0', runRate: 10.31 },
    });
    expectOk(['', end, CTX, 'Mumbai Monsoons won by 6 wickets, Chennai Chargers beaten.']);
    expectRejected(['', end, CTX, 'Chennai Chargers won by 6 wickets.'], 'event_mismatch', 'wrong_winner');
    expectRejected(['', end, CTX, 'CHE clinch victory.'], 'event_mismatch', 'wrong_winner');
    const tie = { ...end, result: 'Match tied' };
    expectRejected(['', tie, CTX, 'Mumbai Monsoons won it.'], 'event_mismatch', 'result_is_a_tie');
  });
});

describe('validateCommentaryLine: shots, directions and deliveries must come from the facts', () => {
  const cases: Array<[string, Case, string, string?]> = [
    ['a shot that was not played', ['', ball(), CTX, 'Malhotra sweeps it back to the bowler.'], 'shot_not_in_facts', 'sweep'],
    ['a pull when the shot was a cover drive', ['', four(), CTX, 'FOUR! Malhotra pulls it through the covers.'], 'shot_not_in_facts', 'pull'],
    ['a reverse sweep', ['', four(), CTX, 'FOUR! A reverse sweep from Malhotra.'], 'shot_not_in_facts', 'exotic'],
    ['an edge when the facts say a drive', ['', four(), CTX, 'FOUR! Malhotra edges it through the covers.'], 'shot_not_in_facts', 'edge'],
    ['a fielding position that was not given', ['', four(), CTX, 'FOUR! Malhotra drives past mid-on.'], 'direction_not_in_facts', 'mid on'],
    ['third man when the ball went through the covers', ['', four(), CTX, 'FOUR! Malhotra drives past third man.'], 'direction_not_in_facts', 'third man'],
    ['long-on when the facts name deep square leg', ['', six(), CTX, 'SIX! Malhotra pulls it over long-on.'], 'direction_not_in_facts', 'long on'],
    ['a position on a caught dismissal', ['', wicket('caught'), WICKET_CTX, 'Malhotra is caught at long-on by Murali.'], 'direction_not_in_facts', 'long on'],
    ['the off side when the ball went to square leg', ['', ball({ runs: 1, total: 1, shot: 'flicks', direction: 'to square leg' }), CTX, 'Malhotra flicks it into the off side for one.'], 'direction_not_in_facts', 'off side'],
    ['a yorker when the delivery was good length', ['', ball(), CTX, 'Vijay bowls a yorker and Malhotra defends.'], 'delivery_not_in_facts', 'yorker'],
    ['a bouncer when nothing was said about it', ['', ball({ delivery: null }), CTX, 'A bouncer from Vijay, Malhotra defends.'], 'delivery_not_in_facts', 'bouncer'],
    ['swing when the facts do not say it', ['', ball(), CTX, 'Vijay gets some swing, Malhotra defends.'], 'delivery_not_in_facts', 'swing'],
    ['a googly from a pace bowler', ['', ball(), CTX, 'A googly from Vijay and Malhotra defends.'], 'delivery_not_in_facts', 'googly'],
  ];
  it.each(cases)('rejects %s', (_name, c, code, detail) => expectRejected(c, code, detail));

  it('accepts shots, directions and deliveries that are in the facts', () => {
    expectOk(['', four(), CTX, 'FOUR! A cover drive from Malhotra, through the covers.']);
    expectOk(['', six(), CTX, 'SIX! Malhotra pulls over deep square leg.']);
    expectOk(['', ball({ delivery: 'yorker' }), CTX, 'Vijay bowls a yorker and Malhotra defends back to the bowler.']);
    expectOk(['', ball({ delivery: 'good length' }), CTX, 'A good-length ball from Vijay, Malhotra defends back to the bowler.']);
    expectOk(['', wide(), CTX, 'Wide down the leg side, one run to the total.']);
  });
});

describe('validateCommentaryLine: robustness', () => {
  it('never throws and answers quickly for arbitrary token soup', () => {
    const rng = new Rng(42);
    const parts = ['FOUR', 'six', 'Malhotra', 'Vijay', '12', '4.3', '!', '?', '-', "'", '\u2019', 'caught', 'wide', 'no-ball', '\n', '*', '#', '\u{1F3CF}', 'x', '(', ')', ',', '.', 'the', 'ball', 'over', 'runs', 'wickets', 'twenty', 'one', '4th', 'T20', 'Kohli', 'MUM'];
    let answered = 0;
    const t0 = performance.now();
    for (let i = 0; i < 3000; i++) {
      let text = '';
      for (let k = 1 + rng.int(40); k > 0; k--) text += parts[rng.int(parts.length)] + (rng.chance(0.7) ? ' ' : '');
      const v = validateCommentaryLine(rng.chance(0.5) ? four() : wicket('caught'), WICKET_CTX, text);
      if (typeof v.ok === 'boolean' && (v.ok || v.reason.length > 0)) answered++;
    }
    expect(answered).toBe(3000);
    expect(performance.now() - t0).toBeLessThan(3000);
  });

  it('rejects huge inputs without scanning them with the heavy rules', () => {
    for (const text of ['a'.repeat(1_000_000), '4.'.repeat(500_000), `${'(word) '.repeat(100_000)}`]) {
      const t0 = performance.now();
      expect(validateCommentaryLine(four(), CTX, text)).toEqual({ ok: false, reason: 'too_long' });
      expect(performance.now() - t0).toBeLessThan(200);
    }
  });
});

describe('every deterministic template line is itself a valid line', () => {
  it('passes the validator for 60 complete simulated games', () => {
    let checked = 0;
    const failures: string[] = [];
    for (let g = 1; g <= 60; g++) {
      for (const d of playDelivered('valid', g)) {
        const ctx = { ...d.meta, oversPerInnings: d.before.oversPerInnings };
        const text = templateCommentary(d.ball, d.meta);
        const v = validateCommentaryLine(d.ball, ctx, text);
        checked++;
        if (!v.ok && failures.length < 5) failures.push(`${v.reason} :: ${text}`);
      }
    }
    expect(failures).toEqual([]);
    expect(checked).toBeGreaterThan(10_000);
  });
});

describe('adversarial mutations of real deliveries are always caught', () => {
  const mutations: Array<[string, string, (b: BallLike) => boolean, string]> = [
    ['an invented milestone', ' That is a record-breaking century.', () => true, 'unsupported_claim'],
    ['crowd noise', ' The crowd goes wild.', () => true, 'unsupported_claim'],
    ['a made-up tally', ' He has 977 off 413 balls.', () => true, 'number_not_in_facts'],
    ['a real-world name', ' Even Kohli would be proud.', () => true, 'unknown_proper_noun'],
    ['a dismissal on a ball without a wicket', ' He is caught at the end.', (b) => !b.wicket, 'event_mismatch'],
  ];
  it.each(mutations)('%s', (_name, suffix, applies, code) => {
    let seen = 0;
    for (let g = 1; g <= 6; g++) {
      for (const d of playDelivered('mut', g)) {
        if (!applies(d.ball)) continue;
        const ctx = { ...d.meta, oversPerInnings: d.before.oversPerInnings };
        const text = `${templateCommentary(d.ball, d.meta)}${suffix}`;
        const v = validateCommentaryLine(d.ball, ctx, text);
        seen++;
        expect(v.ok, text).toBe(false);
        // The longest template lines (wickets at the end of an innings) are already near the length limit.
        if (!v.ok) expect([code, 'too_long'], `${text} -> ${v.reason}`).toContain(reasonCode(v.reason));
      }
    }
    expect(seen).toBeGreaterThan(1000);
  });

  it('swapping in a roster name that is not part of the delivery is always rejected', () => {
    const everyone = allPlayerNames();
    for (const d of playDelivered('swap', 3).slice(0, 120)) {
      const b = d.ball;
      const involved = new Set([b.batter, b.nonStriker, b.bowler, b.dismissal?.playerOut, b.dismissal?.fielder]);
      const stranger = everyone.find((n) => !involved.has(n) && !n.split(' ').some((p) => [...involved].some((i) => i?.split(' ').includes(p))))!;
      const ctx = { ...d.meta, oversPerInnings: d.before.oversPerInnings };
      const v = validateCommentaryLine(b, ctx, `${templateCommentary(b, d.meta)} ${stranger.split(' ')[1]} was watching.`);
      expect(v.ok).toBe(false);
    }
  });
});

describe('validateSummary', () => {
  const facts: SummaryFacts = {
    numbers: new Set(['164', '6', '20', '56', '38', '5', '3', '3.4', '24', '4', '18', '19']),
    names: ['Aarav Malhotra', 'Bharath Vijay'],
    teams: ['MUM', 'CHE'],
    allowClaims: ['fifty'],
    anchors: ['56', '164', '38', '5', '3', '24', '18', '19', '6', '20', 'aarav', 'malhotra', 'bharath', 'vijay', 'mum', 'che', 'mumbai', 'chennai'],
  };
  const good = {
    headline: 'MUM post 164/6 in 20 overs',
    highlights: [
      'Aarav Malhotra top-scored with 56 off 38 balls, five fours and three sixes included.',
      'Bharath Vijay was the pick of the CHE bowlers with 3/24.',
      'The 18th over produced 19 runs.',
    ],
  };

  it('accepts a grounded rewrite with exactly three highlights', () => {
    expect(validateSummary(facts, good)).toEqual({ ok: true });
  });

  it('allows a half-century only when the facts say a batter reached fifty', () => {
    const withFifty = { ...good, highlights: ['Aarav Malhotra made a fine half-century, 56 off 38 balls.', good.highlights[1]!, good.highlights[2]!] };
    expect(validateSummary(facts, withFifty).ok).toBe(true);
    expect(validateSummary({ ...facts, allowClaims: [] }, withFifty).ok).toBe(false);
  });

  const rejected: Array<[string, { headline: unknown; highlights: unknown }, string]> = [
    ['two highlights', { ...good, highlights: good.highlights.slice(0, 2) }, 'highlight_count'],
    ['four highlights', { ...good, highlights: [...good.highlights, 'Another highlight about MUM.'] }, 'highlight_count'],
    ['highlights that are not strings', { ...good, highlights: [1, 2, 3] }, 'highlight_count'],
    ['no headline', { ...good, headline: undefined }, 'headline_invalid'],
    ['a highlight over 200 characters', { ...good, highlights: [`Aarav Malhotra ${'scored a lot of runs for MUM '.repeat(8)}`, good.highlights[1]!, good.highlights[2]!] }, 'highlight_0_too_long'],
    ['an empty highlight', { ...good, highlights: [good.highlights[0]!, '  ', good.highlights[2]!] }, 'highlight_1_empty'],
    ['an invented number', { ...good, highlights: [good.highlights[0]!, 'Bharath Vijay took 5/12 in his spell.', good.highlights[2]!] }, 'highlight_1_number_not_in_facts'],
    ['an invented number in the headline', { ...good, headline: 'MUM post a massive 245/6' }, 'headline_number_not_in_facts'],
    ['an invented name', { ...good, highlights: [good.highlights[0]!, 'Pranav Chandran was the pick of the bowlers.', good.highlights[2]!] }, 'highlight_1_name_not_in_facts'],
    ['a real-world name', { ...good, highlights: [good.highlights[0]!, good.highlights[1]!, 'The innings was worthy of Kohli.'] }, 'highlight_2_unknown_proper_noun'],
    ['a team that did not play', { ...good, highlights: [good.highlights[0]!, good.highlights[1]!, 'Delhi would have struggled with that.'] }, 'highlight_2_team_not_in_facts'],
    ['a record claim', { ...good, headline: 'MUM set a record 164/6' }, 'headline_unsupported_claim'],
    ['a crowd claim', { ...good, highlights: [good.highlights[0]!, good.highlights[1]!, 'The crowd loved the 18th over.'] }, 'highlight_2_unsupported_claim'],
    ['a century when only fifty is supported', { ...good, highlights: ['Aarav Malhotra smashed a century, 56 off 38.', good.highlights[1]!, good.highlights[2]!] }, 'highlight_0_unsupported_claim'],
    ['an emoji', { ...good, highlights: [good.highlights[0]!, good.highlights[1]!, 'The 18th over produced 19 runs \u{1F525}'] }, 'highlight_2_emoji'],
    ['markdown', { ...good, highlights: ['**Aarav Malhotra** top-scored with 56.', good.highlights[1]!, good.highlights[2]!] }, 'highlight_0_markdown'],
    ['a line break', { ...good, highlights: ['Aarav Malhotra\ntop-scored with 56.', good.highlights[1]!, good.highlights[2]!] }, 'highlight_0_multiline'],
    ['repeated highlights', { ...good, highlights: [good.highlights[0]!, good.highlights[0]!, good.highlights[2]!] }, 'duplicate_highlight'],
    ['a highlight that says nothing about the facts', { ...good, highlights: [good.highlights[0]!, good.highlights[1]!, 'What a fantastic evening of cricket.'] }, 'highlight_ungrounded:2'],
  ];
  it.each(rejected)('rejects %s', (_name, out, reason) => {
    const v = validateSummary(facts, out);
    expect(v.ok).toBe(false);
    if (!v.ok) expect(v.reason).toContain(reason);
  });
});
