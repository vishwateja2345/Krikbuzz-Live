import { useState } from 'react';
import type { OverLine } from '../../shared/scoreboard';
import { pluralize } from '../lib/format';

/** A single slider keeps a twenty-over innings to one keyboard stop. */
export function OverChart({ overs }: { overs: OverLine[] }) {
  const [pinned, pin] = useState<number | null>(null);
  const last = overs.length - 1;
  const index = pinned ?? last;
  const selected = overs[index];
  if (!selected) return null;
  const max = Math.max(12, ...overs.map(o => o.runs));
  const detail = `Over ${selected.over + 1} · ${pluralize(selected.runs, 'run')} · ${selected.wickets}w`;
  return (
    <figure className="over-chart">
      <figcaption>
        <strong>Runs per over</strong>
        <span className="num">{detail}</span>
      </figcaption>
      <div className="over-chart__track">
        {overs.map((o, i) => (
          <span key={o.over} aria-hidden="true" className="over-chart__column" data-current={i === index}>
            <span className="over-chart__bar" style={{ height: `${Math.max(4, o.runs / max * 80)}%` }}>
              {o.wickets > 0 && <b>{'•'.repeat(o.wickets)}</b>}
            </span>
            <small>{o.over + 1}</small>
          </span>
        ))}
        <input type="range" min={0} max={last} value={index}
          aria-label="Explore runs per over" disabled={last === 0}
          aria-valuetext={`Over ${selected.over + 1}, ${pluralize(selected.runs, 'run')}, ${pluralize(selected.wickets, 'wicket')}, ${selected.bowler}`}
          onChange={e => pin(+e.target.value === last ? null : +e.target.value)}
          onKeyDown={e => { if (e.key === 'Escape') pin(null); }} />
      </div>
      {pinned !== null && <div className="over-chart__detail">
        <span>{selected.bowler} · {selected.legalBalls} legal balls</span>
        <button type="button" className="btn btn--secondary" onClick={() => pin(null)}>Latest over</button>
      </div>}
    </figure>
  );
}
