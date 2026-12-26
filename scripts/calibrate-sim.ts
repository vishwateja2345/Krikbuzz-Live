/* Calibrates the ball simulator: simulates many games and prints T20-style summary statistics.
 * Usage: npm run calibrate -- [games]   (default 2000) */
import { playGame } from '../src/server/sim/simulate';
import { buildGameState } from '../src/shared/scoreboard';

const N = Number(process.argv[2] ?? 2000);
const firstTotals: number[] = [];
const secondTotals: number[] = [];
let wk1 = 0;
let wk2 = 0;
let allOut = 0;
let chaseWins = 0;
let ties = 0;
let dots = 0;
let fours = 0;
let sixes = 0;
let wides = 0;
let noballs = 0;
let legal = 0;
let deliveries = 0;
let extrasTotal = 0;
let ppRuns = 0;
let deathRuns = 0;
let innings = 0;
const dismissal: Record<string, number> = {};
const ballsPerGame: number[] = [];

for (let g = 1; g <= N; g++) {
  const { balls } = playGame('calib', g);
  const gs = buildGameState(balls);
  ballsPerGame.push(balls.length);
  const [a, b] = gs.innings;
  if (!a || !b) continue;
  firstTotals.push(a.runs);
  secondTotals.push(b.runs);
  wk1 += a.wickets;
  wk2 += b.wickets;
  if (a.wickets === 10) allOut++;
  if (b.wickets === 10) allOut++;
  if (gs.result?.includes('wickets')) chaseWins++;
  if (gs.result === 'Match tied') ties++;
  for (const c of gs.innings) {
    innings++;
    extrasTotal += c.extras.total;
    for (const ov of c.overLines) {
      if (ov.over < 6) ppRuns += ov.runs;
      if (ov.over >= 15) deathRuns += ov.runs;
    }
  }
  for (const x of balls) {
    deliveries++;
    if (x.legal) legal++;
    if (x.legal && x.total === 0 && !x.wicket) dots++;
    if (x.isFour) fours++;
    if (x.isSix) sixes++;
    if (x.extraType === 'wide') wides++;
    if (x.extraType === 'noball') noballs++;
    if (x.dismissal) dismissal[x.dismissal.kind] = (dismissal[x.dismissal.kind] ?? 0) + 1;
  }
}

const avg = (xs: number[]) => xs.reduce((s, v) => s + v, 0) / xs.length;
const sd = (xs: number[]) => {
  const m = avg(xs);
  return Math.sqrt(avg(xs.map((v) => (v - m) ** 2)));
};
const q = (xs: number[], p: number) => [...xs].sort((a, b) => a - b)[Math.floor(p * (xs.length - 1))]!;
const pct = (n: number, d: number) => `${((100 * n) / d).toFixed(1)}%`;
const totalWk = Object.values(dismissal).reduce((s, v) => s + v, 0);

console.log(`games: ${N}, deliveries/game: ${avg(ballsPerGame).toFixed(1)}`);
console.log(`1st innings: avg ${avg(firstTotals).toFixed(1)} sd ${sd(firstTotals).toFixed(1)} p5 ${q(firstTotals, 0.05)} p50 ${q(firstTotals, 0.5)} p95 ${q(firstTotals, 0.95)} max ${Math.max(...firstTotals)}`);
console.log(`2nd innings: avg ${avg(secondTotals).toFixed(1)} sd ${sd(secondTotals).toFixed(1)} p5 ${q(secondTotals, 0.05)} p50 ${q(secondTotals, 0.5)} p95 ${q(secondTotals, 0.95)}`);
console.log(`wickets/innings: ${((wk1 + wk2) / (2 * N)).toFixed(2)} (1st ${(wk1 / N).toFixed(2)}, 2nd ${(wk2 / N).toFixed(2)}), all-out innings: ${pct(allOut, 2 * N)}`);
console.log(`chase wins: ${pct(chaseWins, N)}, ties: ${pct(ties, N)}`);
console.log(`dots: ${pct(dots, legal)} of legal balls, fours: ${pct(fours, legal)}, sixes: ${pct(sixes, legal)}, wides/innings: ${(wides / innings).toFixed(2)}, no-balls/innings: ${(noballs / innings).toFixed(2)}, extras/innings: ${(extrasTotal / innings).toFixed(1)}`);
console.log(`powerplay runs/innings: ${(ppRuns / innings).toFixed(1)}, overs 16-20 runs/innings: ${(deathRuns / innings).toFixed(1)}`);
console.log(`dismissals: ${Object.entries(dismissal).map(([k, v]) => `${k} ${pct(v, totalWk)}`).join(', ')}`);
