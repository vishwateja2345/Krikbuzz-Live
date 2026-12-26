import { useCallback, useEffect, useRef, useState } from 'react';
import { describeError, isAbortError } from './errors';

export interface Resource<T> {
  data: T | null;
  /** The first load for the current key is in flight and there is nothing to show yet. */
  loading: boolean;
  error: string | null;
  reload(): void;
  /** Changes the data locally (live updates). Ignored when the key has moved on. */
  update(fn: (prev: T | null) => T | null): void;
}

interface State<T> {
  key: string | null;
  data: T | null;
  error: string | null;
  loading: boolean;
}

/**
 * Loads data for `key` (null = idle), aborts superseded requests and keeps the previous data while reloading.
 * Data from another key is never shown, so a different fan never sees the previous fan's numbers.
 */
export function useResource<T>(key: string | null, load: (signal: AbortSignal) => Promise<T>): Resource<T> {
  const [state, setState] = useState<State<T>>({ key, data: null, error: null, loading: key !== null });
  const [nonce, setNonce] = useState(0);
  const loadRef = useRef(load);
  const keyRef = useRef(key);
  useEffect(() => {
    loadRef.current = load;
    keyRef.current = key;
  });

  useEffect(() => {
    if (key === null) {
      setState({ key, data: null, error: null, loading: false });
      return;
    }
    const ctrl = new AbortController();
    setState((s) => (s.key === key ? { ...s, error: null, loading: s.data === null } : { key, data: null, error: null, loading: true }));
    loadRef.current(ctrl.signal).then(
      (data) => {
        if (!ctrl.signal.aborted) setState({ key, data, error: null, loading: false });
      },
      (err: unknown) => {
        if (ctrl.signal.aborted || isAbortError(err)) return;
        setState((s) => ({ key, data: s.key === key ? s.data : null, error: describeError(err), loading: false }));
      },
    );
    return () => ctrl.abort();
  }, [key, nonce]);

  const reload = useCallback(() => setNonce((n) => n + 1), []);
  const update = useCallback((fn: (prev: T | null) => T | null) => {
    setState((s) => (keyRef.current !== null && s.key === keyRef.current ? { ...s, data: fn(s.data), loading: false } : s));
  }, []);

  const current: State<T> = state.key === key ? state : { key, data: null, error: null, loading: key !== null };
  return { data: current.data, loading: current.loading, error: current.error, reload, update };
}
