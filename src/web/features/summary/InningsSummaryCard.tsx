import { useEffect, useId, useRef, useState } from 'react';
import type { InningsSummaryDTO } from '../../../shared/types';
import { api } from '../../client/http';
import { useLive } from '../../live/context';
import { CloseIcon } from '../shared/icons';
import { ordinal, teamName } from '../shared/format';
import { useResource } from '../shared/useResource';
import { useServerEvents } from '../shared/useServerEvents';
import './summary.css';

const keyOf = (s: InningsSummaryDTO) => `${s.game}:${s.innings}:${s.ts}`;

function newest(list: InningsSummaryDTO[]): InningsSummaryDTO | null {
  let best: InningsSummaryDTO | null = null;
  for (const s of list) if (!best || s.innings > best.innings || (s.innings === best.innings && s.ts > best.ts)) best = s;
  return best;
}

export default function InningsSummaryCard() {
  const { matchId, game, match } = useLive();
  const gameNo = game.game;
  const headingId = useId();
  const stored = useResource<{ summaries: InningsSummaryDTO[] }>(gameNo > 0 ? `${matchId}:${gameNo}` : null, (signal) =>
    api<{ summaries: InningsSummaryDTO[] }>(`/api/matches/${matchId}/summaries?game=${gameNo}`, { signal }),
  );
  const [live, setLive] = useState<InningsSummaryDTO[]>([]);
  const [dismissed, setDismissed] = useState<string | null>(null);
  const seen = useRef(new Set<string>());

  useEffect(() => {
    for (const s of stored.data?.summaries ?? []) seen.current.add(keyOf(s));
  }, [stored.data]);

  // The global Announcer already speaks every innings summary, so the card has no live region of its own.
  useServerEvents((event) => {
    if (event.type !== 'innings_summary' || event.matchId !== matchId) return;
    const s = event.summary;
    if (seen.current.has(keyOf(s))) return;
    seen.current.add(keyOf(s));
    setLive((prev) => [...prev.filter((p) => !(p.game === s.game && p.innings === s.innings)), s]);
  });

  const summary = newest([...(stored.data?.summaries ?? []), ...live].filter((s) => s.game === gameNo));
  if (!summary || dismissed === keyOf(summary)) return null;

  const ai = summary.source === 'llm';

  return (
    <section className="card summary" aria-labelledby={headingId}>
      <div className="summary__top">
        <h3 id={headingId} className="card__title summary__title">
          Innings summary
        </h3>
        <span className={ai ? 'badge badge--accent' : 'badge badge--info'}>{ai ? 'AI summary' : 'Auto summary'}</span>
        <button type="button" className="btn btn--ghost btn--sm summary__dismiss" aria-label="Dismiss innings summary" onClick={() => setDismissed(keyOf(summary))}>
          <CloseIcon />
        </button>
      </div>
      <p className="summary__headline">{summary.headline}</p>
      <p className="summary__score muted">
        {ordinal(summary.innings)} innings: {teamName(match, summary.battingTeam)} <span className="num">{summary.score}</span>
      </p>
      <ul className="summary__list">
        {summary.highlights.slice(0, 3).map((h, i) => (
          <li key={i}>{h}</li>
        ))}
      </ul>
    </section>
  );
}
