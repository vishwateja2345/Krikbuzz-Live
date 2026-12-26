// Fictional franchises and players used by the ball simulator. Any resemblance to real people is coincidental.

export type PlayerRole = 'bat' | 'wk' | 'ar' | 'bowl';

export interface Player {
  name: string;
  role: PlayerRole;
  /** Batting quality 0-100. */
  bat: number;
  /** Bowling quality 0-100 (below 50 = does not bowl). */
  bowl: number;
  style: 'pace' | 'spin' | null;
}

export interface Team {
  code: string;
  name: string;
  color: string;
  /** In batting order. */
  players: Player[];
}

const p = (name: string, role: PlayerRole, bat: number, bowl = 0, style: 'pace' | 'spin' | null = null): Player => ({
  name,
  role,
  bat,
  bowl,
  style,
});

export const TEAMS: Team[] = [
  {
    code: 'MUM',
    name: 'Mumbai Monsoons',
    color: '#3b82f6',
    players: [
      p('Aarav Malhotra', 'bat', 84),
      p('Rohan Deshmukh', 'bat', 77),
      p('Yash Kulkarni', 'bat', 80),
      p('Dhruv Menon', 'bat', 74),
      p('Ishaan Bhatia', 'wk', 70),
      p('Tanmay Joshi', 'ar', 64, 56, 'pace'),
      p('Parth Naik', 'ar', 58, 63, 'spin'),
      p('Samar Chavan', 'bowl', 34, 66, 'pace'),
      p('Rajat Pawar', 'bowl', 24, 72, 'pace'),
      p('Veer Gokhale', 'bowl', 18, 70, 'spin'),
      p('Nikhil Sawant', 'bowl', 12, 75, 'pace'),
    ],
  },
  {
    code: 'CHE',
    name: 'Chennai Chargers',
    color: '#eab308',
    players: [
      p('Karthik Subramanian', 'bat', 81),
      p('Vignesh Rajan', 'bat', 75),
      p('Arun Balaji', 'bat', 79),
      p('Siddharth Raghavan', 'bat', 72),
      p('Naveen Murali', 'wk', 69),
      p('Harish Kannan', 'ar', 63, 58, 'spin'),
      p('Gautham Venkat', 'ar', 60, 60, 'pace'),
      p('Mohan Ramanathan', 'bowl', 30, 71, 'spin'),
      p('Pranav Chandran', 'bowl', 22, 69, 'pace'),
      p('Deepak Sundar', 'bowl', 16, 66, 'spin'),
      p('Bharath Vijay', 'bowl', 12, 76, 'pace'),
    ],
  },
  {
    code: 'DEL',
    name: 'Delhi Dragons',
    color: '#ef4444',
    players: [
      p('Aditya Chauhan', 'bat', 83),
      p('Vikram Rathore', 'bat', 78),
      p('Manav Khurana', 'bat', 76),
      p('Harsh Bajwa', 'bat', 73),
      p('Rishi Taneja', 'wk', 71),
      p('Kunal Arora', 'ar', 62, 57, 'pace'),
      p('Lakshay Dahiya', 'ar', 59, 61, 'spin'),
      p('Gaurav Bisht', 'bowl', 28, 70, 'spin'),
      p('Mayank Rawat', 'bowl', 21, 68, 'pace'),
      p('Tushar Negi', 'bowl', 15, 73, 'pace'),
      p('Amit Solanki', 'bowl', 11, 67, 'spin'),
    ],
  },
  {
    code: 'BLR',
    name: 'Bengaluru Blasters',
    color: '#f97316',
    players: [
      p('Nitin Hegde', 'bat', 80),
      p('Kiran Gowda', 'bat', 76),
      p('Vinay Kamath', 'bat', 78),
      p('Darshan Rao', 'bat', 72),
      p('Manoj Bhat', 'wk', 68),
      p('Chetan Nayak', 'ar', 63, 58, 'pace'),
      p('Ajay Poojary', 'ar', 57, 62, 'spin'),
      p('Sudeep Acharya', 'bowl', 29, 70, 'spin'),
      p('Ganesh Hebbar', 'bowl', 22, 68, 'pace'),
      p('Varun Kini', 'bowl', 15, 72, 'pace'),
      p('Tejas Shenoy', 'bowl', 11, 74, 'pace'),
    ],
  },
  {
    code: 'HYD',
    name: 'Hyderabad Hurricanes',
    color: '#14b8a6',
    players: [
      p('Nitesh Reddy', 'bat', 82),
      p('Bhanu Prakash', 'bat', 74),
      p('Charan Raju', 'bat', 77),
      p('Venkat Naidu', 'wk', 73),
      p('Praneeth Goud', 'ar', 66, 52, 'pace'),
      p('Kalyan Varma', 'ar', 61, 60, 'spin'),
      p('Mahesh Chary', 'ar', 56, 45, 'pace'),
      p('Srikanth Babu', 'bowl', 27, 69, 'spin'),
      p('Hemanth Kumar', 'bowl', 20, 70, 'pace'),
      p('Lokesh Chowdary', 'bowl', 14, 73, 'pace'),
      p('Anil Gadde', 'bowl', 10, 66, 'pace'),
    ],
  },
  {
    code: 'KOL',
    name: 'Kolkata Kestrels',
    color: '#8b5cf6',
    players: [
      p('Arindam Banerjee', 'bat', 81),
      p('Debashish Mukherjee', 'bat', 75),
      p('Subhojit Dutta', 'bat', 77),
      p('Rudra Sengupta', 'bat', 72),
      p('Tirtha Ghosh', 'wk', 68),
      p('Anirban Chatterjee', 'ar', 64, 57, 'spin'),
      p('Pritam Mondal', 'ar', 58, 61, 'pace'),
      p('Soumya Biswas', 'bowl', 28, 70, 'spin'),
      p('Ritwik Saha', 'bowl', 21, 69, 'pace'),
      p('Abhijit Pal', 'bowl', 15, 72, 'pace'),
      p('Dipankar Roy', 'bowl', 11, 66, 'pace'),
    ],
  },
];

export const TEAM_BY_CODE: Record<string, Team> = Object.fromEntries(TEAMS.map((t) => [t.code, t]));

export function teamByCode(code: string): Team {
  const t = TEAM_BY_CODE[code];
  if (!t) throw new Error(`Unknown team ${code}`);
  return t;
}

export function allPlayerNames(): string[] {
  return TEAMS.flatMap((t) => t.players.map((pl) => pl.name));
}

/** 15 pairings, then the same 15 reversed: 30 fixtures that cycle forever. */
const PAIRS: Array<[string, string]> = [];
for (let i = 0; i < TEAMS.length; i++) {
  for (let j = i + 1; j < TEAMS.length; j++) PAIRS.push([TEAMS[i]!.code, TEAMS[j]!.code]);
}
export const FIXTURES: Array<[string, string]> = [...PAIRS, ...PAIRS.map(([a, b]) => [b, a] as [string, string])];

/** Deterministic fixture for a game number (1-based); a stride of 7 over 30 spreads repeats out. */
export function fixtureFor(game: number): { home: string; away: string } {
  const idx = (((game - 1) * 7) % FIXTURES.length + FIXTURES.length) % FIXTURES.length;
  const [home, away] = FIXTURES[idx]!;
  return { home, away };
}
