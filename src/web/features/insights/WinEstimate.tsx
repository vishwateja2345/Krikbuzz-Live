import type { ChaseEstimate } from '../../../shared/insights';
import { formatRate, pluralize } from '../../lib/format';

interface Side {
  name: string;
  color: string;
}

function headline(c: ChaseEstimate, chaser: string, defender: string): string {
  if (c.state === 'won') return `${chaser} won the chase`;
  if (c.state === 'lost') return `${defender} won`;
  if (c.state === 'tied') return 'Scores level, the match is tied';
  return `${chaser} ${c.chasePct}%, ${defender} ${c.defendPct}%`;
}

export default function WinEstimate({ chase, chaser, defender }: { chase: ChaseEstimate | null; chaser: Side; defender: Side }) {
  return (
    <section className="insights__block" aria-labelledby="win-estimate-title">
      <h3 id="win-estimate-title" className="insights__title">
        Win chance
        <span className="badge">{chase?.state === 'live' ? 'Estimate' : chase ? 'Final' : 'Estimate'}</span>
      </h3>
      {!chase ? (
        <p className="insights__empty muted">The win estimate starts once the chase begins.</p>
      ) : (
        <>
          <p className="insights__big num">{headline(chase, chaser.name, defender.name)}</p>
          <div className="split" aria-hidden="true">
            <span className="split__a" style={{ width: `${chase.chasePct}%`, background: chaser.color }} />
            <span className="split__b" style={{ width: `${chase.defendPct}%`, background: defender.color }} />
          </div>
          <div className="split__legend" aria-hidden="true">
            <span style={{ color: chaser.color }}>{chaser.name} (chasing)</span>
            <span style={{ color: defender.color }}>{defender.name}</span>
          </div>
          {chase.state === 'live' && (
            <p className="insights__note muted">
              Estimate from {chase.inputs.runsNeeded} {chase.inputs.runsNeeded === 1 ? 'run' : 'runs'} needed, {pluralize(chase.inputs.ballsLeft, 'ball')} left
              {chase.inputs.requiredRate != null && ` (${formatRate(chase.inputs.requiredRate)} an over)`} and {pluralize(chase.inputs.wicketsInHand, 'wicket')} in hand.
              It is a simple formula, not a prediction model.
            </p>
          )}
        </>
      )}
    </section>
  );
}
