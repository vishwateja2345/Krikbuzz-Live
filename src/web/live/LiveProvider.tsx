import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { MatchSummary, ServerEvent } from '../../shared/types';
import { predictionWindowAfter } from '../../shared/cricket';
import { buildGameState } from '../../shared/scoreboard';
import { ApiError, api, getToken, onTokenChange, wsUrl } from '../client/http';
import { Emitter } from '../emitter';
import { noteServerTime } from '../lib/serverClock';
import { loadSnapshot, saveSnapshot } from '../pwa/snapshotStore';
import { useOnlineStatus } from '../pwa/useOnlineStatus';
import { LiveContext, type ConnectionState, type LiveApi } from './context';
import {
  applyBall,
  applyCommentary,
  applyMatch,
  applySnapshot,
  applyStatus,
  applyStored,
  emptyCore,
  estimateBallInterval,
  isAutoTicking,
  type LiveCore,
  type SnapshotResponse,
} from './reducer';
import { LiveSocket, attachBrowserSignals, livePath } from './socket';

const FETCH_TIMEOUT_MS = 8000;
/** Viewer counts arrive over the socket; this slow poll covers servers that do not push them and the time the socket is down. */
const VIEWERS_POLL_MS = 60_000;
const PERSIST_DELAY_MS = 2000;
/** Frames that arrive in the same burst (a replay) share one React update. */
const PUBLISH_DELAY_MS = 16;
const GAP_REFRESH_MIN_MS = 2000;
/** First load failed and nothing is cached: try again after 2 s, 4 s, 8 s ... never less often than every 15 s. */
const RETRY_BASE_MS = 2000;
const RETRY_MAX_MS = 15_000;

/** `?match=<id>` selects the match; anything else is the always-live demo. */
export function matchIdFromLocation(search: string = location.search): string {
  const raw = new URLSearchParams(search).get('match')?.trim();
  return raw && raw.length <= 64 ? raw : 'demo';
}

function describeError(err: unknown): string {
  if (err instanceof ApiError) return err.status >= 500 ? 'The server had a problem. Please try again in a moment.' : err.status === 429 ? 'Too many requests. Please wait a moment.' : err.message;
  if (err instanceof Error && err.name === 'AbortError') return 'The server took too long to respond.';
  return 'Something went wrong while loading the match.';
}

/** A refused connection, a timeout or a 5xx may pass by itself; a 404 or another 4xx never will. */
function isTransient(err: unknown): boolean {
  if (!(err instanceof ApiError)) return true;
  return err.status === 0 || err.status === 408 || err.status === 429 || err.status >= 500;
}

export interface LiveProviderProps {
  children: ReactNode;
  /** Overrides `?match=`; mostly for tests. */
  matchId?: string;
}

export function LiveProvider({ children, matchId: matchIdProp }: LiveProviderProps) {
  const matchId = useMemo(() => matchIdProp ?? matchIdFromLocation(), [matchIdProp]);
  const online = useOnlineStatus();
  const [core, setCore] = useState<LiveCore>(emptyCore);
  const [error, setError] = useState<string | null>(null);
  // The load failed for a reason retrying cannot fix (an unknown match): the connection badge then says "Offline".
  const [fatal, setFatal] = useState(false);
  const [socketState, setSocketState] = useState<ConnectionState>('connecting');
  const [viewers, setViewers] = useState(0);
  const emitter = useMemo(() => new Emitter<ServerEvent>(), []);
  // The reducer runs against this ref so frame handling sees the latest state synchronously; React state is the published copy.
  const coreRef = useRef<LiveCore>(core);
  const refreshRef = useRef<() => Promise<void>>(() => Promise.resolve());

  useEffect(() => {
    let disposed = false;
    let inflight: Promise<void> | null = null;
    let publishTimer: ReturnType<typeof setTimeout> | null = null;
    let lastGapRefresh = 0;
    let socketStarted = false;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let retryAttempt = 0;
    // Game number the loaded match details (teams, title) belong to; they change when the demo match rolls over.
    let metaGame = 0;
    const base = `/api/matches/${encodeURIComponent(matchId)}`;
    const abort = new AbortController();

    if (coreRef.current.match || coreRef.current.balls.length > 0) {
      coreRef.current = emptyCore();
      setCore(coreRef.current);
      setViewers(0);
    }
    setError(null);
    setFatal(false);
    setSocketState('connecting');

    const publish = (immediate: boolean) => {
      if (immediate) {
        if (publishTimer !== null) clearTimeout(publishTimer);
        publishTimer = null;
        setCore(coreRef.current);
      } else if (publishTimer === null) {
        publishTimer = setTimeout(() => {
          publishTimer = null;
          setCore(coreRef.current);
        }, PUBLISH_DELAY_MS);
      }
    };
    const commit = (next: LiveCore, immediate = false) => {
      if (next === coreRef.current) return;
      coreRef.current = next;
      publish(immediate);
    };
    const syncMetaGame = () => {
      metaGame = coreRef.current.match?.game ?? 0;
    };

    /** GET with a timeout, aborted together with the effect. */
    const request = <T,>(path: string): Promise<T> => {
      const ctl = new AbortController();
      const onAbort = () => ctl.abort();
      abort.signal.addEventListener('abort', onAbort);
      const timer = setTimeout(() => ctl.abort(), FETCH_TIMEOUT_MS);
      return api<T>(path, { signal: ctl.signal }).finally(() => {
        clearTimeout(timer);
        abort.signal.removeEventListener('abort', onAbort);
      });
    };

    /** `quiet`: an automatic retry keeps the error on screen instead of flashing the loading skeleton. */
    const refresh = (quiet = false): Promise<void> => {
      if (inflight) return inflight;
      if (!quiet && !coreRef.current.match) setError(null);
      const run = (async () => {
        try {
          const snap = await request<SnapshotResponse>(`${base}/snapshot`);
          if (disposed) return;
          clearRetry();
          noteServerTime(snap.serverTime);
          commit(applySnapshot(coreRef.current, snap), true);
          syncMetaGame();
          setViewers(snap.viewers);
          setError(null);
          setFatal(false);
          startSocket();
        } catch (err) {
          if (disposed) return;
          if (coreRef.current.match) return;
          setError(describeError(err));
          setFatal(!isTransient(err));
          if (isTransient(err)) scheduleRetry();
        } finally {
          inflight = null;
        }
      })();
      inflight = run;
      return run;
    };

    function clearRetry() {
      if (retryTimer !== null) clearTimeout(retryTimer);
      retryTimer = null;
      retryAttempt = 0;
    }

    /** With nothing on screen the page keeps asking, so it recovers by itself when the server comes back. */
    function scheduleRetry() {
      if (disposed || retryTimer !== null) return;
      const delay = Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** retryAttempt);
      retryAttempt += 1;
      retryTimer = setTimeout(() => {
        retryTimer = null;
        void refresh(true);
      }, delay);
    }

    /** A skipped seq means the replay lost a ball: reload the snapshot (at most once every couple of seconds). */
    const refreshAfterGap = () => {
      const now = Date.now();
      if (inflight || now - lastGapRefresh < GAP_REFRESH_MIN_MS) return;
      lastGapRefresh = now;
      void refresh();
    };

    const handleFrame = (frame: ServerEvent) => {
      switch (frame.type) {
        case 'ball': {
          const { core: next, result } = applyBall(coreRef.current, frame);
          if (result === 'duplicate' || result === 'ignored') return;
          if (result === 'gap') {
            refreshAfterGap();
            return;
          }
          commit(next);
          if (frame.game !== metaGame) {
            metaGame = frame.game;
            void refreshMatch();
          }
          break;
        }
        case 'commentary':
          commit(applyCommentary(coreRef.current, frame.seq, { text: frame.text, source: frame.source }));
          break;
        case 'status':
          commit(applyStatus(coreRef.current, frame));
          if (frame.game !== metaGame) {
            metaGame = frame.game;
            void refreshMatch();
          }
          break;
        case 'viewers':
          if (frame.matchId === matchId && Number.isFinite(frame.viewers) && frame.viewers >= 0) setViewers(Math.floor(frame.viewers));
          break;
        case 'resync':
          void refresh();
          break;
        default:
          break;
      }
      emitter.emit(frame);
    };

    const sock = new LiveSocket({
      buildUrl: () => wsUrl(livePath({ matchId, since: coreRef.current.lastSeq })),
      getToken,
      onFrame: handleFrame,
      onState: (state) => {
        setSocketState(state);
        // The socket only replays what came after the saved copy; a fresh snapshot also replaces the saved match details.
        if (state === 'live' && coreRef.current.stale) void refresh();
      },
      isTicking: () => isAutoTicking(coreRef.current.match),
    });

    function startSocket() {
      if (socketStarted || disposed) return;
      socketStarted = true;
      sock.start();
    }

    /** GET /api/matches/:id: viewers, and the teams / title of the current game. */
    const refreshMatch = async () => {
      if (!coreRef.current.match) return;
      try {
        const res = await request<{ match: MatchSummary; serverTime: number }>(base);
        if (disposed) return;
        noteServerTime(res.serverTime);
        commit(applyMatch(coreRef.current, res.match));
        setViewers(res.match.viewers);
      } catch {
        /* keep what is on screen; the next frame or poll tries again */
      } finally {
        if (!disposed) syncMetaGame();
      }
    };
    const matchTimer = setInterval(() => {
      if (document.visibilityState !== 'hidden') void refreshMatch();
    }, VIEWERS_POLL_MS);

    const onBackOnline = () => {
      if (!coreRef.current.match || coreRef.current.stale) void refresh();
    };
    window.addEventListener('online', onBackOnline);
    const detachSignals = attachBrowserSignals(sock);
    const offToken = onTokenChange(() => {
      if (socketStarted) sock.reconnectNow();
    });

    refreshRef.current = refresh;
    void (async () => {
      const cached = loadSnapshot(matchId).then((stored) => {
        if (disposed || !stored) return;
        commit(applyStored(coreRef.current, stored), true);
        syncMetaGame();
      });
      await refresh();
      await cached;
      // Offline (or the server is down) with a cached scoreboard: still keep trying to go live.
      if (!disposed && coreRef.current.match) startSocket();
    })();

    return () => {
      disposed = true;
      abort.abort();
      sock.stop();
      detachSignals();
      offToken();
      window.removeEventListener('online', onBackOnline);
      clearInterval(matchTimer);
      clearRetry();
      if (publishTimer !== null) clearTimeout(publishTimer);
      refreshRef.current = () => Promise.resolve();
    };
  }, [matchId, emitter]);

  const persist = useCallback(() => {
    const c = coreRef.current;
    if (!c.match || c.stale) return;
    void saveSnapshot({ matchId, savedAt: c.updatedAt ?? Date.now(), match: c.match, balls: c.balls, lastSeq: c.lastSeq });
  }, [matchId]);

  // Not a debounce: live updates arrive faster than the delay, so a debounce would never fire. The first change
  // schedules a save; everything that happens before it fires is included.
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    if (!core.match || core.stale || saveTimer.current !== null) return;
    saveTimer.current = setTimeout(() => {
      saveTimer.current = null;
      persist();
    }, PERSIST_DELAY_MS);
  }, [core, persist]);
  useEffect(
    () => () => {
      if (saveTimer.current !== null) clearTimeout(saveTimer.current);
      saveTimer.current = null;
    },
    [persist],
  );

  useEffect(() => {
    const flush = () => {
      if (document.visibilityState === 'hidden') persist();
    };
    document.addEventListener('visibilitychange', flush);
    window.addEventListener('pagehide', persist);
    return () => {
      document.removeEventListener('visibilitychange', flush);
      window.removeEventListener('pagehide', persist);
    };
  }, [persist]);

  const { match, balls } = core;
  const oversPerInnings = match?.oversPerInnings ?? 20;
  const game = useMemo(() => buildGameState(balls, oversPerInnings), [balls, oversPerInnings]);
  const predictionOpen = useMemo(
    () => (match ? predictionWindowAfter(balls[balls.length - 1], match.oversPerInnings) : null),
    [balls, match],
  );
  const ballIntervalMs = useMemo(() => estimateBallInterval(balls), [balls]);
  const subscribe = useCallback((handler: (event: ServerEvent) => void) => emitter.subscribe(handler), [emitter]);
  const refresh = useCallback(() => refreshRef.current(), []);

  const value = useMemo<LiveApi>(
    () => ({
      matchId,
      loading: match === null && error === null,
      error: match ? null : error,
      // Before the first snapshot the socket does not exist yet: say what the page is actually doing.
      connection: !online ? 'offline' : match === null && error !== null ? (fatal ? 'offline' : 'reconnecting') : socketState,
      stale: core.stale,
      updatedAt: core.updatedAt,
      match,
      balls,
      game,
      lastSeq: core.lastSeq,
      viewers,
      predictionOpen,
      ballIntervalMs,
      subscribe,
      refresh,
    }),
    [matchId, match, error, fatal, online, socketState, core.stale, core.updatedAt, core.lastSeq, balls, game, viewers, predictionOpen, ballIntervalMs, subscribe, refresh],
  );

  return <LiveContext.Provider value={value}>{children}</LiveContext.Provider>;
}
