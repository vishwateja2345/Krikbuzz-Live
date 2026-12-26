import { useCallback, useEffect, useId, useRef, useState } from 'react';
import type { CatchUpDTO } from '../../../shared/types';
import { api, ApiError } from '../../client/http';
import { useLive } from '../../live/context';
import { describeError, isAbortError } from '../shared/errors';
import { ordinal, teamName } from '../shared/format';
import { PanelError } from '../shared/PanelStates';
import './catchup.css';

type Phase = { kind: 'idle' } | { kind: 'loading' } | { kind: 'ready'; data: CatchUpDTO } | { kind: 'limited'; message: string } | { kind: 'error'; message: string };

/** The result belongs to one game of one match: anything else starts from scratch. */
interface Held {
  key: string;
  phase: Phase;
}

const overWords = (from: number, to: number) => (from === to ? `over ${from}` : `overs ${from} to ${to}`);

export default function CatchUpCard() {
  const { matchId, game, match } = useLive();
  const key = `${matchId}:${game.game}`;
  const headingId = useId();
  const [held, setHeld] = useState<Held>({ key, phase: { kind: 'idle' } });
  const ctrl = useRef<AbortController | null>(null);
  const keyRef = useRef(key);

  useEffect(() => {
    keyRef.current = key;
    return () => ctrl.current?.abort();
  }, [key]);

  const phase: Phase = held.key === key ? held.phase : { kind: 'idle' };

  const load = useCallback(async () => {
    const forKey = keyRef.current;
    ctrl.current?.abort();
    const mine = new AbortController();
    ctrl.current = mine;
    setHeld({ key: forKey, phase: { kind: 'loading' } });
    try {
      const data = await api<CatchUpDTO>(`/api/matches/${matchId}/catchup`, { signal: mine.signal });
      if (!mine.signal.aborted) setHeld({ key: forKey, phase: { kind: 'ready', data } });
    } catch (err) {
      if (mine.signal.aborted || isAbortError(err)) return;
      const limited = err instanceof ApiError && err.status === 429;
      setHeld({ key: forKey, phase: limited ? { kind: 'limited', message: describeError(err) } : { kind: 'error', message: describeError(err) } });
    }
  }, [matchId]);

  const data = phase.kind === 'ready' ? phase.data : null;
  const closed = game.current?.overLines.filter((o) => o.closed && o.legalBalls > 0).at(-1)?.over;
  const newer = data !== null && data.points.length > 0 && game.current !== null && (game.current.innings !== data.innings || (closed !== undefined && closed + 1 > data.toOver));
  const busy = phase.kind === 'loading';

  return (
    <section className="card catchup" aria-labelledby={headingId}>
      <div className="catchup__top">
        <h3 id={headingId} className="card__title catchup__title">
          Recent overs
        </h3>
        {data && data.points.length > 0 && data.source === 'llm' ? <span className="badge badge--accent">AI</span> : null}
      </div>

      {phase.kind === 'idle' || busy ? (
        <button type="button" className="btn btn--primary catchup__button" disabled={busy} aria-busy={busy} onClick={() => void load()}>
          {busy ? 'Catching up' : 'Catch me up'}
        </button>
      ) : null}

      {phase.kind === 'error' ? <PanelError message={phase.message} onRetry={() => void load()} /> : null}

      {phase.kind === 'limited' ? (
        <div className="catchup__notice">
          <p className="muted">{phase.message}</p>
          <button type="button" className="btn btn--secondary" onClick={() => void load()}>
            Try again
          </button>
        </div>
      ) : null}

      <div className="catchup__result" aria-live="polite">
        {busy ? <p className="muted">Reading the last few overs.</p> : null}
        {data && data.points.length === 0 ? (
          <div className="catchup__notice">
            <p className="muted">No over has finished yet. Check again once the first over is done.</p>
            <button type="button" className="btn btn--secondary" onClick={() => void load()}>
              Check again
            </button>
          </div>
        ) : null}
        {data && data.points.length > 0 ? (
          <>
            <p className="catchup__headline">{data.headline}</p>
            <ul className="catchup__list">
              {data.points.slice(0, 3).map((p, i) => (
                <li key={i}>{p}</li>
              ))}
            </ul>
            <p className="catchup__scope muted">
              Covers {overWords(data.fromOver, data.toOver)} of the {ordinal(data.innings)} innings. {teamName(match, data.battingTeam)} <span className="num">{data.score}</span> at the end of
              over {data.toOver}.
            </p>
          </>
        ) : null}
      </div>

      {data && data.points.length > 0 ? (
        <div className="catchup__more">
          {newer ? <span className="muted catchup__newer">More overs have finished since.</span> : null}
          <button type="button" className={newer ? 'btn btn--primary' : 'btn btn--ghost'} onClick={() => void load()}>
            Refresh
          </button>
        </div>
      ) : null}
    </section>
  );
}
