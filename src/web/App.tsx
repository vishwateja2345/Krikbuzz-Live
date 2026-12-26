import { useCallback, useEffect, useRef, useState, type MouseEvent } from 'react';
import { Announcer } from './components/Announcer';
import { BottomNav } from './components/BottomNav';
import { FeedSkeleton } from './components/BallFeed';
import { ErrorState } from './components/ErrorState';
import { Header } from './components/Header';
import { Scoreboard, ScoreboardSkeleton, ScoreSummary } from './components/Scoreboard';
import { focusScreen, renderScreen } from './components/Screens';
import { StaleBanner } from './components/StaleBanner';
import { Tabs, type SelectSource } from './components/Tabs';
import { ToastViewport, useBallToasts } from './components/Toasts';
import { cx } from './lib/cx';
import { documentTitle } from './lib/format';
import { DESKTOP_QUERY, useMediaQuery } from './lib/useMediaQuery';
import { useDocumentTitle } from './lib/useDocumentTitle';
import { useLive } from './live/context';
import { MAIN_SCREENS, SIDE_SCREENS, screenFromSearch, useScreens, type ScreenId } from './state/screens';

export default function App() {
  const live = useLive();
  const wide = useMediaQuery(DESKTOP_QUERY);
  const { active, main, side, select } = useScreens(screenFromSearch(window.location.search));
  const mainRef = useRef<HTMLElement>(null);
  const [focusRequest, setFocusRequest] = useState<{ id: ScreenId; n: number } | null>(null);

  useBallToasts();
  useDocumentTitle(documentTitle(live.game));

  // A new request every time, so re-selecting the current section still moves focus to its heading.
  useEffect(() => {
    if (focusRequest) focusScreen(focusRequest.id);
  }, [focusRequest]);

  const choose = useCallback(
    (id: ScreenId, source: SelectSource = 'click') => {
      select(id);
      if (source === 'click') setFocusRequest((r) => ({ id, n: (r?.n ?? 0) + 1 }));
    },
    [select],
  );

  const skipToMain = (e: MouseEvent<HTMLAnchorElement>) => {
    e.preventDefault();
    mainRef.current?.focus();
  };

  const { match, game, balls } = live;
  const lastBall = balls[balls.length - 1];
  const loaded = match !== null;

  return (
    <>
      <a className="skip-link" href="#main" onClick={skipToMain}>
        Skip to main content
      </a>
      <Header connection={live.connection} viewers={live.viewers} />
      <StaleBanner stale={live.stale} updatedAt={live.updatedAt} connection={live.connection} />
      <div className={cx('layout', loaded && wide && 'layout--wide')}>
        <main id="main" ref={mainRef} tabIndex={-1} className="layout__main">
          {!loaded ? (
            live.error ? (
              <ErrorState message={live.error} onRetry={() => void live.refresh()} />
            ) : (
              <div className="stack" aria-busy="true">
                <ScoreboardSkeleton />
                <div className="card">
                  <FeedSkeleton />
                </div>
              </div>
            )
          ) : wide ? (
            <>
              <Scoreboard match={match} game={game} lastBall={lastBall} />
              <Tabs label="Match views" idPrefix="main" tabs={MAIN_SCREENS} selected={main} onSelect={choose}>
                {renderScreen(main, { showSituation: false })}
              </Tabs>
            </>
          ) : (
            <>
              <div className="sticky-score">
                <ScoreSummary match={match} game={game} lastBall={lastBall} compact />
              </div>
              {renderScreen(active, { showSituation: true })}
            </>
          )}
        </main>
        {loaded && wide && (
          <aside className="layout__side" aria-label="Fan zone">
            <Tabs label="Fan zone" idPrefix="side" tabs={SIDE_SCREENS} selected={side} onSelect={choose}>
              {renderScreen(side, { showSituation: false })}
            </Tabs>
          </aside>
        )}
      </div>
      {loaded && !wide && <BottomNav active={active} onSelect={choose} />}
      <ToastViewport />
      <Announcer />
    </>
  );
}
