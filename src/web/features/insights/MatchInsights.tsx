import { useMemo } from 'react';
import { buildInsights } from '../../../shared/insights';
import type { GameState } from '../../../shared/scoreboard';
import type { Ball, MatchSummary } from '../../../shared/types';
import { teamLabel } from '../../lib/format';
import { lineColors } from './colors';
import Partnerships from './Partnerships';
import PhaseTable from './PhaseTable';
import WinEstimate from './WinEstimate';
import WormChart, { type WormSeries } from './WormChart';
import './insights.css';

interface Props {
  game: GameState;
  balls: Ball[];
  match: MatchSummary | null;
  oversPerInnings?: number;
}

export default function MatchInsights({ game, balls, match, oversPerInnings }: Props) {
  const overs = oversPerInnings ?? match?.oversPerInnings ?? 20;
  const insights = useMemo(() => buildInsights(game, balls, overs), [game, balls, overs]);

  const teams = insights.worm.map((w) => teamLabel(match, w.team));
  const [c1, c2] = lineColors(teams[0]?.color ?? '', teams[1]?.color ?? '');
  const colors = [c1, c2];
  const names: Record<string, string> = {};
  const byTeam: Record<string, string> = {};
  teams.forEach((t, i) => {
    names[t.code] = t.name;
    byTeam[t.code] = colors[i]!;
  });
  const series: WormSeries[] = insights.worm.map((w, i) => ({ ...w, name: w.team, color: colors[i]!, dashed: i === 1 }));
  const hasPlay = series.some((s) => s.points.length > 0);
  const chase = insights.chase;
  const chaser = { name: names[chase?.chasingTeam ?? ''] ?? chase?.chasingTeam ?? '', color: byTeam[chase?.chasingTeam ?? ''] ?? c2 };
  const defender = { name: names[chase?.defendingTeam ?? ''] ?? chase?.defendingTeam ?? '', color: byTeam[chase?.defendingTeam ?? ''] ?? c1 };

  return (
    <section className="card insights" aria-labelledby="insights-title">
      <h2 id="insights-title" className="insights__heading">Match story</h2>
      {!hasPlay ? (
        <p className="insights__empty muted">The match story fills in as soon as the first over is bowled.</p>
      ) : (
        <>
          <WormChart series={series} oversPerInnings={overs} />
          <WinEstimate chase={chase} chaser={chaser} defender={defender} />
          <PhaseTable insights={insights} names={names} />
          <Partnerships data={insights.partnerships} names={names} colors={byTeam} />
        </>
      )}
    </section>
  );
}
