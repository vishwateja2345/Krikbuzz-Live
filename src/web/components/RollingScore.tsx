import { useState } from 'react';
import { cx } from '../lib/cx';
import '../styles/rolling.css';

/**
 * A score that rolls like a mechanical board: only characters that changed move.
 * The plain value is the only text in the DOM; the visible characters are drawn by CSS from data attributes.
 */
export function RollingScore({ value, className }: { value: string; className?: string }) {
  const [state, setState] = useState({ value, prev: value });
  if (state.value !== value) setState({ value, prev: state.value });
  const prev = state.value === value ? state.prev : state.value;
  const chars = Array.from(value);
  const old = Array.from(prev);
  const offset = old.length - chars.length;
  return (
    <span className={cx('rolling num', className)}>
      <span className="sr-only">{value}</span>
      {chars.map((c, i) => {
        // Aligned from the right so 99 -> 100 keeps the units column steady.
        const p = old[i + offset];
        const changed = prev !== value && p !== c;
        return (
          <span key={`${chars.length - i}:${c}:${changed ? (p ?? '') : ''}`} className={cx('rolling__ch', changed && 'rolling__ch--roll')} data-c={c} data-prev={changed ? (p ?? ' ') : undefined} aria-hidden="true" />
        );
      })}
    </span>
  );
}
