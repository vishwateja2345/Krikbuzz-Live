import { useState } from 'react';
import type { MatchSummary } from '../../shared/types';
import type { GameState } from '../../shared/scoreboard';
import { scoreText, targetLine, teamLabel } from '../lib/format';
import { toasts } from '../state/toasts';
import '../styles/share.css';

/** One or two lines built only from the stored innings: scores, then the result or the chase. Null before a ball is bowled. */
export function shareScoreText(match: MatchSummary | null, game: GameState): string | null {
  if (game.innings.length === 0) return null;
  const scores = game.innings
    .map((i) => `${teamLabel(match, i.battingTeam).name} ${scoreText(i.runs, i.wickets)} (${i.overs} ov)`)
    .join(', ');
  const second = game.status === 'completed' ? game.result : targetLine(game.chase);
  return second ? `${scores}\n${second}` : scores;
}

type Outcome = 'idle' | 'manual';

/** Shares the score through the system share sheet, else the clipboard, else a text field to copy by hand. */
export function ShareScore({ match, game }: { match: MatchSummary | null; game: GameState }) {
  const [outcome, setOutcome] = useState<Outcome>('idle');
  const score = shareScoreText(match, game);
  if (!score) return null;
  // Only include the public match id. Avoid copying unrelated query parameters.
  const origin = window.location.origin;
  const url = match && match.id !== 'demo' ? `${origin}/?match=${encodeURIComponent(match.id)}` : origin;
  const full = `${score}\n${url}`;

  const share = async () => {
    if (typeof navigator.share === 'function') {
      try {
        await navigator.share({ text: score, url });
        setOutcome('idle');
        return;
      } catch (err) {
        if (err instanceof DOMException && err.name === 'AbortError') return;
      }
    }
    try {
      await navigator.clipboard.writeText(full);
      setOutcome('idle');
      toasts.push({ kind: 'success', text: 'Score copied to the clipboard', key: 'share-score' });
    } catch {
      setOutcome('manual');
    }
  };

  return (
    <div className="share">
      <button type="button" className="btn btn--ghost share__btn" onClick={() => void share()}>
        Share score
      </button>
      {outcome === 'manual' && (
        <label className="share__manual">
          <span className="muted">Copy this text to share</span>
          <textarea
            className="share__field"
            readOnly
            rows={3}
            value={full}
            onFocus={(e) => e.currentTarget.select()}
          />
        </label>
      )}
    </div>
  );
}
