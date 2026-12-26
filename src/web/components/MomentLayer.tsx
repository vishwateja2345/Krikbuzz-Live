import { useContext, useEffect, useState } from 'react';
import { eventKind, isLiveTs, type BallEventKind } from '../lib/events';
import { serverNow } from '../lib/serverClock';
import { LiveContext } from '../live/context';
import { useMatchAnimations } from '../state/settings';
import '../styles/moments.css';

export const MOMENT_MS = 1700;

const WORDS: Record<BallEventKind, string> = { four: 'FOUR', six: 'SIX', wicket: 'OUT' };
const REDUCED = '(prefers-reduced-motion: reduce)';

function useReducedMotion(): boolean {
  const [reduced, setReduced] = useState(() => window.matchMedia?.(REDUCED).matches === true);
  useEffect(() => {
    const query = window.matchMedia?.(REDUCED);
    if (!query?.addEventListener) return;
    const onChange = () => setReduced(query.matches);
    query.addEventListener('change', onChange);
    return () => query.removeEventListener('change', onChange);
  }, []);
  return reduced;
}

// Same curve as the six-ball keyframes in moments.css, so the trail sits exactly under the ball.
const ARC = Array.from({ length: 11 }, (_, i) => {
  const s = i / 10;
  return `${i ? 'L' : 'M'}${(14 + 350 * s).toFixed(0)} ${(82 - 185 * s + 115.6 * s * s).toFixed(1)}`;
}).join('');

const Ball = ({ cls }: { cls: string }) => (
  <g className={cls}>
    <circle r="7" className="moment__ball" />
    <path d="M-5 -3Q0 0 -5 3M5 -3Q0 0 5 3" className="moment__seam" />
  </g>
);

function Scene({ kind }: { kind: BallEventKind }) {
  return (
    <svg className="moment__art" viewBox="0 0 366 100" preserveAspectRatio="xMidYMax meet" focusable="false">
      {kind === 'four' && (
        <>
          <path d="M8 92H358" className="moment__ground" />
          <path d="M346 14Q356 52 346 92" pathLength="1" className="moment__rope" />
          <path d="M346 14Q356 52 346 92" className="moment__rope moment__rope--ripple" />
          <Ball cls="moment__roll" />
        </>
      )}
      {kind === 'six' && (
        <>
          <path d="M8 92H358" className="moment__ground" />
          <path d={ARC} pathLength="100" className="moment__trail moment__trail--1" />
          <path d={ARC} pathLength="100" className="moment__trail moment__trail--2" />
          <path d={ARC} pathLength="100" className="moment__trail moment__trail--3" />
          <Ball cls="moment__arc" />
        </>
      )}
      {kind === 'wicket' && (
        <>
          <path d="M8 92H358" className="moment__ground" />
          <rect x="290" y="52" width="5" height="40" rx="2" className="moment__stump" />
          <rect x="302" y="52" width="5" height="40" rx="2" className="moment__stump moment__middle" />
          <rect x="291" y="48" width="14" height="3" rx="1.5" className="moment__bail moment__bail--a" />
          <rect x="314" y="52" width="5" height="40" rx="2" className="moment__stump" />
          <rect x="303" y="48" width="14" height="3" rx="1.5" className="moment__bail moment__bail--b" />
          <Ball cls="moment__strike" />
        </>
      )}
    </svg>
  );
}

/**
 * Broadcast-style moment for live fours, sixes and wickets. Place inside a position: relative, overflow-clipped card.
 * Replays after a reconnect are not live and stay silent. Works without a LiveProvider (renders nothing).
 */
export function MomentLayer() {
  const live = useContext(LiveContext);
  const subscribe = live?.subscribe;
  const [enabled] = useMatchAnimations();
  const reduced = useReducedMotion();
  const [moment, setMoment] = useState<{ id: number; kind: BallEventKind } | null>(null);
  const active = enabled && !reduced && subscribe !== undefined;

  useEffect(() => {
    if (!active) {
      setMoment(null);
      return;
    }
    let id = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const off = subscribe((event) => {
      if (event.type !== 'ball' || !isLiveTs(event.ts, serverNow())) return;
      const kind = eventKind(event);
      if (!kind) return;
      clearTimeout(timer);
      setMoment({ id: ++id, kind });
      timer = setTimeout(() => setMoment(null), MOMENT_MS);
    });
    return () => {
      off();
      clearTimeout(timer);
    };
  }, [active, subscribe]);

  if (!active || !moment) return null;
  return (
    <div className={`moment moment--${moment.kind}`} key={moment.id} aria-hidden="true">
      <Scene kind={moment.kind} />
      <span className="moment__word">{WORDS[moment.kind]}</span>
    </div>
  );
}
