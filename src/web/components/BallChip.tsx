import { type Chip, type ChipKind } from '../../shared/cricket';
import { cx } from '../lib/cx';

const KIND_CLASS: Record<ChipKind, string> = {
  dot: 'chip--dot',
  run: 'chip--run',
  four: 'chip--four',
  six: 'chip--six',
  wicket: 'chip--wicket',
  wide: 'chip--wide',
  noball: 'chip--wide',
  bye: 'chip--wide',
};

/** Outcome of one delivery. The label is decorative; the sr-only text says what it means. */
export function BallChip({ chip, className }: { chip: Chip; className?: string }) {
  return (
    <span className={cx('chip', KIND_CLASS[chip.kind], className)} title={chip.title}>
      <span aria-hidden="true">{chip.label}</span>
      <span className="sr-only">{chip.title}</span>
    </span>
  );
}
