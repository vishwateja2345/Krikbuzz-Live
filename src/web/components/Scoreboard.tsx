import type { CSSProperties } from 'react';
import type { Ball, MatchSummary, TeamInfo } from '../../shared/types';
import type { BatterLine, GameState, InningsCard } from '../../shared/scoreboard';
import { cx } from '../lib/cx';
import { bowlerFigures, formatRate, inningsLabel, pluralize, runsBalls, scoreText, targetLine, teamLabel } from '../lib/format';
import { currentOver, findBatter, findBowler, lastWicket, nextIsFreeHit } from '../lib/situation';
import { OverChart } from './OverChart';
import { BallChip } from './BallChip';
import { MomentLayer } from './MomentLayer';
import { RollingScore } from './RollingScore';
import { ShareScore } from './ShareScore';

export interface ScoreProps {
  match: MatchSummary | null;
  game: GameState;
  /** Latest delivery: needed for the free-hit badge. */
  lastBall?: Ball;
}

interface TeamRow {
  team: TeamInfo;
  card: InningsCard | undefined;
  batting: boolean;
}

/** Both teams, in batting order once the game has started. */
export function teamRows(match: MatchSummary | null, game: GameState): TeamRow[] {
  const known = match ? [match.teams.home, match.teams.away] : [];
  const order = [...game.teams];
  for (const t of known) if (!order.includes(t.code)) order.push(t.code);
  const batting = game.status === 'completed' ? null : (game.current?.battingTeam ?? null);
  return order.slice(0, 2).map((code) => ({
    team: known.find((t) => t.code === code) ?? teamLabel(match, code),
    card: game.innings.find((i) => i.battingTeam === code),
    batting: code === batting,
  }));
}

function statusLabel(game: GameState): string {
  if (game.status === 'completed') return 'Match complete';
  const c = game.current;
  if (!c) return 'Not started';
  return c.finished ? 'Innings break' : inningsLabel(c.innings);
}

/** The line under the scores: result, target / chase, or who is batting first. */
function infoLine(match: MatchSummary | null, game: GameState): string {
  if (game.status === 'completed' && game.result) return game.result;
  const c = game.current;
  if (!c) return match?.status === 'upcoming' ? 'Match yet to start' : 'Waiting for the first ball';
  if (c.finished && c.innings === 1) {
    return `Innings break - ${teamLabel(match, c.bowlingTeam).name} need ${c.runs + 1} to win`;
  }
  const chase = targetLine(game.chase);
  if (chase) return chase;
  return `${teamLabel(match, c.battingTeam).name} batting first`;
}

/** Teams, big score, overs, run rate, chase maths and result: the part that stays pinned on phones. */
export function ScoreSummary({ match, game, lastBall, compact }: ScoreProps & { compact?: boolean }) {
  const completed = game.status === 'completed';
  const freeHit = !completed && nextIsFreeHit(lastBall);
  const rows = teamRows(match, game);
  return (
    <section className={cx('score', compact && 'score--compact', completed && 'score--done')} aria-labelledby="scoreboard-title">
      <h2 id="scoreboard-title" className="sr-only">
        Scoreboard
      </h2>
      <MomentLayer />
      <div className="score__meta">
        <span className="badge">{statusLabel(game)}</span>
        {freeHit && <span className="badge badge--warn score__freehit">FREE HIT</span>}
        {match && <span className="score__title muted">{match.title}</span>}
        {!compact && <ShareScore match={match} game={game} />}
      </div>
      <ul className="list score__teams">
        {rows.map(({ team, card, batting }) => (
          <li
            key={team.code}
            className={cx('score__team', batting && 'score__team--batting')}
            style={{ '--team-color': team.color || undefined } as CSSProperties}
          >
            <svg className="score__accent" aria-hidden="true" viewBox="0 0 36 40">
              <path fill="currentColor" d="M2 4 18 0l16 4v15q0 12-16 21Q2 31 2 19Z" />
              <path fill="none" stroke="#081311" strokeWidth="3" d="m5 12 13 7 13-7M6 20l12 7 12-7" />
              <path fill="#fff" opacity=".25" d="M18 0v40Q2 31 2 19V4Z" />
            </svg>
            <span className="score__id">
              <span className="score__code" aria-hidden="true">
                {team.code}
              </span>
              <span className="score__name">{team.name}</span>
              {batting && <span className="sr-only"> (batting)</span>}
            </span>
            {card ? (
              <span className="score__figures">
                <RollingScore className="score__runs" value={scoreText(card.runs, card.wickets)} />
                <span className="score__overs num">({card.overs})</span>
                {batting && <span className="score__rate muted num">RR {formatRate(card.runRate)}</span>}
              </span>
            ) : (
              <span className="score__figures muted">Yet to bat</span>
            )}
          </li>
        ))}
      </ul>
      <p className={cx('score__line', completed && 'score__line--result')}>{infoLine(match, game)}</p>
      {completed && match?.mode === 'auto' && (
        <p className="score__next" role="status">
          <span className="score__pulse" aria-hidden="true" />
          Next game starting
        </p>
      )}
    </section>
  );
}

function BatterRow({ batter, onStrike }: { batter: BatterLine | undefined; onStrike?: boolean }) {
  if (!batter) {
    return (
      <tr className="situation__empty">
        <th scope="row" className="muted">
          -
        </th>
        <td className="table__num muted" colSpan={4}>
          -
        </td>
      </tr>
    );
  }
  return (
    <tr className={cx(onStrike && 'situation__striker')}>
      <th scope="row" title={batter.name}>
        {onStrike ? `${batter.name}*` : batter.name}
        {onStrike && <span className="sr-only"> (on strike)</span>}
      </th>
      <td className="table__num num">{runsBalls(batter)}</td>
      <td className="table__num num">{batter.fours}</td>
      <td className="table__num num">{batter.sixes}</td>
      <td className="table__num num">{formatRate(batter.strikeRate)}</td>
    </tr>
  );
}

/** At the crease, bowler figures, this over, partnership and last wicket. */
export function MatchSituation({ game, embedded }: Pick<ScoreProps, 'game'> & { embedded?: boolean }) {
  const card = game.current;
  if (!card) {
    return (
      <section className={cx('situation', !embedded && 'card')} aria-label="Match situation">
        <p className="muted situation__idle">Batters and bowler appear with the first ball.</p>
      </section>
    );
  }
  const striker = findBatter(card, card.striker);
  const nonStriker = findBatter(card, card.nonStriker);
  const bowler = findBowler(card, card.bowler);
  const over = currentOver(card);
  const wicket = lastWicket(card);
  const out = wicket ? card.batters.find((b) => b.name === wicket.player) : undefined;
  return (
    <section className={cx('situation', !embedded && 'card')} aria-label="Match situation">
      {/* Nobody is at the crease once the match has ended: a table of dashes would only be noise. */}
      {(striker || nonStriker) && (
        <table className="table table--compact situation__crease">
          <caption className="table__caption">At the crease</caption>
          <colgroup>
            <col />
            <col className="situation__col-rb" />
            <col className="situation__col-n" />
            <col className="situation__col-n" />
            <col className="situation__col-sr" />
          </colgroup>
          <thead>
            <tr>
              <th scope="col">
                <span className="sr-only">Batter</span>
              </th>
              <th scope="col" className="table__num">
                R (B)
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
            <BatterRow batter={striker} onStrike />
            <BatterRow batter={nonStriker} />
          </tbody>
        </table>
      )}
      <dl className="situation__facts">
        <div className="situation__fact situation__fact--bowler">
          <dt>
            Bowler <span className="situation__legend">O-M-R-W</span>
          </dt>
          <dd className="situation__bowler">
            {bowler ? (
              <>
                <strong className="situation__name" title={bowler.name}>
                  {bowler.name}
                </strong>
                <span className="situation__figures num">{bowlerFigures(bowler)}</span>
              </>
            ) : (
              '-'
            )}
          </dd>
        </div>
        <div className="situation__fact situation__fact--over">
          <dt>{over?.closed ? 'Last over' : 'This over'}</dt>
          {over ? (
            <>
              <dd className="situation__total num">{pluralize(over.runs, 'run')}</dd>
              <dd className="situation__balls">
                <ol className="list situation__chips">
                  {over.balls.map((c) => (
                    <li key={c.seq}>
                      <BallChip chip={c} />
                    </li>
                  ))}
                </ol>
              </dd>
            </>
          ) : (
            <>
              <dd className="situation__total">-</dd>
              <dd className="situation__balls" />
            </>
          )}
        </div>
        <div className="situation__fact">
          <dt>Partnership</dt>
          <dd className="num">{card.partnership.balls > 0 || card.partnership.runs > 0 ? `${card.partnership.runs} (${card.partnership.balls})` : '-'}</dd>
        </div>
        <div className="situation__fact">
          <dt>Last wicket</dt>
          <dd className="situation__wicket">
            {wicket ? (
              <>
                <span className="situation__name">{`${wicket.player}${out ? ` ${runsBalls(out)}` : ''}`}</span>
                <span className="muted num">{`${scoreText(wicket.runs, wicket.wicket)} at ${wicket.over} ov`}</span>
              </>
            ) : (
              '-'
            )}
          </dd>
        </div>
      </dl>
      <OverChart key={`${game.game}-${card.innings}`} overs={card.overLines} />
    </section>
  );
}

/** Teams, score and the match situation in one card (desktop). */
export function Scoreboard(props: ScoreProps) {
  return (
    <div className="card scoreboard">
      <ScoreSummary {...props} />
      <MatchSituation game={props.game} embedded />
    </div>
  );
}

export function ScoreboardSkeleton() {
  return (
    <section className="score score--loading" aria-busy="true" aria-labelledby="scoreboard-loading">
      <h2 id="scoreboard-loading" className="sr-only">
        Loading the scoreboard
      </h2>
      <div className="skeleton skeleton--pill" />
      <div className="skeleton skeleton--score" />
      <div className="skeleton skeleton--score skeleton--short" />
      <div className="skeleton skeleton--line" />
    </section>
  );
}
