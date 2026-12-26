import { useEffect, useId, useRef, useState } from 'react';
import type { WormLine, WormPoint } from '../../../shared/insights';
import { pluralize } from '../../lib/format';

export interface WormSeries extends WormLine {
  name: string;
  color: string;
  dashed: boolean;
}

const W = 360;
const H = 200;
const M = { left: 30, right: 62, top: 12, bottom: 22 };
const PLOT_W = W - M.left - M.right;
const PLOT_H = H - M.top - M.bottom;
const LABEL_GAP = 14;

const withOrigin = (points: WormPoint[]): { over: number; runs: number }[] => [{ over: 0, runs: 0 }, ...points];

/** Nudges labels apart so two lines that finish close together never overprint. */
export function spreadLabels(ys: number[], gap = LABEL_GAP, min = M.top + 4, max = H - M.bottom): number[] {
  const order = ys.map((y, i) => ({ y, i })).sort((a, b) => a.y - b.y);
  for (let k = 0; k < order.length; k += 1) {
    const prev = order[k - 1];
    order[k]!.y = Math.max(order[k]!.y, prev ? prev.y + gap : min);
  }
  for (let k = order.length - 1; k >= 0; k -= 1) {
    const next = order[k + 1];
    order[k]!.y = Math.min(order[k]!.y, next ? next.y - gap : max);
  }
  const out = ys.slice();
  for (const o of order) out[o.i] = o.y;
  return out;
}

export function pointAt(points: WormPoint[], over: number): WormPoint | null {
  if (points.length === 0 || over < points[0]!.over) return null;
  let found = points[0]!;
  for (const p of points) if (p.over <= over) found = p;
  return found;
}

export function readout(s: WormSeries, over: number): string {
  const p = pointAt(s.points, over);
  return p ? `${s.name} ${p.runs}/${p.wickets}` : `${s.name} not batting yet`;
}

export default function WormChart({ series, oversPerInnings }: { series: WormSeries[]; oversPerInnings: number }) {
  const rangeId = useId();
  const [pinned, setPinned] = useState<number | null>(null);
  const mounted = useRef(false);
  const drawn = useRef<Record<number, number>>({});

  const latest = Math.max(1, ...series.map((s) => s.points[s.points.length - 1]?.over ?? 0));
  const over = Math.min(pinned ?? latest, latest);
  const maxRuns = Math.max(40, ...series.map((s) => s.points[s.points.length - 1]?.runs ?? 0));
  const step = maxRuns > 160 ? 50 : maxRuns > 80 ? 40 : 20;
  const yMax = Math.ceil(maxRuns / step) * step;
  const x = (o: number) => M.left + (o / oversPerInnings) * PLOT_W;
  const y = (r: number) => M.top + PLOT_H - (r / yMax) * PLOT_H;
  const xStep = oversPerInnings > 10 ? 5 : 2;

  useEffect(() => {
    mounted.current = true;
    for (const s of series) drawn.current[s.innings] = s.points.length;
  });

  const labelYs = spreadLabels(series.map((s) => y(s.points[s.points.length - 1]?.runs ?? 0)));
  const inProgress = series.some((s) => s.points.some((p) => p.partial && p.over === over));
  const summary = series.map((s) => readout(s, latest)).join('; ');

  return (
    <figure className="worm">
      <figcaption className="worm__caption">
        <strong>Worm</strong>
        <span className="muted">Runs after each over</span>
      </figcaption>
      <svg className="worm__svg" viewBox={`0 0 ${W} ${H}`} role="img" aria-label={`Run progression by over. ${summary}.`}>
        {Array.from({ length: yMax / step + 1 }, (_, i) => i * step).map((r) => (
          <g key={r}>
            <line className="worm__grid" x1={M.left} x2={M.left + PLOT_W} y1={y(r)} y2={y(r)} />
            <text className="worm__tick" x={M.left - 5} y={y(r) + 3.5} textAnchor="end">{r}</text>
          </g>
        ))}
        {Array.from({ length: Math.floor(oversPerInnings / xStep) }, (_, i) => (i + 1) * xStep).map((o) => (
          <text key={o} className="worm__tick" x={x(o)} y={H - 6} textAnchor="middle">{o}</text>
        ))}
        {series.map((s) => {
          const pts = withOrigin(s.points);
          const old = mounted.current ? Math.min(drawn.current[s.innings] ?? 0, s.points.length) : s.points.length;
          const d = pts.slice(0, old + 1).map((p, i) => `${i ? 'L' : 'M'}${x(p.over).toFixed(1)} ${y(p.runs).toFixed(1)}`).join('');
          const cls = `worm__line${s.dashed ? ' worm__line--dashed' : ''}`;
          return (
            <g key={s.innings} style={{ color: s.color }}>
              {old > 0 && <path className={cls} d={d} />}
              {pts.slice(old + 1).map((p, i) => {
                const from = pts[old + i]!;
                return (
                  <path key={p.over} className={`${cls} worm__line--new`}
                    d={`M${x(from.over).toFixed(1)} ${y(from.runs).toFixed(1)}L${x(p.over).toFixed(1)} ${y(p.runs).toFixed(1)}`} />
                );
              })}
            </g>
          );
        })}
        {series.map((s) => s.points.filter((p) => p.overWickets > 0).map((p) => (
          <circle key={`${s.innings}-${p.over}`} className="worm__wicket" cx={x(p.over)} cy={y(p.runs)} r={4} />
        )))}
        <line className="worm__scrub" x1={x(over)} x2={x(over)} y1={M.top} y2={M.top + PLOT_H} />
        {series.map((s, i) => {
          const last = s.points[s.points.length - 1];
          return last && (
            <text key={s.innings} className="worm__label" x={x(last.over) + 7} y={labelYs[i]! + 3.5} style={{ fill: s.color }}>
              {s.name} {last.runs}
            </text>
          );
        })}
      </svg>
      <div className="worm__scrubber">
        <label htmlFor={rangeId} className="worm__scrub-label">Over</label>
        <input id={rangeId} type="range" min={1} max={latest} value={over} disabled={latest <= 1}
          aria-valuetext={`After over ${over}: ${series.map((s) => readout(s, over)).join(', ')}`}
          onChange={(e) => setPinned(+e.target.value >= latest ? null : +e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Escape') setPinned(null); }} />
      </div>
      <p className="worm__read num" aria-live="off">
        <strong>{inProgress ? `Over ${over} so far` : `After over ${over}`}</strong>
        {series.map((s) => (
          <span key={s.innings} className="worm__read-team" style={{ color: s.color }}>
            <svg width="22" height="8" aria-hidden="true"><line x1="0" x2="22" y1="4" y2="4" className={`worm__line${s.dashed ? ' worm__line--dashed' : ''}`} /></svg>
            <span className="worm__read-text">{readout(s, over)}</span>
          </span>
        ))}
      </p>
      <p className="worm__key muted">
        <svg width="12" height="12" aria-hidden="true"><circle cx="6" cy="6" r="4" className="worm__wicket" /></svg>
        An over with a wicket. Solid and dashed lines are the first and second innings.
      </p>
      <details className="worm__data">
        <summary>Show as a table</summary>
        <div className="insights__scroll">
          <table className="table table--compact">
            <caption className="sr-only">Runs and wickets after each over</caption>
            <thead>
              <tr>
                <th scope="col">Over</th>
                {series.map((s) => <th key={s.innings} scope="col" className="table__num">{s.name}</th>)}
              </tr>
            </thead>
            <tbody>
              {Array.from({ length: latest }, (_, i) => i + 1).map((o) => (
                <tr key={o}>
                  <th scope="row">{o}</th>
                  {series.map((s) => {
                    const p = s.points.find((q) => q.over === o);
                    return <td key={s.innings} className="table__num">{p ? `${p.runs}/${p.wickets}` : '-'}</td>;
                  })}
                </tr>
              ))}
            </tbody>
          </table>
          <p className="muted">{pluralize(latest, 'over')} shown. Totals are runs/wickets after that over.</p>
        </div>
      </details>
    </figure>
  );
}
