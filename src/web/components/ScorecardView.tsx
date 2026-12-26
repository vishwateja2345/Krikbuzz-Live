import { useEffect, useState } from 'react';
import type { MatchSummary } from '../../shared/types';
import type { GameState, InningsCard } from '../../shared/scoreboard';
import { cx } from '../lib/cx';
import { extrasText, formatRate, fowText, howOutText, scoreText, teamLabel } from '../lib/format';

function BattingTable({ card, teamName }: { card: InningsCard; teamName: string }) {
  return (
    <div className="scroll-x" tabIndex={0} role="region" aria-label={`${teamName} batting scorecard, scrollable`}>
      <table className="table table--compact scorecard__table">
        <caption className="table__caption">{`${teamName} batting`}</caption>
        <thead>
          <tr>
            <th scope="col">Batter</th>
            {/* Phones show the dismissal under the name instead (scorecard__how-inline); exactly one of the two is displayed. */}
            <th scope="col" className="scorecard__how-col">
              How out
            </th>
            <th scope="col" className="table__num">
              R
            </th>
            <th scope="col" className="table__num">
              B
            </th>
            <th scope="col" className="table__num">
              4s
            </th>
            <th scope="col" className="table__num">
              6s
            </th>
            <th scope="col" className="table__num">
              SR
            </th>
          </tr>
        </thead>
        <tbody>
          {card.batters.map((b) => {
            const atCrease = !b.out && !card.finished;
            const how = howOutText(b);
            return (
              <tr key={b.name} className={cx(atCrease && 'scorecard__live')}>
                <th scope="row">
                  {!card.finished && b.name === card.striker ? `${b.name}*` : b.name}
                  <span className="scorecard__how-inline">{how}</span>
                </th>
                <td className="scorecard__how scorecard__how-col">{how}</td>
                <td className="table__num num">
                  <strong>{b.runs}</strong>
                </td>
                <td className="table__num num">{b.balls}</td>
                <td className="table__num num">{b.fours}</td>
                <td className="table__num num">{b.sixes}</td>
                <td className="table__num num">{formatRate(b.strikeRate)}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function BowlingTable({ card, teamName }: { card: InningsCard; teamName: string }) {
  return (
    <div className="scroll-x" tabIndex={0} role="region" aria-label={`${teamName} bowling scorecard, scrollable`}>
      <table className="table table--compact scorecard__table">
        <caption className="table__caption">{`${teamName} bowling`}</caption>
        <thead>
          <tr>
            <th scope="col">Bowler</th>
            <th scope="col" className="table__num">
              O
            </th>
            <th scope="col" className="table__num">
              M
            </th>
            <th scope="col" className="table__num">
              R
            </th>
            <th scope="col" className="table__num">
              W
            </th>
            <th scope="col" className="table__num">
              Econ
            </th>
          </tr>
        </thead>
        <tbody>
          {card.bowlers.map((b) => (
            <tr key={b.name} className={cx(!card.finished && b.name === card.bowler && 'scorecard__live')}>
              <th scope="row">{b.name}</th>
              <td className="table__num num">{b.overs}</td>
              <td className="table__num num">{b.maidens}</td>
              <td className="table__num num">{b.runs}</td>
              <td className="table__num num">
                <strong>{b.wickets}</strong>
              </td>
              <td className="table__num num">{formatRate(b.economy)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** Full scorecard of the selected innings; follows the live innings until the viewer picks one. */
export function ScorecardView({ game, match }: { game: GameState; match: MatchSummary | null }) {
  const [picked, setPicked] = useState<number | null>(null);
  useEffect(() => setPicked(null), [game.game]);

  if (game.innings.length === 0) {
    return (
      <div className="empty">
        <p>The scorecard appears with the first ball</p>
      </div>
    );
  }
  const card = game.innings.find((i) => i.innings === picked) ?? game.current ?? game.innings[game.innings.length - 1]!;
  const teamName = teamLabel(match, card.battingTeam).name;
  const bowlingName = teamLabel(match, card.bowlingTeam).name;
  return (
    <div className="stack scorecard">
      {game.innings.length > 1 && (
        <div className="segmented" role="group" aria-label="Choose innings">
          {game.innings.map((c) => (
            <button key={c.innings} type="button" className="segmented__btn" aria-pressed={c.innings === card.innings} onClick={() => setPicked(c.innings)}>
              {`${c.battingTeam} ${scoreText(c.runs, c.wickets)}`}
            </button>
          ))}
        </div>
      )}
      <section className="card stack" aria-label={`${teamName} innings`}>
        <BattingTable card={card} teamName={teamName} />
        <div className="stack stack--sm scorecard__summary">
          <p className="scorecard__line">{extrasText(card.extras)}</p>
          <p className="scorecard__line">
            <strong>Total</strong> <span className="num">{`${scoreText(card.runs, card.wickets)} (${card.overs} overs)`}</span>
            <span className="muted num">{` - RR ${formatRate(card.runRate)}`}</span>
          </p>
          {card.yetToBat.length > 0 && (
            <p className="scorecard__line">
              <strong>Yet to bat:</strong> {card.yetToBat.join(', ')}
            </p>
          )}
          {card.fow.length > 0 && (
            <p className="scorecard__line">
              <strong>Fall of wickets:</strong> {card.fow.map(fowText).join(', ')}
            </p>
          )}
        </div>
      </section>
      <section className="card" aria-label={`${bowlingName} bowling`}>
        <BowlingTable card={card} teamName={bowlingName} />
      </section>
    </div>
  );
}
