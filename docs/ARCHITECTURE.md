# Architecture

Krikbuzz Live is one Node.js process type (Fastify + `ws`) that serves the React PWA, the REST API and the WebSocket.
PostgreSQL is the source of truth; Redis is an optional accelerator for running several instances (G1). Everything that needs an LLM has a deterministic fallback, so the app also runs with no keys.

## 1. Components

```mermaid
flowchart LR
  subgraph Browser
    SPA["React PWA: LiveProvider, LiveSocket"]
    SW["Service worker: offline, push"]
  end
  subgraph Instance["Server instance (any number)"]
    HTTP["Fastify routes: http/app.ts, http/routes"]
    WSU["WebSocket upgrade: http/ws.ts"]
    HUB["Hub: ring buffer, replay, fan-out"]
    RUN["SimRunner: every instance ticks"]
    MS["MatchService.deliver"]
    LST["Ball listeners: commentary, push, summary, overs"]
    LLM["LlmRouter and validators"]
  end
  PG[("PostgreSQL or PGlite: source of truth")]
  BUS{{"Bus: local or Redis pub/sub"}}
  AI["LLM providers: optional"]
  SPA -->|REST| HTTP
  SPA -->|"WS since=lastSeq"| WSU --> HUB
  RUN --> MS
  MS -->|"tx: row lock, insert ball"| PG
  MS -->|"publish after commit"| BUS --> HUB
  MS --> LST --> LLM -.-> AI
  HTTP --> PG
  HUB -.->|"gap repair, cold replay"| PG
```

| Layer | Code | Responsibility |
|---|---|---|
| Wiring | [`context.ts`](../src/server/context.ts), [`http/server.ts`](../src/server/http/server.ts), [`index.ts`](../src/server/index.ts) | `createContext` builds every service and registers the ball listeners; `startServer` adds Fastify, the WebSocket upgrade and background work (simulator, commentary, janitor); `index.ts` handles signals. Graceful shutdown on SIGTERM: stop ticking, close sockets with 1001 (stragglers are terminated after 1.5 s), close HTTP, drain push, close Redis and the DB; forced exit after 10 s |
| HTTP | [`http/app.ts`](../src/server/http/app.ts), [`http/routes/`](../src/server/http/routes) | Helmet CSP, CORS, compression, error mapping, static SPA with SPA fallback; zod validation; auth guards in [`http/helpers.ts`](../src/server/http/helpers.ts) |
| Realtime | [`realtime/hub.ts`](../src/server/realtime/hub.ts), [`realtime/bus.ts`](../src/server/realtime/bus.ts) | Per-instance fan-out, replay and gap repair; `LocalBus` or `RedisBus` |
| Domain | [`services/`](../src/server/services) | Matches and ball writes, predictions, chat, users, tokens, rate limits, push |
| Simulator | [`sim/`](../src/server/sim) | Deterministic ball engine and the tick loop |
| AI | [`ai/`](../src/server/ai) | LLM router, commentary, moderation, Ask, summaries |
| Shared | [`shared/`](../src/shared) | Types and the scoreboard maths, imported by server and browser alike |
| Client | [`web/`](../src/web) | PWA: live provider, panels, service worker |

`shared/scoreboard.ts` (`buildGameState`) is the single place where runs, wickets, legal-ball overs, run rate, batting and bowling cards are derived from deliveries. The REST scorecard, the browser, the Ask tools and the innings summaries all call it, so they cannot disagree.

## 2. Data model

Schema: [`db/migrations.ts`](../src/server/db/migrations.ts) (versioned, applied under `pg_advisory_xact_lock` so instances can start together). PGlite is real PostgreSQL compiled to WASM, so the same SQL runs on both.

| Table | Key | Holds | Retention |
|---|---|---|---|
| `matches` | `id` | Title, mode (`auto`/`manual`), `overs_per_innings`, `game_no`, **`last_seq`**, `last_tick_slot`, **`sim_state` jsonb** (engine state incl. RNG), `summary` jsonb (live header) | Forever (one row per match) |
| `games` | `(match_id, game_no)` | Fixture, status (`live`/`completed`/`abandoned`), `first_seq`, `last_seq`, result | Forever |
| `balls` | `(match_id, seq)`; index `(match_id, game_no, innings, over_no)` | Every delivery, incl. score snapshot, dismissal, commentary and its source | Last `RETAIN_GAMES` (2) games |
| `users` | `id` uuid; unique `lower(email)` | scrypt hash, `role` (`fan`/`admin`) | Forever |
| `predictions` | `id`; **unique `(match_id, game_no, innings, over_no, user_id)`** | Bucket, status (`pending`/`scored`/`void`), points | Forever (not pruned) |
| `leaderboard` | `(match_id, user_id)`; indexes `(match_id, points desc, correct desc, updated_at)` and `(match_id, points desc, correct desc)` (rank counts) | Running totals per match (cumulative across looping games) | Forever |
| `chat_messages` | `id`; index `(match_id, id desc)` | Accepted messages | Newest 500 per match (janitor, about once a minute) |
| `moderation_events` | `id` | Blocked text (cut to 300 chars), category, source | Forever (audit) |
| `push_subscriptions` | `id`; unique `endpoint` | Web-push subscriptions per match, `last_sent_at` | Until the push service answers 404/410 or the fan unsubscribes |
| `innings_summaries` | `(match_id, game_no, innings)` | The 3-highlight summary and its source | Last `RETAIN_GAMES` games |
| `app_settings` | `key` | `jwt_secret`, `vapid_keys` (generated once, shared by all instances) | Forever |

`balls.seq` is the global per-match counter. It is assigned inside the write transaction as `matches.last_seq + 1`, so it is gap-free (a rolled-back write consumes nothing) and it continues across games.

## 3. The ball write path

[`MatchService.deliver`](../src/server/services/matches.ts) is the only way a ball is created (simulator ticks and the admin `simulate` endpoint both use it).

1. **Lock.** `BEGIN; SELECT ... FROM matches WHERE id = $1 FOR UPDATE` plus the database clock (`clock_timestamp()`). The row lock serialises writers across every instance.
2. **Leaderless slot claim** (ticks only). `slotStart = floor(now / SIM_INTERVAL_MS) * SIM_INTERVAL_MS`; if `slotStart <= matches.last_tick_slot` another instance already produced this slot's ball, so return without writing. `last_tick_slot` stores milliseconds, not a slot index, so changing the interval never strands the clock. The clock is the database's, so instance clock skew is irrelevant.
3. **Next delivery.** `nextDelivery(sim_state)` (pure, see section 5) returns the ball and the next state. `seq = last_seq + 1`; an instant template commentary line is attached.
4. **Write.** `INSERT INTO balls`; `UPDATE matches` (`last_seq`, `sim_state`, header `summary`, `last_tick_slot`). When the game ends: mark `games`, create the next game (`newGame`), prune old balls.
5. **COMMIT, then publish.** Only after the commit does `bus.publish(ball)` run, so a fan can never see a ball that is not durable. A bus failure is only logged: the DB has the ball and other instances repair from it.
6. **Listeners** (each isolated, errors logged, never awaited by the tick): `commentary.enqueue` (O(1)), `push.onBall` (wickets), `summary.onInningsEnd`, `overs.onBall` (score the finished over's predictions, void orphaned ones).

```mermaid
sequenceDiagram
  autonumber
  participant R as SimRunner (every instance)
  participant M as MatchService
  participant DB as PostgreSQL
  participant B as Bus (local or Redis)
  participant H as Hub (every instance)
  participant F as Fan socket
  R->>M: deliver(demo, claimSlot)
  M->>DB: BEGIN, SELECT matches FOR UPDATE
  alt slot already claimed
    M-->>R: null (nothing written)
  else this instance wins the slot
    M->>M: nextDelivery(sim_state)
    M->>DB: INSERT ball seq = last_seq + 1, UPDATE matches, COMMIT
    M->>B: publish(ball)
    B->>H: ingest(ball)
    H->>H: ring insert, version++
    H-->>F: ball frame if seq == client.lastSeq + 1
    M->>M: listeners: commentary, push, summary, overs
  end
  Note over M,F: an LLM line arrives later as a separate commentary frame
```

Over processing ([`services/overs.ts`](../src/server/services/overs.ts)): on the 6th legal ball it scores predictions, then publishes `over`, `leaderboard` (top 20) and one `prediction_result` per predictor (to that fan only, capped at 5,000 targeted frames per over). A 5-second janitor (`context.ts`) re-runs `reconcile` so an over whose scorer died after COMMIT is still settled.

## 4. Realtime and reconnect

[`Hub`](../src/server/realtime/hub.ts) keeps, per match, a ring buffer of the newest `WS_RING_SIZE` (1200) balls (never more than the last `RETAIN_GAMES` games, as in the database), the connected clients and a cached snapshot. Frames of type `ball` are strictly ordered per client: in live mode (and when draining the queue after a replay) a ball is sent only if `seq == client.lastSeq + 1`; a replay sends the contiguous range read from the ring or the database.

```mermaid
sequenceDiagram
  autonumber
  participant F as Fan (last seq 120)
  participant W as http/ws.ts
  participant H as Hub
  participant DB as PostgreSQL
  F->>W: GET /ws?matchId=demo&since=120
  W->>W: validate since, per-IP cap, match exists, optional token
  W->>H: attach(ws, since=120)
  H->>H: warm ring (newest 1200 balls), client mode = replay with an empty queue
  H->>H: ballsSince(120): from the ring if it provably covers, else from the DB
  H-->>F: ball 121, 122, 123, 124 in order (waits for the socket buffer to drain)
  Note over H: ball 125 arrives on the bus meanwhile: queued, not sent yet
  H->>H: drain queue sorted by seq: 125 == lastSeq + 1, send
  H-->>F: ball 125
  H->>H: queue empty, mode = live (no await between check and flip)
  H-->>F: ball 126 and onwards, live
```

Race handling, gap repair, resync and slow consumers are walked through in [WALKTHROUGH.md](WALKTHROUGH.md#1-how-does-a-reconnecting-fan-get-missed-balls). The browser side ([`live/socket.ts`](../src/web/live/socket.ts), [`live/reducer.ts`](../src/web/live/reducer.ts)) reconnects with jittered backoff, always sends its own `lastSeq`, and its reducer applies a ball only if `seq == lastSeq + 1` (duplicates ignored, a gap triggers a snapshot reload).

A reconnect storm must not hurt the live feed, so the hub keeps its per-ball and per-reconnect work small:

- **One serialisation per ball.** `frameOf` stringifies a ball once into a `WeakMap<Ball, string>`, however many clients, queues and replays send it; a commentary upgrade drops the entry.
- **Paced bursts.** `replayBalls` sends in bursts that stop when a socket's buffer is half of `WS_MAX_BUFFERED_BYTES` and wait for it to drain (a reader that stays slow for a full ping interval is dropped with 1013). Each burst is written corked, so it leaves as one TCP write instead of one per ball.
- **Time-sliced.** Bursts run through `turn()`: at most `TURN_BUDGET_MS` (4 ms) of replay work per event-loop turn, then `setImmediate`, so thousands of simultaneous reconnects cannot starve accepts, timers or live balls.
- **Shared reads.** Identical database reads in flight (same `since` and `limit`, as in a mass reconnect after a deploy) share one query and one set of ball objects (`MatchRuntime.reads`).
- **Sliced heartbeat.** The ping timer fires every `WS_PING_INTERVAL_MS / 20` and pings the clients whose id falls in that slice, so every client is still pinged once per interval but a round never stalls the loop for all of them at once.

Multi-instance (G1): every instance publishes to and subscribes from Redis channel `kb:ev:<matchId>`; its own events come back through the same path. Redis is at-most-once, so correctness never depends on it: the hub checks seq continuity, repairs gaps from the DB, and a 3-second watchdog polls the DB when a match with viewers has been silent. See [SCALING.md](SCALING.md).

## 5. Simulator

[`sim/engine.ts`](../src/server/sim/engine.ts): `nextDelivery(state, force?)` is a **pure function** of the persisted `SimState`. The state holds everything: batting order, striker/non-striker, bowler quotas, `legalBalls`, `freeHit`, target, per-batter tallies and the **RNG state** (`mulberry32`, a single uint32). It is stored in `matches.sim_state` after every ball, so any instance can produce the next ball, nothing lives in process memory, and a stored state reproduces the same delivery.

- **Seeding and fixtures.** `newGame(matchId, game)` seeds the RNG from `fnv1a("<matchId>#<game>")`; `fixtureFor(game)` walks 30 fixtures (15 pairings, both directions, stride 7) of six fictional franchises ([`shared/teams.ts`](../src/shared/teams.ts)). A seeded coin picks who bats first.
- **Looping.** When a game ends, the same transaction creates the next game, so the demo is always live. `seq` never resets; `ball.game` increases and clients start a fresh list.
- **Model.** Per-ball outcome weights (`MODEL.base`) are adjusted by batter and bowler quality, phase (powerplay, middle, death), batting intent (required rate in a chase), settling-in and free hits; wides, no-balls, byes, leg byes, seven dismissal kinds (run-outs are not credited to the bowler), 4-over bowler quotas, no bowler twice in a row.
- **Calibration.** `npm run calibrate -- 1000` simulated 1,000 games: first innings avg 159.4 runs, second 147.4; 6.63 wickets per innings; chase wins 55.4%, ties 3.1%; dots 34.3% of legal balls, fours 11.3%, sixes 6.0%; 3.11 wides and 0.80 no-balls per innings; 229.4 deliveries per game (about 9.5 minutes at 2.5 s per ball).
- **Cadence.** [`SimRunner`](../src/server/sim/runner.ts) re-arms to the next wall-clock slot boundary plus up to 30 ms of per-instance jitter. After an outage it resumes with one ball per slot (no catch-up burst).

## 6. Prediction lock correctness

An over is locked when its first delivery (a wide or no-ball counts) is committed: `SimState.bowlerLocked` is true exactly while the current over has a delivery, and `isOverStarted` / `nextOpenOver` in `engine.ts` derive the open window from it.

[`PredictionService.create`](../src/server/services/predictions.ts) runs in a transaction that reads the match row **`FOR SHARE`**; `deliver` reads it **`FOR UPDATE`**. The two conflict, so a prediction and a ball for the same match can never interleave: a fan whose transaction got in first is accepted and the ball waits for the commit; a fan who arrives while the ball is being written waits, then (READ COMMITTED) re-reads the new `sim_state` and gets `409 over_locked`. Shared locks do not conflict with each other, so thousands of fans can predict concurrently; `FOR UPDATE` here would serialise them all.
One prediction per fan per over is enforced by the unique constraint with `INSERT ... ON CONFLICT DO NOTHING RETURNING`: no row back means `409 already_predicted`, across instances and double-clicks. Innings, over and bucket are validated first (`422`).

**Scoring** (`scoreOver`): the finished over's runs are aggregated from `balls` (extras included; needs 6 legal balls), mapped to a bucket (0-5, 6-10, 11+), then **one statement** with CTEs updates every `pending` prediction (10 points exact, 3 adjacent, else 0) and upserts the leaderboard from the rows it just updated (`ORDER BY user_id` so concurrent scorers lock in the same order). Cost is a fixed number of statements however many fans predicted, and it is idempotent because only `pending` rows are touched.

## 7. Auth, rate limits, caches

- **Passwords:** scrypt (N=16384, r=8, p=1, 64-byte key, random 16-byte salt, parameters stored in the hash), constant-time compare, a dummy hash for unknown e-mails so timing does not reveal accounts ([`services/passwords.ts`](../src/server/services/passwords.ts)).
- **Tokens:** HS256 JWT (`jose`), issuer and audience pinned. `JWT_SECRET`, or a secret generated once and stored in `app_settings` so all instances share it. The role claim is only a hint: `UserRepo.findById` reads the role from the DB (cached 10 s per instance).
- **Roles:** `requireAuth` / `requireAdmin` in `http/helpers.ts`. The admin is created only for a new address at start-up from `ADMIN_EMAIL` and `ADMIN_PASSWORD`; an existing account's password is never overwritten. Outside production both default to a demo pair; in production they have no default.
- **Rate limits** ([`services/rateLimit.ts`](../src/server/services/rateLimit.ts)): sliding window, atomic. In memory by default; with `REDIS_URL` a Lua script on a sorted set, shared by all instances, falling back to memory if Redis fails.

| Key | Default | Notes |
|---|---|---|
| `auth-ip:<ip>` | 120 / 60 s | sign-up and login |
| `login-fail:<email>` | 10 / 5 min | slot handed back on success |
| `chat:<user>` | 5 / 10 s | counts **accepted** messages; handed back when moderation blocks or the insert fails |
| `chat-attempt:<user>` | 20 / 10 s | caps blocked attempts too (LLM cost guard) |
| `chat-room:<match>` | 200 / 10 s (`CHAT_ROOM_RATE_LIMIT`) | all fans together; taken after the fan's own slot and handed back with it |
| `predict:<user>` | 30 / 10 s | |
| `ask:<user or ip>` | 12 / 60 s | |
| `simulate:<admin>` | 30 / 10 s | |
| `push-sub`, `push-unsub`, `push-test` per IP | 20, 30, 5 / 60 s | |
| WebSocket | `WS_MAX_PER_IP` (1000) sockets per IP; 50 messages/s per socket; 1 KB max message | |

| Cache | Where | Lifetime |
|---|---|---|
| Newest 1200 balls per match | `Hub` ring | Rolling; serves replay and snapshots with no DB read |
| Snapshot JSON | `Hub.snapshot` | Rebuilt only when the ring `version` changes (each ball, commentary upgrade, innings summary or status event) |
| Serialised ball frames | `frameCache` in `hub.ts` (`WeakMap<Ball, string>`) | As long as the ball object is alive; dropped on a commentary upgrade |
| Replay reads in flight | `MatchRuntime.reads` | Only while the query runs: identical `(since, limit)` reads share it |
| Leaderboard top-N | `PredictionService.lbCache` | 750 ms and shared while in flight, dropped when an over is scored |
| User by id | `UserRepo` | 10 s, max 10,000 entries |
| Ask game facts | `FactsSource` | 1 s, re-read only when `last_seq` moved |
| Ask answers | `TtlCache` | 30 s (5 s when the LLM was unavailable), keyed by match, last seq and question; identical in-flight questions share one computation |
| Moderation verdicts | `ModerationService` | 10 min, 2,000 entries |
| Static files | Fastify static | `/assets/*` immutable for a year; `index.html`, `sw.js`, `registerSW.js`, manifest `no-cache`; other files one day |

## 8. Configuration and failure modes

Every setting is read once in [`config.ts`](../src/server/config.ts) with range checks (a typo fails the boot with a clear message instead of changing behaviour); [`.env.example`](../.env.example) lists them all.

| Failure | What happens |
|---|---|
| No `DATABASE_URL` | Embedded PGlite in `PGLITE_DIR` (default `.data/pg`); single instance only |
| Redis down | `/api/ready` reports `degraded`; each instance still delivers its own balls instantly and picks up the others' from the DB within a few seconds; no ball is lost; chat and other non-ball events from other instances are not delivered |
| An instance dies | The others keep ticking (the slot claim is per slot, no leader); its fans reconnect to another instance with `since=lastSeq` |
| LLM down or out of budget | Template commentary, template Ask answers, rule-only moderation; breaker and token buckets in `LlmRouter` stop wasted calls |
| Writer dies after COMMIT | The ball is in the DB; the watchdog and janitor fan it out and score its over |
| Slow client | Buffer over `WS_MAX_BUFFERED_BYTES`: closed with 1013; it replays by seq on reconnect |
