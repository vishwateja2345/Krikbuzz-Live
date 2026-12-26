# Krikbuzz Live - API and WebSocket reference

Base URL: same origin as the web app (`https://<host>`). JSON everywhere. Authenticated routes need `Authorization: Bearer <token>`.
Errors always look like `{ "error": "<code>", "message": "<human text>", ...extra }` (see [Error codes](#error-codes)).
Types referenced below live in [`src/shared/types.ts`](../src/shared/types.ts). Routes are implemented in [`src/server/http/routes/`](../src/server/http/routes) and [`src/server/http/ws.ts`](../src/server/http/ws.ts).
Data responses carry `Cache-Control: no-store` (`/api/health`, `/api/ready` and `/api/config` set no cache header); bodies over 1 KB are gzip/deflate compressed; request bodies are limited to 32 KB.

## Conventions

- `over` is **0-based** (over 0 is the first over, like Cricsheet). `${over}.${ball}` is cricket notation. `ball` is the legal-ball number (1..6); a wide bowled first in an over is `0.1` and so is the re-bowled delivery.
- `seq` is per match, strictly increasing and gap-free, never reset (not even when the always-live `demo` match loops into a new game).
- Runs: `runs` = off the bat, `extras` = wides/no-balls/byes/leg-byes, `total = runs + extras`. Overs and run rate use **legal balls only** (wides and no-balls do not count).
- Retention: the last 2 games of a match are kept (a game averages about 230 deliveries, measured over 1,000 simulated games with `npm run calibrate`). Older balls are pruned.
- Match ids match `^[a-z0-9][a-z0-9_-]{0,63}$`; anything else is `404 match_not_found`.

## System

| Method + path | Auth | Response |
|---|---|---|
| `GET /api/health` | - | `{ "status": "ok" }` (exactly this; for load balancers and graders) |
| `GET /api/ready` | - | `{ status: "ok" \| "degraded", instance, uptimeSeconds, db: { kind: "pg" \| "pglite", ok }, bus: { kind: "local" \| "redis", healthy }, limiter: "memory" \| "redis", sim: { enabled, intervalMs, running: string[], failures, lastBallMsAgo }, connections: { connections, matches: { <id>: { clients, lastSeq, ring } } }, ai: { providers: [{ id, model, available, ok, errors, rateLimited, avgLatencyMs }], commentary: { enabled, queueDepth, upgraded, templateKept, dropped, rejected, ..., providers: [full router state: tokens, openForMs, lastError, adaptations] } }, push: {...} }` - `degraded` when the database or the Redis subscription is unhealthy; the HTTP status is 503 when the database is down and 200 for a Redis-only problem |
| `GET /api/config` | - | `{ matchId, features: { ai, push, redis }, vapidPublicKey, limits: { chat: { limit, windowMs } }, version }` |

## Auth (M1)

| Method + path | Body | Success | Errors |
|---|---|---|---|
| `POST /api/auth/signup` | `{ email, password (8-128), name? (max 50) }` | `201 { token, user }` | `400 validation_error`, `409 email_taken`, `422 name_blocked`, `429` |
| `POST /api/auth/login` | `{ email, password }` | `200 { token, user }` | `400 validation_error`, `401 invalid_credentials`, `429` |
| `GET /api/auth/me` | - | `200 { user }` | `401 unauthorized` |

`user` is `{ id, email, name, role: "fan" | "admin", createdAt }`. `name` defaults to the part of the e-mail before `@` and goes through the same rule-based abuse filter as chat.
The token is an HS256 JWT (`sub` = user id) valid for `JWT_TTL_SECONDS` (default 7 days).
**Roles are enforced on the server**: the role is looked up from the database (cached for up to 10 s per instance), never trusted from the token, and a `role` field in the signup body is ignored. Fans get `403 admin_only` on admin routes.
Throttling: 120 sign-up/login requests per minute per IP, and 10 failed logins per 5 minutes per e-mail.

## Matches (M2)

| Method + path | Response |
|---|---|
| `GET /api/matches` | `{ matches: MatchSummary[] }` (the always-live match, `id: "demo"`, comes first) |
| `GET /api/matches/:id` | `{ match: MatchSummary, serverTime }` |
| `GET /api/matches/:id/snapshot` | `{ serverTime, viewers, match, balls: Ball[] (current game), lastSeq, prediction: { open: PredictionWindow \| null }, summaries: InningsSummaryDTO[] }` - everything a client needs to render; then connect the WebSocket with `since=lastSeq` |
| `GET /api/matches/:id/balls?since=<seq>&limit=<n>` | `{ balls: Ball[] (seq > since, ascending), lastSeq, hasMore }` - `since` default 0, `limit` default 2000, max 5000 |
| `GET /api/matches/:id/scorecard` | `{ game, teams, innings: InningsCard[], current: InningsCard \| null, status: "not_started" \| "in_progress" \| "completed", result, lastSeq, chase: { target, runsNeeded, ballsLeft, requiredRate } \| null, oversPerInnings }` (see `GameState` in [`src/shared/scoreboard.ts`](../src/shared/scoreboard.ts)) |
| `GET /api/matches/:id/summaries?game=<n>` | `{ summaries: InningsSummaryDTO[] }` (AI innings summaries, exactly 3 highlights each; default = latest game that has any) |

`MatchSummary.score` and the scorecard are derived from the stored balls (the same `buildGameState()` runs on the server and in the browser), so the scoreboard is correct to the ball by construction.
Unknown match: `404 match_not_found`. Bad query (`since=-1`): `400 validation_error`.

## Predictions (M4)

Fans predict how many runs the **next over** will score: bucket `0-5`, `6-10` or `11+`.
An over is locked the moment its first delivery is bowled (wides and no-balls included). One prediction per fan per over.
Scoring after the over completes (6 legal balls): **10** points for the right bucket, **3** for an adjacent bucket (`0-5` and `11+` are not adjacent), otherwise 0. Overs that will never be completed (innings ended mid-over, game over) are voided.

| Method + path | Auth | Body / query | Response |
|---|---|---|---|
| `POST /api/matches/:id/predictions` | yes | `{ innings: 1\|2, over: 0..oversPerInnings-1, bucket }` | `201 { prediction: PredictionDTO, window: PredictionWindow \| null }` |
| `GET /api/matches/:id/predictions/open` | optional | - | `{ game, open: PredictionWindow \| null, upcoming: [{ innings, over, prediction: PredictionDTO \| null }] }` (next 3 overs; `prediction` filled when signed in) |
| `GET /api/matches/:id/predictions/mine?limit=` | yes | `limit` default 30, max 100 | `{ predictions: PredictionDTO[] (newest first), rank: LeaderboardEntry \| null }` |
| `GET /api/matches/:id/leaderboard?limit=` | optional | `limit` default 50, max 200 | `{ leaderboard: LeaderboardEntry[], me: LeaderboardEntry \| null, updatedAt }` |

Leaderboard order: points, then correct predictions; equal scores share a rank.
Errors: `409 over_locked` (extra: `nextOpen`), `409 already_predicted`, `409 no_active_game`, `422 invalid_bucket | invalid_over | invalid_innings`, `400 validation_error`, `401`, `404`, `429` (30 predictions per 10 s per fan).

## Fan chat (M5)

| Method + path | Auth | Body | Response |
|---|---|---|---|
| `GET /api/matches/:id/chat?limit=&before=` | - | `limit` 1..200 (default 50), `before` = message id | `{ messages: ChatMessageDTO[] }` (oldest first) |
| `POST /api/matches/:id/chat` | yes | `{ text (1-280 after whitespace is collapsed) }` | `201 { message: ChatMessageDTO, moderation: { checkedBy: "rules" \| "rules+llm", llmChecked } }` |

New messages are also pushed to every connected socket as a `chat` frame.
Errors: `400 empty_message | message_too_long | invalid_text`, **`422 blocked_by_moderation`** (extra: `category`, `source`: `rules` or `llm`), **`429 rate_limited`** (at most 5 *accepted* messages per 10 s per fan and match; `Retry-After` header plus `retryAfterMs` / `retryAfterSeconds` in the body), **`429 chat_room_busy`** (the match as a whole is over `CHAT_ROOM_RATE_LIMIT` messages per `CHAT_ROOM_RATE_WINDOW_MS`, default 200 per 10 s; same `Retry-After` fields; the fan's own allowance is not used up). A blocked message hands its rate-limit slot back; a separate guard of 20 attempts per 10 s caps even blocked messages. `401`, `404`.

## Ask the match (M6b)

`POST /api/matches/:id/ask` `{ "question": "who is the top scorer?" }` (auth optional; 60 questions per minute per user or IP) ->
`200 AskResponse`: `{ answer, intent, refused, grounded, asOfSeq, plannedBy: "rules" | "llm" | "none", phrasedBy: "template" | "llm", facts }`.
Numbers in `answer` come from aggregates over the stored balls of the current game, never from the model; `facts` is the structured data they were computed from; `asOfSeq` is the last ball the answer includes.
Questions the data cannot answer (future, other matches, career stats, opinions, unknown players, prompt injection) get a normal `200` with `refused: true`, `intent: "unanswerable"` and no digits in the text.
Errors: `400 invalid_question` (not a string, empty, or over 300 characters), `404`, `429`. Details: [AI.md](AI.md#ask-the-match-m6b).

## Catch me up

`GET /api/matches/:id/catchup` (public, `Cache-Control: no-store`; shares the Ask limit: 60 per minute per user or IP) ->
`200 CatchUpDTO`: `{ game, innings, fromOver, toOver, battingTeam, score, headline, points: string[3], source: "llm" | "template", lastSeq }`.
It covers up to the last 5 closed overs of the current innings (all closed overs when fewer). Over numbers count from 1; `score` is the score at the end of `toOver`; `lastSeq` is the last ball of `toOver`. When no over has closed yet (or there is no ball), `points` is `[]`, `fromOver`/`toOver` are 0 and `source` is `template`.
Errors: `404`, `429`. Details: [AI.md](AI.md#catch-me-up).

## Admin

`POST /api/matches/:id/simulate` - **admin only** (`401` without a token, `403 admin_only` for a fan; 30 calls per 10 s).
Body (all optional): `{ balls?: 1..60 (default 1), event?: "dot"|"single"|"two"|"three"|"four"|"six"|"wicket"|"wide"|"noball"|"bye"|"legbye", restart?: boolean, overs?: 1..20 }`.
Delivers the next ball(s) immediately and returns `200 { ok: true, matchId, balls: Ball[], lastSeq }`.
`restart: true` abandons the current game and starts the next fixture; on its own it delivers no ball (add `balls` > 1 or an `event` to bowl in the same call).
For an unknown id of 2-64 characters matching `^[a-z0-9][a-z0-9_-]*$` the admin creates a manual match (no automatic ticking; `overs` is honoured at creation). A one-character id is `400 invalid_match_id`.

## Web push (bonus)

| Method + path | Auth | Body | Response |
|---|---|---|---|
| `GET /api/push/key` | - | - | `{ enabled, publicKey }` |
| `POST /api/push/subscribe` | optional | `{ subscription: { endpoint, keys: { p256dh, auth } }, matchId?, events?: ["wicket"] }` | `201 { ok: true }` |
| `POST /api/push/unsubscribe` | - | `{ endpoint }` | `200 { ok: true }` |
| `POST /api/push/test` | - | `{ endpoint }` | `200 { ok: boolean }` (sends a test notification to a stored subscription) |

Errors: `400 invalid_subscription | invalid_events | invalid_match`, `404 match_not_found`, `409 subscription_limit` (50,000 per match), `422 push_disabled`, `429` (per IP: 20 subscribes / 30 unsubscribes / 5 tests per minute). Only `https://` endpoints on public hosts are accepted. A wicket notifies each subscriber at most once every 20 s.

## WebSocket (M3)

`GET /ws?matchId=<id>&since=<seq>` defaults to match `demo`. The stream is public. To receive private prediction results, pass `['krikbuzz.v1', 'bearer.' + token]` as the second argument to the WebSocket constructor. The server selects only `krikbuzz.v1`. Query-string tokens are ignored. Use WSS and exclude the protocol header from proxy logs.

- With `since=<seq>`: the server first sends **every ball with seq > since in order**, then live ones, with no gaps and no duplicates (live balls arriving during the replay are queued and flushed afterwards). Without `since`: live only. There is no hello frame: the first frame is the first missed (or first live) ball.
- If `since` is ahead of the server, more than `WS_MAX_REPLAY` (5000) balls behind, or older than the retained history, you get `{ "type": "resync", "matchId", "reason": "since_ahead_of_server" | "too_far_behind" | "history_pruned", "lastSeq" }` and then live balls from `lastSeq`; reload the snapshot to rebuild state.
- Every ball is a JSON text frame `{ "type": "ball", "seq": <int>, ... }` - the same object `GET /balls` returns (only `commentary` / `commentarySource` can differ while an AI line is being upgraded).
- Other frames (`ServerEvent` in `src/shared/types.ts`; they carry no sequence number and are not replayed): `commentary` (LLM upgrade of a ball's line: `{ seq, text, source }`), `chat`, `over` (after each completed over, with the next open prediction window), `leaderboard` (top 20 after an over is scored), `prediction_result` (to you only), `innings_summary`, `status` (a game ended), `viewers`, `resync`, `pong`.
- `viewers`: `{ "type": "viewers", "matchId", "viewers": <int> }`, the number of sockets on the instance you are connected to (with several instances each reports its own count). Sent at most once per match every 5 s and only when the count changed, so a quiet match may send none; the same number is in `GET /snapshot` and `GET /api/matches/:id`. It is skipped for clients that are replaying or have a backlog, so it never delays a ball. Keep a slow poll as a fallback (the web app polls every 60 s).
- Send the text `ping` to receive `{ "type": "pong", "t": <ms> }`. The server also sends protocol-level pings every 20 s and drops connections that miss two in a row. Client messages are limited to 1 KB and 50 per second.
- Close codes: `1013` slow consumer (more than `WS_MAX_BUFFERED_BYTES` buffered; reconnect with the last `seq`), `1008` flooding, `1011` replay failed or the match could not be loaded, `1001` server shutting down.
- Upgrade failures are plain HTTP responses: `400 invalid_since`, `404 match_not_found`, `429 too_many_connections` (`WS_MAX_PER_IP`).

## Error codes

| Status | `error` | When |
|---|---|---|
| 400 | `validation_error` | Body or query failed validation; `details: [{ path, message }]` lists the fields |
| 400 | `invalid_question`, `empty_message`, `message_too_long`, `invalid_text`, `invalid_match_id`, `invalid_subscription`, `invalid_events`, `invalid_match`, `invalid_input` | Specific input problems (see the routes above) |
| 401 | `unauthorized`, `invalid_credentials` | Missing or invalid token; wrong e-mail or password |
| 403 | `admin_only` | A fan called an admin route |
| 404 | `match_not_found`, `not_found` | Unknown match; unknown route |
| 409 | `email_taken`, `over_locked`, `already_predicted`, `no_active_game`, `subscription_limit` | State conflicts |
| 422 | `blocked_by_moderation`, `name_blocked`, `invalid_bucket`, `invalid_over`, `invalid_innings`, `push_disabled` | Well-formed but not acceptable |
| 429 | `rate_limited` | Includes `retryAfterMs`, `retryAfterSeconds` and a `Retry-After` header |
| 4xx | other | Parser errors from Fastify (for example an oversized body) keep their status; the code is the lower-cased Fastify code |
| 500 | `internal_error` | Unexpected failure; details are only in the server log |
