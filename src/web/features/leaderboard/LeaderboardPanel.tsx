import { useId } from 'react';
import type { LeaderboardEntry } from '../../../shared/types';
import { api } from '../../client/http';
import { useAuth } from '../../auth/context';
import { useLive } from '../../live/context';
import { PanelEmpty, PanelError, PanelLoading } from '../shared/PanelStates';
import { useResource } from '../shared/useResource';
import { useServerEvents } from '../shared/useServerEvents';
import './leaderboard.css';

const LIMIT = 20;

interface LeaderboardResponse {
  leaderboard: LeaderboardEntry[];
  me: LeaderboardEntry | null;
}

function Row({ entry, isMe }: { entry: LeaderboardEntry; isMe: boolean }) {
  return (
    <tr className={isMe ? 'lb__row lb__row--me' : 'lb__row'} aria-current={isMe ? 'true' : undefined}>
      <td className="table__num lb__rank num">{entry.rank}</td>
      <td>
        <div className="lb__fan">
          <span className="lb__name" title={entry.name}>
            {entry.name}
          </span>
          {isMe ? <span className="badge badge--accent lb__you">You</span> : null}
        </div>
        <span className="lb__sub muted">{`${entry.correct} exact, ${entry.near} near`}</span>
      </td>
      <td className="table__num num lb__points">{entry.points}</td>
      <td className="table__num num lb__col-extra">{entry.correct}</td>
      <td className="table__num num lb__col-extra">{entry.near}</td>
    </tr>
  );
}

export default function LeaderboardPanel() {
  const { matchId } = useLive();
  const { user } = useAuth();
  const headingId = useId();
  const board = useResource<LeaderboardResponse>(`${matchId}:${user?.id ?? 'anon'}`, (signal) =>
    api<LeaderboardResponse>(`/api/matches/${matchId}/leaderboard?limit=${LIMIT}`, { signal }),
  );

  useServerEvents((event) => {
    if (event.matchId !== matchId) return;
    if (event.type === 'leaderboard') {
      board.update((prev) => ({ leaderboard: event.leaderboard.slice(0, LIMIT), me: prev?.me ?? null }));
    } else if (event.type === 'over' && user) {
      board.reload();
    }
  });

  const rows = board.data?.leaderboard ?? [];
  const me = user ? (rows.find((r) => r.userId === user.id) ?? board.data?.me ?? null) : null;
  const pinned = me && !rows.some((r) => r.userId === me.userId) ? me : null;
  const shown = rows.length + (pinned ? 1 : 0);

  return (
    <section className="card lb" aria-labelledby={headingId}>
      <h2 id={headingId} className="card__title">
        Leaderboard
      </h2>
      {board.loading ? (
        <PanelLoading rows={5} label="Loading leaderboard" />
      ) : board.error && !board.data ? (
        <PanelError message={board.error} onRetry={board.reload} />
      ) : rows.length === 0 && !pinned ? (
        <PanelEmpty title="No predictions have been scored yet" hint="Predict the next over and check back when it ends." />
      ) : (
        <>
          <div className="scroll-x">
            <table className="table table--compact lb__table">
              <caption className="sr-only">
                {`Prediction leaderboard, ${shown === 1 ? '1 fan' : `top ${shown} fans`}${me ? '. Your row is highlighted.' : ''}`}
              </caption>
              <thead>
                <tr>
                  <th scope="col" className="table__num">
                    Rank
                  </th>
                  <th scope="col">Fan</th>
                  <th scope="col" className="table__num">
                    Points
                  </th>
                  <th scope="col" className="table__num lb__col-extra">
                    Exact
                  </th>
                  <th scope="col" className="table__num lb__col-extra">
                    Near
                  </th>
                </tr>
              </thead>
              <tbody>
                {rows.map((entry) => (
                  <Row key={entry.userId} entry={entry} isMe={entry.userId === me?.userId} />
                ))}
              </tbody>
              {pinned ? (
                <tbody className="lb__pinned">
                  <Row entry={pinned} isMe />
                </tbody>
              ) : null}
            </table>
          </div>
          {user && !me ? <p className="muted lb__note">You are not on the board yet. Predict an over to get started.</p> : null}
          <p className="muted lb__note">Points are added after each over is scored.</p>
        </>
      )}
    </section>
  );
}
