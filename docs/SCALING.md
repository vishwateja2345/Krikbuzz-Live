# Scaling (G1) and the 100,000-fan plan

One instance is enough for the demo. This document explains how the same code runs as several instances behind a load balancer (the brief's G1: WebSocket hub scaled across 2 instances with Redis pub/sub), what was measured, and what has to change for 100,000 concurrent fans. Load-test results are in [BENCHMARKS.md](BENCHMARKS.md); numbers marked *measured* below come from runs on the author's laptop (client and servers on one machine) and are indicative only.

## Design

```mermaid
flowchart LR
  F1["Fans"] --> LB["Load balancer: Caddy in compose, Fly or Render proxy"]
  LB --> A["Instance A: HTTP, Hub, SimRunner"]
  LB --> B["Instance B: HTTP, Hub, SimRunner"]
  A -->|"tx: lock, insert ball"| PG[("PostgreSQL: source of truth")]
  B -->|"tx: lock, insert ball"| PG
  A <-->|"pub/sub kb:ev:matchId, rate-limit sets"| R[("Redis")]
  B <-->|"pub/sub kb:ev:matchId, rate-limit sets"| R
  A -.->|"gap repair"| PG
  B -.->|"gap repair"| PG
```

1. **The database is the source of truth.** Every ball is committed to Postgres before anything is published. `seq` is assigned inside the transaction under `SELECT ... FOR UPDATE` on the match row, so it is gap-free whichever instance writes.
2. **Redis is an accelerator, not a dependency.** After COMMIT the writer publishes to channel `kb:ev:<matchId>`. Every instance, the writer included, receives the event through the same subscription and hands it to its `Hub` ([`realtime/bus.ts`](../src/server/realtime/bus.ts)). Redis pub/sub is at-most-once, so correctness is rebuilt locally: the hub only sends a client `seq == lastSeq + 1`; a hole (dropped or reordered message) triggers a replay of the missing range from the ring buffer or the database; and a 3-second watchdog polls the database when a match with viewers has had no ball. If Redis is unreachable, `publish` delivers to the local hub directly.
3. **Leaderless ticking.** Every instance runs `SimRunner`; each tick tries to claim the current time slot inside the write transaction (`last_tick_slot` plus the database clock). Exactly one wins per slot, a dead instance needs no failover, and clock skew between instances is irrelevant.
4. **Shared rate limits.** With `REDIS_URL` the limiter is a Lua script on a sorted set, atomic across instances, so 5 chat messages per 10 s holds even when a fan's requests alternate between servers. It uses the calling instance's clock for the window. If Redis fails the limiter degrades to per-instance memory instead of rejecting traffic.
5. **Everything else is stateless or shared through the DB.** `JWT_SECRET` (or a secret generated once into `app_settings`), VAPID keys, users and roles, predictions, chat. Migrations take `pg_advisory_xact_lock`, so instances can start together. Wicket push notifications are sent by the instance that wrote the ball, so subscribers are notified once. Per-instance caches (snapshot, leaderboard top-N, Ask facts) are rebuilt from the DB.
6. **No sticky sessions.** A reconnecting client sends `since=lastSeq` and any instance can serve it ([WALKTHROUGH.md](WALKTHROUGH.md#1-how-does-a-reconnecting-fan-get-missed-balls)). When an instance restarts, its fans reconnect within seconds of each other (jittered backoff); the hub absorbs that by replaying from the ring in corked bursts, at most 4 ms of replay work per event-loop turn, one shared database read for identical `since` values, and one serialisation per ball ([ARCHITECTURE.md](ARCHITECTURE.md#4-realtime-and-reconnect)).

Run it locally: `docker compose up --build` (Caddy on :8080 in front of `app1` and `app2`, with Postgres and Redis) or `npm run cluster:dev` (the same without Docker; needs Homebrew `postgresql@16`, `redis`, `caddy`). [`docker-compose.yml`](../docker-compose.yml) publishes the instances on `127.0.0.1:8081` and `:8082` so you can watch both streams. Production notes are in [DEPLOY.md](DEPLOY.md).

## What was verified

A two-instance run (Postgres 16, Redis, two `tsx src/server/index.ts` processes started at the same moment; *measured*):

| Check | Result |
|---|---|
| `/api/ready` on both | `bus: redis`, `limiter: redis`, `db: pg`, both ticking |
| One WebSocket on each instance | Same seqs on both; per-ball arrival difference 0 to 1 ms; ball timestamp to client 0 to 3 ms (same machine) |
| Chat posted on A | Reached B's socket in 26 ms |
| Token minted on A | Accepted on B |
| 7 chat posts spread over A and B after 1 earlier post | 4 accepted, 3 `429`: the limit of 5 per 10 s is shared |
| Same prediction posted 6 times across A and B | Exactly one `201`, five `409` |
| `SIGKILL` instance A | B's next ball came 1.8 s later, then every 2.5 s; B's stream stayed contiguous |
| A client of A reconnects to B with `since=25` | Received 26, 27, 28, 29, 30, 31 in order |
| **Redis killed** | Both instances reported `degraded`; no ball missing on either; delivery of the *other* instance's balls slowed to 0.4-3.4 s (watchdog polling). By design (not part of the run): only balls are repaired from the database, so chat and other non-ball events from the other instance are not delivered while Redis is down |

Automated: the hub's randomised delivery test, `RedisBus with two instances` and the Redis limiter tests (they run when `TEST_REDIS_URL` is set), and [`test/cluster/cluster.test.ts`](../test/cluster/cluster.test.ts) (`npm run test:cluster`, needs `TEST_DATABASE_URL` and `TEST_REDIS_URL`). That suite starts two in-process instances on one Postgres and one Redis (Redis behind a TCP relay the test can cut) and asserts: one ball per slot with a cadence near the interval and a contiguous `seq`; every ball in order on clients of both instances; an admin-delivered ball visible on the other instance; no repeated `seq` under concurrent writers on both; chat delivered across instances and the chat limit shared (4 posts through A plus 4 through B give 5 accepted); a prediction scored exactly once even after the sweeps; Redis loss and recovery without a gap, repeat or reordering; the writing instance stopped mid-stream with no pause longer than two slots ([TESTING.md](TESTING.md)). `scripts/loadtest-ws.ts` checks fan-out spread, order, completeness and reconnect replay against any URL.

### Failure drills

With the compose cluster (`docker compose up --build`; the process-level equivalents above were what was run):

| Drill | Command | Expect |
|---|---|---|
| Which instance answers | `curl -s localhost:8080/api/ready` repeatedly | `instance` alternates `app1` and `app2` |
| Same ball on both | The WebSocket one-liner in [WALKTHROUGH.md](WALKTHROUGH.md#show-it-live) against `:8081` and `:8082` | The same `seq` on both, milliseconds apart |
| Lose an instance | `docker compose stop app1` | The site stays up; sockets of `app1` reconnect through Caddy with `since=lastSeq`; the next ball arrives within a slot |
| Lose Redis | `docker compose stop redis` | `/api/ready` says `degraded`; balls keep arriving, the other instance's within a few seconds |
| Lose the database | `docker compose stop postgres` | `/api/ready` says `degraded` with HTTP 503; Caddy probes `/api/health`, because a shared database outage must not take every instance out of rotation. Ticks fail and are logged (`simulator tick failed`), WebSocket replay keeps being served from the ring buffer; REST reads answer 503 with `Retry-After: 5`; ticking resumes with one ball per slot when it returns. Run on 2026-12-26 with app1, Redis and Postgres stopped in turn: two clients received every ball once, in order, with no reconnect; the longest silence was 10 s, during the Postgres stop |

### Metrics to watch

All in `GET /api/ready` per instance: `status`, `db.ok`, `bus.healthy`, `sim.lastBallMsAgo` (should stay under about 3000), `sim.failures`, `connections.matches.<id>.clients` and `lastSeq`, `ai.providers[].rateLimited` and `errors`, `ai.commentary.templateKept` and `rejected`, `push.failed`. Logs (pino JSON, level `LOG_LEVEL`) carry `slow or failed request` for 5xx or requests over a second, `bus publish failed after commit`, `hub could not process an event`, `simulator tick failed` and `janitor failed`.

## Capacity thinking

Per-ball facts (*measured* on the demo match):

| Quantity | Value |
|---|---|
| Ball frame | 756 B average (694 to 902), 842 B for a wicket; commentary upgrade frame about 115 B ([BENCHMARKS.md](BENCHMARKS.md) measured 742 B on average over its 902-ball data set) |
| Snapshot of a 113-ball game | 86 KB raw, 6.8 KB gzip (compression applies to bodies over 1 KB); about 0.75 KB per ball, so a full 230-ball game is roughly twice that |
| Balls per match | One every 2.5 s: 24 per minute, about 34,500 per day; at most 2 games (about 460 balls) are kept |
| Database writes for the live feed | 24 transactions per minute per match: one `balls` insert and one `matches` update each, plus one scoring statement per over |
| LLM calls for commentary | 4 per minute (6 balls per call), independent of the number of fans |

How work scales with fans (F = connected fans, I = instances):

| Work | Per ball | Scales with |
|---|---|---|
| DB write, Redis publish | 1 | Nothing: constant |
| Redis delivery | 1 message to each instance | I |
| `JSON.stringify` of the frame | 1 per instance | I |
| `ws.send` of the frame | 1 per socket | F / I per instance |
| Network egress | 756 B per socket: F = 100,000 is about 76 MB per ball, 30 MB/s or roughly 240 Mbit/s, before commentary and over frames | F |
| Memory | Ring of 1,200 balls per match per instance (about 0.9 MB of JSON; heap use is higher and was not measured); each slow client may buffer up to `WS_MAX_BUFFERED_BYTES` (1 MB) before it is dropped | F / I |

Measured fan-out cost on one instance ([BENCHMARKS.md](BENCHMARKS.md), WebSocket scale scenario): about 7 microseconds of server CPU per client per ball, so a ball costs about 3.5 ms of event loop at 500 clients and 70-90 ms at 10,000, with no ball lost, repeated or out of order at any size tried. Extrapolated linearly (arithmetic, not a measurement) that is 0.7-0.9 s of event loop per ball at 100,000 sockets in one process, which is why the plan below spreads sockets over several instances.

What is cached or should be: snapshot JSON per ball version, top-N leaderboard for 750 ms (and shared while in flight), Ask facts for 1 s, users for 10 s. API responses are `Cache-Control: no-store` today, which keeps a CDN from collapsing identical reads; the public, fan-independent GETs (`/snapshot`, `/api/matches/:id`, anonymous `/leaderboard`, `/balls?since=`) are the candidates for `Cache-Control: public, s-maxage=1, stale-while-revalidate=2`. Static assets are already immutable (`/assets/*`) and a CDN can serve them.

Defaults that matter at scale (all env-overridable, see [`.env.example`](../.env.example)): `DB_POOL_MAX` 10 connections per instance, `WS_MAX_PER_IP` 1000, `WS_MAX_BUFFERED_BYTES` 1 MB, `WS_RING_SIZE` 1200, `WS_MAX_REPLAY` 5000, `WS_PING_INTERVAL_MS` 20 s.

## The 100,000-fan plan

Ranked list of what breaks, with evidence, is in [WALKTHROUGH.md](WALKTHROUGH.md#3-what-breaks-first-at-100000-fans). The plan, in the order to do it:

1. **Fix the reads before adding servers.** Done: a fan's rank is two range counts on `leaderboard_rank_idx2` instead of a window function over the board, the top-N read is single-flight, and the viewer count is pushed over the socket (the client polls every 60 s as a fallback). Still to do: send the fan's own rank in `prediction_result` instead of making every client refetch, and spread the post-over refetch over a few seconds. Viewer counts are per instance: with several instances a client sees the number of sockets on the instance it is connected to, not the total.
2. **Put a CDN in front of the public GETs** with 1-second micro-caching (see above) and cache the gzip body per snapshot version.
3. **Tame chat.** Done: a room-level cap (`CHAT_ROOM_RATE_LIMIT`, default 200 per `CHAT_ROOM_RATE_WINDOW_MS` of 10 s per match, 0 = off) bounds chat broadcasts per match, shared across instances with Redis. Tune it to the sockets per match, since each accepted message is one frame to every socket. If that is still too much, sample, shard fans into rooms of a few thousand, or batch chat frames every few hundred milliseconds.
4. **Add WebSocket instances.** `I = ceil(F / per-instance ceiling)`; take the ceiling from `npm run loadtest -- --url <instance> --clients <n> --duration 300 --churn 0.2` (it fails when a ball needs 1 s or more to reach every client, or when any client sees a gap, duplicate or out-of-order ball), run several load generators, and watch `GET /api/ready` (`connections`, `bus`). Set `TRUST_PROXY` for the balancer in front (read the spoofing caveat in [WALKTHROUGH.md](WALKTHROUGH.md#twelve-more-questions), question 12) and raise `WS_MAX_PER_IP` and the sign-up limit for carrier-grade NAT and stadium Wi-Fi. Raise the file-descriptor limit (`ulimit -n`) on every instance and balancer.
5. **Managed Postgres and Redis.** One primary is enough for the write rate above; give it a pool sized for the instance count (`DB_POOL_MAX` times instances must stay below `max_connections`). Redis carries one message per event to each instance, so its load grows with instances, not fans.
6. **Observe.** `/api/ready` per instance (db, bus, connections per match, last ball age, AI counters), the logs' `slow or failed request` lines, and the loadtest report after every change.

Single free instance: Render's free web service sleeps after 15 minutes without traffic and Fly's `shared-cpu-1x` has 512 MB; a Redis is unnecessary with one instance. The measured single-instance ceiling is in BENCHMARKS.md.
