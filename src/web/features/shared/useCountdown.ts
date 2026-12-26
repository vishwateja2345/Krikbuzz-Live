import { useEffect, useState } from 'react';

/** Whole seconds left until `until` (epoch ms): 0 when `until` is null or past. Re-renders while counting. */
export function useCountdownSeconds(until: number | null): number {
  const [, setTick] = useState(0);
  useEffect(() => {
    if (until === null) return;
    const id = setInterval(() => {
      setTick((n) => n + 1);
      if (Date.now() >= until) clearInterval(id);
    }, 250);
    return () => clearInterval(id);
  }, [until]);
  return until === null ? 0 : Math.max(0, Math.ceil((until - Date.now()) / 1000));
}

/** A deadline `durationMs` from now that restarts whenever `resetKey` changes. */
export function useDeadline(durationMs: number, resetKey: string | number, enabled = true): { msLeft: number; totalMs: number } {
  const [anchor, setAnchor] = useState(() => ({ key: resetKey, start: Date.now(), total: durationMs }));
  if (anchor.key !== resetKey) setAnchor({ key: resetKey, start: Date.now(), total: durationMs });

  const [, setTick] = useState(0);
  useEffect(() => {
    if (!enabled) return;
    const id = setInterval(() => setTick((n) => n + 1), 250);
    return () => clearInterval(id);
  }, [enabled]);

  return { msLeft: Math.max(0, anchor.start + anchor.total - Date.now()), totalMs: anchor.total };
}
