import type { Db } from './index';

export interface Migration {
  version: number;
  name: string;
  sql: string;
}

export const MIGRATIONS: Migration[] = [
  {
    version: 1,
    name: 'initial schema',
    sql: `
create table if not exists app_settings (
  key text primary key,
  value text not null,
  updated_at timestamptz not null default now()
);

create table if not exists users (
  id uuid primary key default gen_random_uuid(),
  email text not null,
  name text not null,
  password_hash text not null,
  role text not null default 'fan' check (role in ('fan','admin')),
  created_at timestamptz not null default now()
);
create unique index if not exists users_email_lower_key on users (lower(email));

create table if not exists matches (
  id text primary key,
  title text not null,
  mode text not null default 'auto' check (mode in ('auto','manual')),
  status text not null default 'live' check (status in ('live','completed','upcoming')),
  format text not null default 'T20',
  overs_per_innings int not null default 20,
  game_no int not null default 0,
  last_seq int not null default 0,
  last_tick_slot double precision not null default 0,
  sim_state jsonb,
  summary jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists games (
  match_id text not null references matches(id) on delete cascade,
  game_no int not null,
  home text not null,
  away text not null,
  status text not null default 'live',
  first_seq int,
  last_seq int,
  result text,
  started_at timestamptz not null default now(),
  ended_at timestamptz,
  primary key (match_id, game_no)
);

create table if not exists balls (
  match_id text not null references matches(id) on delete cascade,
  seq int not null,
  game_no int not null,
  innings int not null,
  over_no int not null,
  ball_no int not null,
  legal boolean not null,
  batting_team text not null,
  bowling_team text not null,
  batter text not null,
  non_striker text not null,
  bowler text not null,
  runs int not null,
  extras int not null,
  extra_type text,
  total int not null,
  is_four boolean not null,
  is_six boolean not null,
  wicket boolean not null,
  dismissal jsonb,
  free_hit boolean not null default false,
  shot text,
  direction text,
  delivery text,
  score jsonb not null,
  target int,
  crease jsonb not null,
  innings_end boolean not null default false,
  match_end boolean not null default false,
  result text,
  commentary text,
  commentary_source text,
  ts double precision not null,
  primary key (match_id, seq)
);
create index if not exists balls_over_idx on balls (match_id, game_no, innings, over_no);

create table if not exists predictions (
  id serial primary key,
  match_id text not null references matches(id) on delete cascade,
  game_no int not null,
  innings int not null,
  over_no int not null,
  user_id uuid not null references users(id) on delete cascade,
  bucket text not null check (bucket in ('0-5','6-10','11+')),
  status text not null default 'pending' check (status in ('pending','scored','void')),
  points int not null default 0,
  actual_runs int,
  actual_bucket text,
  created_at timestamptz not null default now(),
  scored_at timestamptz,
  unique (match_id, game_no, innings, over_no, user_id)
);
create index if not exists predictions_pending_idx on predictions (match_id, game_no, innings, over_no) where status = 'pending';
create index if not exists predictions_user_idx on predictions (match_id, user_id, id desc);

create table if not exists leaderboard (
  match_id text not null references matches(id) on delete cascade,
  user_id uuid not null references users(id) on delete cascade,
  points int not null default 0,
  correct int not null default 0,
  near int not null default 0,
  scored int not null default 0,
  updated_at timestamptz not null default now(),
  primary key (match_id, user_id)
);
create index if not exists leaderboard_rank_idx on leaderboard (match_id, points desc, correct desc, updated_at asc);

create table if not exists chat_messages (
  id serial primary key,
  match_id text not null references matches(id) on delete cascade,
  user_id uuid not null references users(id) on delete cascade,
  user_name text not null,
  text text not null,
  created_at timestamptz not null default now()
);
create index if not exists chat_match_idx on chat_messages (match_id, id desc);

create table if not exists moderation_events (
  id serial primary key,
  match_id text,
  user_id uuid,
  text text not null,
  category text not null,
  source text not null,
  created_at timestamptz not null default now()
);

create table if not exists push_subscriptions (
  id serial primary key,
  endpoint text not null unique,
  p256dh text not null,
  auth text not null,
  match_id text not null,
  user_id uuid,
  events text not null default 'wicket',
  last_sent_at timestamptz,
  created_at timestamptz not null default now()
);
create index if not exists push_match_idx on push_subscriptions (match_id);

create table if not exists innings_summaries (
  match_id text not null,
  game_no int not null,
  innings int not null,
  summary jsonb not null,
  source text not null,
  created_at timestamptz not null default now(),
  primary key (match_id, game_no, innings)
);
`,
  },
  {
    version: 2,
    name: 'leaderboard rank index',
    sql: `
-- A fan's rank counts the rows strictly ahead, so it only needs (points, correct) order.
create index if not exists leaderboard_rank_idx2 on leaderboard (match_id, points desc, correct desc);
`,
  },
];

const MIGRATION_LOCK = 727001;

/** Applies pending migrations. The advisory lock makes concurrent instance start-ups safe. */
export async function migrate(db: Db): Promise<number> {
  return db.tx(async (q) => {
    await q.query('select pg_advisory_xact_lock($1)', [MIGRATION_LOCK]);
    await q.exec(
      'create table if not exists schema_migrations (version int primary key, name text not null, applied_at timestamptz not null default now())',
    );
    const { rows } = await q.query<{ version: number }>('select version from schema_migrations');
    const done = new Set(rows.map((r) => r.version));
    let applied = 0;
    for (const m of MIGRATIONS) {
      if (done.has(m.version)) continue;
      await q.exec(m.sql);
      await q.query('insert into schema_migrations (version, name) values ($1, $2)', [m.version, m.name]);
      applied++;
    }
    return applied;
  });
}
