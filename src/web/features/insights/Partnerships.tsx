import type { PartnershipInnings } from '../../../shared/insights';
import { surname } from '../../../shared/cricket';
import { pluralize } from '../../lib/format';

interface Props {
  data: PartnershipInnings[];
  names: Record<string, string>;
  colors: Record<string, string>;
}

const ordinal = (n: number) => `${n}${['th', 'st', 'nd', 'rd'][n % 100 > 10 && n % 100 < 14 ? 0 : n % 10 < 4 ? n % 10 : 0]}`;

export default function Partnerships({ data, names, colors }: Props) {
  const shown = data.filter((d) => d.partnerships.length > 0);
  const max = Math.max(1, ...shown.flatMap((d) => d.partnerships.map((p) => p.runs)));
  return (
    <section className="insights__block" aria-labelledby="partnerships-title">
      <h3 id="partnerships-title" className="insights__title">Partnerships</h3>
      {shown.length === 0 && <p className="insights__empty muted">Partnerships appear after the first ball.</p>}
      {shown.map((inn) => {
        const name = names[inn.team] ?? inn.team;
        return (
          <div key={inn.innings} className="partner">
            <table className="table table--compact partner__table">
              <caption className="table__caption">{name} partnerships</caption>
              <thead>
                <tr>
                  <th scope="col">Wkt</th>
                  <th scope="col">Pair</th>
                  <th scope="col" className="table__num">Runs (balls)</th>
                </tr>
              </thead>
              <tbody>
                {inn.partnerships.map((p) => {
                  const pair = p.batters.map(surname).join(' and ') || 'Not recorded';
                  const live = !p.ended;
                  return (
                    <tr key={p.wicket}>
                      <th scope="row">{ordinal(p.wicket)}</th>
                      <td>
                        <span className="partner__pair">{pair}{live && <span className="muted"> (not out)</span>}</span>
                        <span className="partner__bar" aria-hidden="true">
                          <span style={{ width: `${(p.runs / max) * 100}%`, background: colors[inn.team] }} />
                        </span>
                      </td>
                      <td className="table__num">
                        {p.runs} <span className="muted">({p.balls})</span>
                        <span className="sr-only">{`, ${pluralize(p.runs, 'run')} off ${pluralize(p.balls, 'ball')}`}</span>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        );
      })}
    </section>
  );
}
