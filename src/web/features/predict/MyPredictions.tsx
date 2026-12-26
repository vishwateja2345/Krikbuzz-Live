import { useState } from 'react';
import type { UserDTO } from '../../../shared/types';
import { ordinal } from '../shared/format';
import { PanelEmpty, PanelError, PanelLoading } from '../shared/PanelStates';
import type { Resource } from '../shared/useResource';
import { predictionChip, type ChipTone, type MineResponse } from './predictModel';

const COLLAPSED_COUNT = 5;
const TONE_CLASS: Record<ChipTone, string> = {
  pending: 'badge',
  exact: 'badge badge--accent',
  near: 'badge badge--info',
  miss: 'badge',
  void: 'badge badge--warn',
};

interface MyPredictionsProps {
  user: UserDTO | null;
  mine: Resource<MineResponse>;
  currentGame: number;
  /** An over is open above, so the empty state can point at it. */
  canPredict?: boolean;
  onSignIn(): void;
}

export function MyPredictions({ user, mine, currentGame, canPredict = true, onSignIn }: MyPredictionsProps) {
  const [showAll, setShowAll] = useState(false);
  const predictions = mine.data?.predictions ?? [];
  const rank = mine.data?.rank ?? null;
  const visible = showAll ? predictions : predictions.slice(0, COLLAPSED_COUNT);

  let body;
  if (!user) {
    body = (
      <div className="predict__signin">
        <p className="muted">Sign in to see your predictions, points and rank.</p>
        <button type="button" className="btn btn--secondary btn--sm" onClick={onSignIn}>
          Sign in
        </button>
      </div>
    );
  } else if (mine.loading) {
    body = <PanelLoading rows={3} label="Loading your predictions" />;
  } else if (mine.error && !mine.data) {
    body = <PanelError message={mine.error} onRetry={mine.reload} />;
  } else {
    body = (
      <>
        <dl className="predict__stats">
          <div className="predict__stat">
            <dt>Points</dt>
            <dd className="num">{rank?.points ?? 0}</dd>
          </div>
          <div className="predict__stat">
            <dt>Rank</dt>
            <dd className="num">{rank ? `#${rank.rank}` : 'Unranked'}</dd>
          </div>
          <div className="predict__stat">
            <dt>Exact</dt>
            <dd className="num">{rank?.correct ?? 0}</dd>
          </div>
          <div className="predict__stat">
            <dt>Near</dt>
            <dd className="num">{rank?.near ?? 0}</dd>
          </div>
        </dl>
        {predictions.length === 0 ? (
          <PanelEmpty title="No predictions yet" hint={canPredict ? 'Pick a range above and lock it in.' : 'Your picks will show up here.'} />
        ) : (
          <>
            <ul className="list predict__list">
              {visible.map((p) => {
                const chip = predictionChip(p);
                return (
                  <li key={p.id} className="predict__item">
                    <span className="predict__item-over">
                      {`Over ${p.over + 1}`}
                      <span className="muted">{` ${ordinal(p.innings)} inn.${p.game !== currentGame ? ' (earlier game)' : ''}`}</span>
                    </span>
                    <span className="predict__item-pick">
                      <span className="sr-only">predicted </span>
                      <span className="num">{p.bucket}</span>
                    </span>
                    {p.status === 'scored' && p.actualRuns !== null ? <span className="muted predict__item-actual">{`made ${p.actualRuns}`}</span> : null}
                    <span className={TONE_CLASS[chip.tone]}>
                      {chip.text}
                      {chip.suffix ? <span className="sr-only">{chip.suffix}</span> : null}
                    </span>
                  </li>
                );
              })}
            </ul>
            {predictions.length > COLLAPSED_COUNT ? (
              <button type="button" className="btn btn--ghost btn--sm predict__more" aria-expanded={showAll} onClick={() => setShowAll((s) => !s)}>
                {showAll ? 'Show fewer' : `Show all ${predictions.length}`}
              </button>
            ) : null}
          </>
        )}
      </>
    );
  }

  return (
    <div className="predict__mine">
      <h3 className="predict__subtitle">My predictions</h3>
      {body}
    </div>
  );
}
