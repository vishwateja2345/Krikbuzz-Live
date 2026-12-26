import type { ReactNode } from 'react';
import AskPanel from '../features/ask/AskPanel';
import ChatPanel from '../features/chat/ChatPanel';
import LeaderboardPanel from '../features/leaderboard/LeaderboardPanel';
import PredictPanel from '../features/predict/PredictPanel';
import InningsSummaryCard from '../features/summary/InningsSummaryCard';
import { useLive } from '../live/context';
import type { ScreenId } from '../state/screens';
import { BallFeed } from './BallFeed';
import { MatchSituation } from './Scoreboard';
import { ScorecardView } from './ScorecardView';

export const headingId = (screen: ScreenId) => `heading-${screen}`;

const TITLES: Partial<Record<ScreenId, string>> = {
  live: 'Live feed',
  scorecard: 'Scorecard',
};

/**
 * Opens a section: moves focus to its first heading (the panels bring their own), or to the section itself.
 * Called after the section has rendered.
 */
export function focusScreen(id: ScreenId): void {
  const root = document.querySelector<HTMLElement>(`[data-screen="${id}"]`);
  if (!root) return;
  const target = root.querySelector<HTMLElement>('h1, h2, h3, h4') ?? root;
  if (!target.hasAttribute('tabindex')) target.setAttribute('tabindex', '-1');
  target.focus();
}

/** Live and Scorecard get a hidden heading of their own; the fan-zone panels already start with a visible one. */
function Screen({ id, children }: { id: ScreenId; children: ReactNode }) {
  const title = TITLES[id];
  if (!title) {
    return (
      <div className="screen stack" data-screen={id} tabIndex={-1}>
        {children}
      </div>
    );
  }
  return (
    <section className="screen stack" data-screen={id} tabIndex={-1} aria-labelledby={headingId(id)}>
      <h2 id={headingId(id)} tabIndex={-1} className="sr-only">
        {title}
      </h2>
      {children}
    </section>
  );
}

/** `showSituation`: phones keep the crease / bowler card in the feed because the pinned bar only holds the score. */
export function LiveScreen({ showSituation }: { showSituation: boolean }) {
  const { balls, game } = useLive();
  return (
    <Screen id="live">
      <InningsSummaryCard />
      {showSituation && <MatchSituation game={game} />}
      <section className="card" aria-labelledby="feed-title">
        <h3 id="feed-title" className="card__title">
          Ball by ball
        </h3>
        <BallFeed balls={balls} />
      </section>
    </Screen>
  );
}

export function ScorecardScreen() {
  const { game, match } = useLive();
  return (
    <Screen id="scorecard">
      <ScorecardView game={game} match={match} />
    </Screen>
  );
}

export function PredictScreen() {
  return (
    <Screen id="predict">
      <PredictPanel />
      <LeaderboardPanel />
    </Screen>
  );
}

export function ChatScreen() {
  return (
    <Screen id="chat">
      <ChatPanel />
    </Screen>
  );
}

export function AskScreen() {
  return (
    <Screen id="ask">
      <AskPanel />
    </Screen>
  );
}

export function renderScreen(id: ScreenId, opts: { showSituation: boolean }): ReactNode {
  switch (id) {
    case 'live':
      return <LiveScreen showSituation={opts.showSituation} />;
    case 'scorecard':
      return <ScorecardScreen />;
    case 'predict':
      return <PredictScreen />;
    case 'chat':
      return <ChatScreen />;
    case 'ask':
      return <AskScreen />;
  }
}
