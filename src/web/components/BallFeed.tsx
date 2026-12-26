import { memo, useMemo, useState } from 'react';
import type { Ball } from '../../shared/types';
import { ballNotation, chipOf, describeOutcome, surname } from '../../shared/cricket';
import { cx } from '../lib/cx';
import {
  FEED_FILTERS,
  buildFilteredRows,
  countFeed,
  emptyFilterText,
  inningsRowText,
  overRowText,
  type FeedFilter,
  type FeedRow,
} from '../lib/feed';
import { BallChip } from './BallChip';
import '../styles/feed.css';

const SHORT_OUTCOME = 16;

/** Rows rendered at once; "Show earlier" reveals this many more. */
export const FEED_PAGE = 120;

const BallRow = memo(function BallRow({ ball }: { ball: Ball }) {
  const outcome = describeOutcome(ball);
  return (
    <li
      data-seq={ball.seq}
      className={cx('feed__row', ball.wicket && 'feed__row--wicket', ball.isSix && 'feed__row--six', ball.isFour && 'feed__row--four')}
    >
      <span className="feed__over num">{ballNotation(ball)}</span>
      <BallChip chip={chipOf(ball)} />
      <div className="feed__body">
        <p className="feed__title">
          <span className="feed__names">{`${surname(ball.bowler)} to ${surname(ball.batter)}`}</span>
          {', '}
          <strong className={cx('feed__outcome', outcome.length <= SHORT_OUTCOME && 'feed__outcome--short')}>{outcome}</strong>
          {ball.freeHit && <span className="badge badge--warn feed__tag">FREE HIT</span>}
        </p>
        {ball.commentary && (
          <p className="feed__comment">
            {ball.commentarySource === 'llm' && (
              <span className="badge badge--accent feed__ai" role="img" aria-label="AI generated commentary">
                AI
              </span>
            )}
            {ball.commentary}
          </p>
        )}
      </div>
    </li>
  );
});

function SummaryRow({ row }: { row: Exclude<FeedRow, { kind: 'ball' }> }) {
  const text = row.kind === 'over' ? overRowText(row) : row.kind === 'innings' ? inningsRowText(row) : `Match complete - ${row.text}`;
  return (
    <li className={cx('feed__row', 'feed__row--summary', row.kind === 'result' && 'feed__row--result')}>
      <p className="feed__summary">{text}</p>
    </li>
  );
}

/** Ball-by-ball feed, newest first, with over / innings / result summary rows. */
export function BallFeed({ balls, pageSize = FEED_PAGE }: { balls: readonly Ball[]; pageSize?: number }) {
  const [filter, setFilter] = useState<FeedFilter>('all');
  const [limit, setLimit] = useState(pageSize);
  const counts = useMemo(() => countFeed(balls), [balls]);
  const rows = useMemo(() => buildFilteredRows(balls, filter), [balls, filter]);
  if (balls.length === 0) {
    return (
      <div className="empty feed__empty">
        <p>Waiting for the first ball</p>
      </div>
    );
  }
  const choose = (next: FeedFilter) => {
    setFilter(next);
    setLimit(pageSize);
  };
  const shown = rows.slice(0, limit);
  const hidden = rows.length - shown.length;
  return (
    <div className="feed">
      <div className="feed__filters" role="group" aria-label="Filter balls">
        {FEED_FILTERS.map((f) => (
          <button
            key={f.id}
            type="button"
            className="feed__filter"
            aria-pressed={filter === f.id}
            onClick={() => choose(f.id)}
          >
            {f.label} <span className="num feed__count">{counts[f.id]}</span>
          </button>
        ))}
      </div>
      {rows.length === 0 && filter !== 'all' && (
        <div className="empty feed__empty" role="status">
          <p>{emptyFilterText(filter)}</p>
        </div>
      )}
      <ol className="list feed__list" aria-label="Ball by ball, newest first" hidden={rows.length === 0}>
        {shown.map((row) => (row.kind === 'ball' ? <BallRow key={row.key} ball={row.ball} /> : <SummaryRow key={row.key} row={row} />))}
      </ol>
      {hidden > 0 && (
        <button type="button" className="btn btn--secondary feed__more" onClick={() => setLimit((l) => l + pageSize)}>
          Show earlier <span className="muted num">({hidden})</span>
        </button>
      )}
    </div>
  );
}

export function FeedSkeleton({ rows = 5 }: { rows?: number }) {
  return (
    <div className="feed" aria-hidden="true">
      {Array.from({ length: rows }, (_, i) => (
        <div key={i} className="skeleton skeleton--row" />
      ))}
    </div>
  );
}
