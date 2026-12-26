import { useEffect, useId, useRef, useState } from 'react';
import type { InningsSummaryDTO } from '../../../shared/types';
import { api } from '../../api/http';
import { useLive } from '../../live/context';
import { CloseIcon } from '../shared/icons';
import { ordinal, teamName } from '../shared/format';
import { LiveRegion } from '../shared/PanelStates';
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
  const [queued, setQueued] = useState('');
  const [announcement, setAnnouncement] = useState('');
  const seen = useRef(new Set<string>());

  useEffect(() => {
    for (const s of stored.data?.summaries ?? []) seen.current.add(keyOf(s));
  }, [stored.data]);

  useServerEvents((event) => {
    if (event.type !== 'innings_summary' || event.matchId !== matchId) return;
    const s = event.summary;
    if (seen.current.has(keyOf(s))) return;
    seen.current.add(keyOf(s));
    setLive((prev) => [...prev.filter((p) => !(p.game === s.game && p.innings === s.innings)), s]);
    setQueued(`New ${ordinal(s.innings)} innings summary: ${s.headline}`);
  });

  // The live region must exist before its text changes, or screen readers skip the announcement.
  useEffect(() => {
    if (!queued) return;
    const id = setTimeout(() => {
      setAnnouncement(queued);
      setQueued('');
    }, 50);
    return () => clearTimeout(id);
  }, [queued]);

  const summary = newest([...(stored.data?.summaries ?? []), ...live].filter((s) => s.game === gameNo));
  if (!summary || dismissed === keyOf(summary)) return null;

  const ai = summary.source === 'llm';

  return (
    <section className="card summary" aria-labelledby={headingId}>
      <div className="summary__top">
        <h2 id={headingId} className="card__title summary__title">
          Innings summary
        </h2>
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
      <LiveRegion message={announcement} />
    </section>
  );
}
