import type { Ball } from '../../shared/types';
import type { BatterLine, BowlerLine, FowLine, InningsCard, OverLine } from '../../shared/scoreboard';

/** The delivery after a no-ball is a free hit, and the free hit carries over if it is itself a wide or no-ball. */
export function nextIsFreeHit(last: Ball | undefined): boolean {
  if (!last || last.inningsEnd || last.matchEnd) return false;
  return last.extraType === 'noball' || (!last.legal && last.freeHit);
}

export function currentOver(card: InningsCard | null): OverLine | null {
  return card?.overLines[card.overLines.length - 1] ?? null;
}

export function findBatter(card: InningsCard, name: string | null): BatterLine | undefined {
  return name ? card.batters.find((b) => b.name === name) : undefined;
}

export function findBowler(card: InningsCard, name: string | null): BowlerLine | undefined {
  return name ? card.bowlers.find((b) => b.name === name) : undefined;
}

export function lastWicket(card: InningsCard): FowLine | undefined {
  return card.fow[card.fow.length - 1];
}
