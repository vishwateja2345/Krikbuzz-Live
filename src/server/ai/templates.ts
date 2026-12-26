import type { Ball } from '../../shared/types';
import { surname } from '../../shared/cricket';
import { fnv1a } from '../sim/rng';

export type BallLike = Omit<Ball, 'type' | 'matchId' | 'ts' | 'commentary' | 'commentarySource'>;

export interface CommentaryContext {
  /** Striker's tally after this ball. */
  batterRuns: number;
  batterBalls: number;
  /** Tally of the dismissed batter (when the delivery is a wicket). */
  outRuns?: number;
  outBalls?: number;
  /** Set when the striker crossed 50 or 100 on this delivery. */
  milestone?: 50 | 100 | null;
  /** Lets the LLM path state balls left in a chase. The instant template does not need it. */
  oversPerInnings?: number;
}

const pick = <T>(items: readonly T[], seq: number, salt = 0): T => items[fnv1a(`${seq}:${salt}`) % items.length]!;
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;
const withArticle = (phrase: string) => `${/^[aeiou]/i.test(phrase) ? 'an' : 'a'} ${phrase}`;

const LENGTH_NOUN: Record<string, string> = {
  'full length': 'a full-length ball',
  'good length': 'a good-length ball',
  'good length ball': 'a good-length ball',
  'short of a length': 'a short-of-a-length ball',
  'back of a length': 'a back-of-a-length ball',
};

/** "a yorker", "a good-length ball": the delivery as a noun phrase. */
function deliveryNoun(delivery: string | null): string {
  if (!delivery) return 'a delivery';
  return LENGTH_NOUN[delivery] ?? withArticle(delivery);
}

/**
 * Deterministic, instant commentary built only from the ball's own fields. It is what every fan sees
 * immediately; the LLM later upgrades it (see ai/commentary.ts) but is held to exactly the same facts.
 */
export function templateCommentary(b: BallLike, ctx: CommentaryContext): string {
  const batter = surname(b.batter);
  const bowler = surname(b.bowler);
  const shot = b.shot ?? 'plays it';
  const dir = b.direction ? ` ${b.direction}` : '';
  const delivery = b.delivery ?? 'delivery';
  const shotNoun = withArticle(b.shot ?? 'shot');
  const s = b.seq;
  let line: string;

  if (b.wicket && b.dismissal) {
    const d = b.dismissal;
    const out = surname(d.playerOut);
    const fielder = d.fielder ? surname(d.fielder) : 'the fielder';
    const tally = `${ctx.outRuns ?? 0} (${ctx.outBalls ?? 0})`;
    const score = `${b.battingTeam} ${b.score.runs}/${b.score.wickets}.`;
    switch (d.kind) {
      case 'bowled':
        line = pick([
          `BOWLED! ${bowler} sends the stumps flying and ${out} is gone for ${tally}. ${score}`,
          `Timber! ${bowler} beats ${out} with ${deliveryNoun(b.delivery)} and hits the stumps. ${out} departs for ${tally}. ${score}`,
        ], s);
        break;
      case 'caught':
        line = pick([
          `OUT! ${out} ${shot}${dir} and ${fielder} takes the catch off ${bowler}. ${out} goes for ${tally}. ${score}`,
          `Caught! ${fielder} holds on, ${bowler} gets the breakthrough and ${out} has to walk for ${tally}. ${score}`,
        ], s);
        break;
      case 'caught_bowled':
        line = `Caught and bowled! ${bowler} snaffles a return catch and ${out} is out for ${tally}. ${score}`;
        break;
      case 'lbw':
        line = pick([
          `LBW! ${bowler} traps ${out} in front and the finger goes up. ${out} is out for ${tally}. ${score}`,
          `Plumb in front! ${out} is lbw to ${bowler} for ${tally}. ${score}`,
        ], s);
        break;
      case 'stumped':
        line = `STUMPED! ${out} is beaten by ${bowler} and ${fielder} whips off the bails. ${out} is out for ${tally}. ${score}`;
        break;
      case 'runout':
        line = `RUN OUT! ${fielder} breaks the stumps and ${out} is short of the crease, gone for ${tally}. ${score}`;
        break;
      case 'hitwicket':
        line = `Hit wicket! ${out} disturbs the stumps with the bat off ${bowler} and is out for ${tally}. ${score}`;
        break;
    }
  } else if (b.extraType === 'wide') {
    const extra = b.extras > 1 ? ` ${plural(b.extras, 'run')} added to the total.` : ' One run to the total.';
    line = pick([`Wide! ${bowler} strays ${b.delivery ?? 'off line'}.${extra}`, `${bowler} sprays it, called wide.${extra}`], s);
  } else if (b.extraType === 'noball') {
    const off = b.runs > 0 ? ` ${batter} adds ${plural(b.runs, 'run')} off the bat.` : '';
    line = `No-ball from ${bowler}!${off} Free hit coming up.`;
  } else if (b.extraType === 'bye') {
    line = `${plural(b.extras, 'bye')}: the ball beats ${batter} and the keeper.`;
  } else if (b.extraType === 'legbye') {
    line = `${plural(b.extras, 'leg bye')} off the pads.`;
  } else if (b.isSix) {
    line = pick([
      `SIX! ${batter} with ${shotNoun}${dir}, huge hit off ${bowler}.`,
      `Maximum! ${batter} with ${shotNoun}${dir} and it sails into the stands.`,
      `${batter} goes big with ${shotNoun}${dir}. SIX!`,
    ], s);
  } else if (b.isFour) {
    line = pick([
      `FOUR! ${batter} with ${shotNoun}${dir}.`,
      `${bowler} bowls ${deliveryNoun(b.delivery)} and ${batter} punishes it with ${shotNoun}${dir} for four.`,
      `Boundary! ${batter} with ${shotNoun}${dir}, no chance for the fielder.`,
    ], s);
  } else if (b.runs === 0) {
    line = pick([
      `${bowler} to ${batter}, ${delivery}. ${batter} ${shot}${dir}. No run.`,
      `Dot ball. ${batter} ${shot}${dir}.`,
      `${bowler} keeps it tight: ${delivery}, and ${batter} ${shot}${dir}.`,
    ], s);
  } else {
    line = pick([
      `${plural(b.runs, 'run')}: ${batter} ${shot}${dir}.`,
      `${batter} ${shot}${dir} for ${plural(b.runs, 'run')}.`,
    ], s);
  }

  if (b.wicket && b.extraType === 'wide') line = `Off a wide: ${line}`;
  if (b.wicket && b.extraType === 'noball') line = `Off a no-ball: ${line}`;
  if (b.freeHit && !b.wicket && b.legal) line = `Free hit! ${line}`;
  if (ctx.milestone === 50) line += ` ${batter} reaches fifty.`;
  if (ctx.milestone === 100) line += ` ${batter} reaches a hundred.`;
  if (b.matchEnd && b.result) {
    line += ` ${b.result}.`;
  } else if (b.inningsEnd) {
    line += ` End of the innings: ${b.battingTeam} finish on ${b.score.runs}/${b.score.wickets}.`;
  } else if (b.legal && b.ball === 6 && !b.wicket) {
    line += ` End of the over: ${b.battingTeam} ${b.score.runs}/${b.score.wickets}.`;
  }
  return line;
}

/** Every number a line about this ball may contain: what the LLM is shown plus trivial arithmetic on it. */
export function allowedNumbers(b: BallLike, ctx?: CommentaryContext): Set<string> {
  const n = new Set<string>();
  const add = (x: number | string | null | undefined) => {
    if (x === null || x === undefined || x === '') return;
    n.add(String(x));
  };
  add(b.runs);
  add(b.extras);
  add(b.total);
  if (b.extras > 1) add(b.extras - 1);
  add(b.over);
  add(b.over + 1);
  add(b.ball);
  add(`${b.over}.${b.ball}`);
  add(b.score.runs);
  add(b.score.wickets);
  add(b.score.overs);
  add(Math.floor(b.score.legalBalls / 6));
  add(10 - b.score.wickets);
  add(b.innings);
  if (b.target != null) {
    add(b.target);
    add(Math.max(b.target - b.score.runs, 0));
    if (ctx?.oversPerInnings) add(Math.max(ctx.oversPerInnings * 6 - b.score.legalBalls, 0));
  }
  if (b.inningsEnd && b.innings === 1) add(b.score.runs + 1);
  if (b.result) for (const m of b.result.match(/\d+/g) ?? []) add(m);
  if (ctx) {
    add(ctx.batterRuns);
    add(ctx.batterBalls);
    add(ctx.outRuns);
    add(ctx.outBalls);
    if (ctx.milestone) add(ctx.milestone);
  }
  return n;
}
