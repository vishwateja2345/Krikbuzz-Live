import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import type { Bucket, PredictionDTO, PredictionWindow } from '../../../shared/types';
import { POINTS_ADJACENT, POINTS_EXACT } from '../../../shared/cricket';
import { api, ApiError } from '../../client/http';
import { useAuth } from '../../auth/context';
import { useLive } from '../../live/context';
import { describeError } from '../shared/errors';
import { LiveRegion, PanelEmpty, PanelError, PanelLoading } from '../shared/PanelStates';
import { useResource } from '../shared/useResource';
import { useServerEvents } from '../shared/useServerEvents';
import { LockCountdown } from './LockCountdown';
import { MyPredictions } from './MyPredictions';
import { OverPicker } from './OverPicker';
import {
  ballsUntilLock,
  buildSlots,
  inningsLabel,
  readWindow,
  resultAnnouncement,
  slotKey,
  upsertPrediction,
  type MineResponse,
  type OpenResponse,
} from './predictModel';
import './predict.css';

type Notice = { tone: 'info' | 'warn' | 'error'; text: string };

const FALLBACK_INTERVAL_MS = 2500;

export default function PredictPanel() {
  const live = useLive();
  const { matchId, match, game, predictionOpen, ballIntervalMs, lastSeq } = live;
  const { user, openAuth } = useAuth();
  const headingId = useId();

  const openRes = useResource<OpenResponse>(`${matchId}:${user?.id ?? 'anon'}`, (signal) =>
    api<OpenResponse>(`/api/matches/${matchId}/predictions/open`, { signal }),
  );
  const mineRes = useResource<MineResponse>(user ? `${matchId}:${user.id}` : null, (signal) =>
    api<MineResponse>(`/api/matches/${matchId}/predictions/mine?limit=30`, { signal }),
  );

  const [chosen, setChosen] = useState<string | null>(null);
  const [selection, setSelection] = useState<Record<string, Bucket>>({});
  const [submitting, setSubmitting] = useState(false);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [announcement, setAnnouncement] = useState('');
  const sending = useRef(false);

  // The overs on offer are the same for every fan, so signing in or out must not swap the picker for a skeleton
  // (that would also drop the keyboard focus). Only `picks` below ever comes from the current fan's own response.
  const [keptOpen, setKeptOpen] = useState<OpenResponse | null>(null);
  useEffect(() => {
    if (openRes.data) setKeptOpen(openRes.data);
  }, [openRes.data]);
  const offered = openRes.data ?? keptOpen;

  const currentGame = openRes.data?.game ?? (game.game || match?.game || 0);
  // A manually driven match stays finished (no next game follows), so there is nothing left to predict.
  const matchOver = match?.mode === 'manual' && game.status === 'completed';
  const slots = useMemo(() => (matchOver ? [] : buildSlots(predictionOpen, offered?.upcoming)), [matchOver, predictionOpen, offered]);
  const target = slots.find((s) => slotKey(s) === chosen) ?? slots[0] ?? null;
  const picks = useMemo(
    () => [...(mineRes.data?.predictions ?? []), ...(openRes.data?.upcoming ?? []).flatMap((u) => (u.prediction ? [u.prediction] : []))],
    [mineRes.data, openRes.data],
  );
  const pickFor = (slot: PredictionWindow): PredictionDTO | null =>
    picks.find((p) => p.game === currentGame && p.innings === slot.innings && p.over === slot.over) ?? null;
  const selectionKey = (slot: PredictionWindow) => `${currentGame}:${slotKey(slot)}`;

  const announce = (text: string) => setAnnouncement((prev) => (prev === text ? `${text}\u00a0` : text));

  // The server lists the picks for the overs ahead: fetch them again whenever the open over moves on.
  const windowKey = predictionOpen ? slotKey(predictionOpen) : 'none';
  const lastWindowKey = useRef(windowKey);
  useEffect(() => {
    if (lastWindowKey.current === windowKey) return;
    lastWindowKey.current = windowKey;
    openRes.reload();
  }, [windowKey, openRes.reload]);

  useServerEvents((event) => {
    if (event.matchId !== matchId) return;
    if (event.type === 'prediction_result') {
      const { prediction, rank } = event;
      mineRes.update((prev) => ({
        predictions: upsertPrediction(prev?.predictions ?? [], prediction),
        rank: prev?.rank && rank !== null ? { ...prev.rank, rank } : (prev?.rank ?? null),
      }));
      mineRes.reload();
      announce(resultAnnouncement(prediction));
    } else if (event.type === 'over') {
      openRes.reload();
      if (user) mineRes.reload();
    }
  });

  const fail = (err: unknown, slot: PredictionWindow) => {
    const over = slot.over + 1;
    if (err instanceof ApiError && err.status === 409 && err.code === 'over_locked') {
      const next = readWindow(err.body?.nextOpen);
      setNotice({
        tone: 'warn',
        text: `Over ${over} has already started, so it is locked.${next ? ` Predictions are open for Over ${next.over + 1}.` : ''}`,
      });
      setChosen(next ? slotKey(next) : null);
      openRes.reload();
      live.refresh().catch(() => undefined);
    } else if (err instanceof ApiError && err.status === 409 && err.code === 'already_predicted') {
      setNotice({ tone: 'info', text: `You already predicted Over ${over}. Your pick is final.` });
      openRes.reload();
      mineRes.reload();
    } else if (err instanceof ApiError && err.status === 401) {
      setNotice({ tone: 'warn', text: 'Your session expired. Sign in again to lock in your pick.' });
    } else {
      setNotice({ tone: 'error', text: describeError(err, 'Could not save your prediction. Please try again.') });
    }
  };

  const lockIn = async () => {
    if (!target || sending.current) return;
    const bucket = selection[selectionKey(target)];
    if (!bucket) {
      setNotice({ tone: 'warn', text: 'Choose a run range first.' });
      return;
    }
    sending.current = true;
    setNotice(null);
    try {
      if (!user && !(await openAuth('Sign in to predict'))) return;
      setSubmitting(true);
      const res = await api<{ prediction: PredictionDTO }>(`/api/matches/${matchId}/predictions`, {
        body: { innings: target.innings, over: target.over, bucket },
      });
      mineRes.update((prev) => ({ predictions: upsertPrediction(prev?.predictions ?? [], res.prediction), rank: prev?.rank ?? null }));
      mineRes.reload();
      announce(`Locked in ${res.prediction.bucket} for Over ${target.over + 1}.`);
    } catch (err) {
      fail(err, target);
    } finally {
      sending.current = false;
      setSubmitting(false);
    }
  };

  const chooseBucket = (bucket: Bucket) => {
    if (!target) return;
    setNotice(null);
    setSelection((prev) => ({ ...prev, [selectionKey(target)]: bucket }));
  };

  const chooseSlot = (slot: PredictionWindow) => {
    setNotice(null);
    setChosen(slotKey(slot));
  };

  let body: ReactNode;
  if (live.loading && !match) {
    body = <PanelLoading rows={4} label="Loading predictions" />;
  } else if (live.error && !match) {
    body = <PanelError message={live.error} onRetry={() => void live.refresh().catch(() => undefined)} />;
  } else if (openRes.loading && !offered) {
    body = <PanelLoading rows={4} label="Loading predictions" />;
  } else if (openRes.error && !offered) {
    body = <PanelError message={openRes.error} onRetry={openRes.reload} />;
  } else if (!target) {
    body = <PanelEmpty title="No over is open for predictions" hint={matchOver ? 'This match is over.' : 'Predictions open again when the next game starts.'} />;
  } else {
    const interval = Number.isFinite(ballIntervalMs) && ballIntervalMs > 0 ? ballIntervalMs : FALLBACK_INTERVAL_MS;
    const sameInnings = game.current?.innings === target.innings;
    body = (
      <>
        <p className="card__subtitle predict__innings">{inningsLabel(target, game, match)}</p>
        <OverPicker
          slots={slots}
          target={target}
          pickFor={pickFor}
          onTarget={chooseSlot}
          bucket={selection[selectionKey(target)] ?? null}
          onBucket={chooseBucket}
          onLockIn={() => void lockIn()}
          submitting={submitting}
          signedIn={user !== null}
          runRate={sameInnings && game.current && game.current.runRate > 0 ? game.current.runRate : null}
          countdown={
            match?.mode === 'manual' ? (
              <p className="predict__lock-text muted">Over locks when its first ball is bowled.</p>
            ) : (
              <LockCountdown
                key={`${game.game}:${slotKey(target)}`}
                balls={ballsUntilLock(target, game, match?.oversPerInnings)}
                ballIntervalMs={interval}
                resetKey={`${lastSeq}:${slotKey(target)}`}
              />
            )
          }
        />
        {notice ? (
          <p className={`predict__notice predict__notice--${notice.tone}`} role={notice.tone === 'info' ? 'status' : 'alert'}>
            {notice.text}
          </p>
        ) : null}
      </>
    );
  }

  return (
    <section className="card predict" aria-labelledby={headingId}>
      <h2 id={headingId} className="card__title">
        Predict the over
      </h2>
      {body}
      <MyPredictions
        user={user}
        mine={mineRes}
        currentGame={currentGame}
        canPredict={target !== null}
        onSignIn={() => void openAuth('Sign in to see your predictions')}
      />
      <details className="panel-details predict__how">
        <summary>How scoring works</summary>
        <ul className="predict__rules">
          <li>{`${POINTS_EXACT} points when you pick the right range for the over.`}</li>
          <li>{`${POINTS_ADJACENT} points when you pick the range next to it, for example 6-10 when the over makes 11+.`}</li>
          <li>Your pick locks when the over starts, so choose before its first ball.</li>
          <li>You get one prediction per over.</li>
          <li>Overs cut short by the end of an innings are void.</li>
        </ul>
      </details>
      <LiveRegion message={announcement} />
    </section>
  );
}
