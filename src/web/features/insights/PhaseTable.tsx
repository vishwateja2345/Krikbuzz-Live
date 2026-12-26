import type { MatchInsights } from '../../../shared/insights';
import { formatRate } from '../../lib/format';

export default function PhaseTable({ insights, names }: { insights: MatchInsights; names: Record<string, string> }) {
  const { phases, phaseRows, oversPerInnings } = insights;
  return (
    <section className="insights__block" aria-labelledby="phases-title">
      <h3 id="phases-title" className="insights__title">Phases</h3>
      {phases.length === 0 ? (
        <p className="insights__empty muted">Phase splits are shown for matches of 10 overs or more. This match has {oversPerInnings}.</p>
      ) : phaseRows.length === 0 ? (
        <p className="insights__empty muted">Phase figures appear once play starts.</p>
      ) : (
        <div className="insights__scroll">
          <table className="table table--compact phases">
            <caption className="sr-only">Runs, wickets and run rate by phase of the innings</caption>
            <thead>
              <tr>
                <th scope="col">Phase</th>
                {phaseRows.map((r) => <th key={r.innings} scope="col" className="table__num">{names[r.team] ?? r.team}</th>)}
              </tr>
            </thead>
            <tbody>
              {phases.map((def, i) => (
                <tr key={def.key}>
                  <th scope="row">
                    {def.label}
                    <span className="phases__span muted">Overs {def.fromOver} to {def.toOver}</span>
                  </th>
                  {phaseRows.map((r) => {
                    const s = r.stats[i];
                    return (
                      <td key={r.innings} className="table__num">
                        {s ? (
                          <>
                            <span className="phases__score">{s.runs}/{s.wickets}</span>
                            <span className="phases__rate muted">RR {formatRate(s.runRate)}</span>
                          </>
                        ) : (
                          <span className="muted">Not reached</span>
                        )}
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
