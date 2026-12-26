import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { AuthResponse, UserDTO } from '../../shared/types';
import { api, ApiError, getToken, onTokenChange, setToken } from '../client/http';
import { isAbortError } from '../features/shared/errors';
import { AuthDialog, type AuthMode, type AuthValues } from './AuthDialog';
import { AuthContext, type AuthApi } from './context';

interface PendingDialog {
  promise: Promise<boolean>;
  resolve(signedIn: boolean): void;
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<UserDTO | null>(null);
  const [token, setTokenState] = useState<string | null>(() => getToken());
  const [ready, setReady] = useState(() => getToken() === null);
  const [dialog, setDialog] = useState<{ reason?: string } | null>(null);
  const pending = useRef<PendingDialog | null>(null);
  const settled = useRef<{ resolve(signedIn: boolean): void; signedIn: boolean } | null>(null);
  const userRef = useRef<UserDTO | null>(null);
  useEffect(() => {
    userRef.current = user;
  }, [user]);

  // Another part of the app clearing the token (a 401 in api()) signs the fan out here too.
  useEffect(
    () =>
      onTokenChange((next) => {
        setTokenState(next);
        if (!next) setUser(null);
      }),
    [],
  );

  useEffect(() => {
    if (!getToken()) {
      setReady(true);
      return;
    }
    const ctrl = new AbortController();
    const load = () => {
      api<{ user: UserDTO }>('/api/auth/me', { signal: ctrl.signal })
        .then((res) => setUser(res.user))
        .catch((err: unknown) => {
          if (isAbortError(err)) return;
          // A rejected token ends the session; an offline or failing server keeps it and retries once back online.
          if (err instanceof ApiError && err.status >= 400 && err.status < 500) setToken(null);
        })
        .finally(() => {
          if (!ctrl.signal.aborted) setReady(true);
        });
    };
    load();
    const retry = () => {
      if (getToken() && !userRef.current) load();
    };
    window.addEventListener('online', retry);
    return () => {
      ctrl.abort();
      window.removeEventListener('online', retry);
    };
  }, []);

  const authenticate = useCallback(async (mode: AuthMode, values: AuthValues, signal?: AbortSignal): Promise<UserDTO> => {
    const path = mode === 'login' ? '/api/auth/login' : '/api/auth/signup';
    const body = mode === 'login' ? { email: values.email, password: values.password } : values;
    const res = await api<AuthResponse>(path, { body, signal, auth: false });
    setToken(res.token);
    setUser(res.user);
    setReady(true);
    return res.user;
  }, []);

  const login = useCallback((email: string, password: string) => authenticate('login', { name: '', email, password }), [authenticate]);
  const signup = useCallback((input: AuthValues) => authenticate('signup', input), [authenticate]);
  const logout = useCallback(() => {
    setToken(null);
    setUser(null);
  }, []);

  const settle = useCallback((signedIn: boolean) => {
    const current = pending.current;
    pending.current = null;
    settled.current?.resolve(settled.current.signedIn);
    settled.current = current ? { resolve: current.resolve, signedIn } : null;
    setDialog(null);
  }, []);

  // Callers get their answer once the dialog is gone from the page (and the page is no longer inert), so a focus
  // call made right after `await openAuth()` lands.
  useEffect(() => {
    if (dialog) return;
    const done = settled.current;
    settled.current = null;
    done?.resolve(done.signedIn);
  }, [dialog]);

  const openAuth = useCallback((reason?: string) => {
    if (userRef.current) return Promise.resolve(true);
    if (!pending.current) {
      let resolve!: (signedIn: boolean) => void;
      const promise = new Promise<boolean>((r) => {
        resolve = r;
      });
      pending.current = { promise, resolve };
    }
    setDialog({ reason });
    return pending.current.promise;
  }, []);

  // The stored token finished verifying while the dialog was open.
  useEffect(() => {
    if (user && dialog) settle(true);
  }, [user, dialog, settle]);

  const value = useMemo<AuthApi>(
    () => ({ user, token, ready, login, signup, logout, openAuth }),
    [user, token, ready, login, signup, logout, openAuth],
  );

  return (
    <AuthContext.Provider value={value}>
      {children}
      {dialog ? <AuthDialog reason={dialog.reason} onSubmit={authenticate} onClose={settle} /> : null}
    </AuthContext.Provider>
  );
}
