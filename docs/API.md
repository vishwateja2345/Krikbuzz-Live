# Krikbuzz Live - API and WebSocket reference

Base URL: same origin as the web app (`https://<host>`). JSON everywhere. Authenticated routes need `Authorization: Bearer <token>`.
Errors always look like `{ "error": "<code>", "message": "<human text>", ...extra }`.
Types referenced below live in [`src/shared/types.ts`](../src/shared/types.ts).

## Conventions

- `over` is **0-based** (over 0 is the first over, like Cricsheet). `${over}.${ball}` is cricket notation. `ball` is the legal-ball number (1..6); a wide bowled first in an over is `0.1` and so is the re-bowled delivery.
- `seq` is per match, strictly increasing, never reset (not even when the always-live `demo` match loops into a new game).
- Runs: `runs` = off the bat, `extras` = wides/no-balls/byes/leg-byes, `total = runs + extras`. Overs and run rate use **legal balls only** (wides and no-balls do not count).
- Retention: the last 2 games of a match are kept (about 480 balls each). Older balls are pruned.

## System

| Method + path | Auth | Response |
|---|---|---|
| `GET /api/health` | - | `{ "status": "ok" }` (exactly this) |
| `GET /api/ready` | - | `{ status, instance, uptimeSeconds, db, bus, redis, sim, connections, ai: { providers: [...] } }` |
| `GET /api/config` | - | `{ matchId, features: { ai, push, redis }, vapidPublicKey, limits: { chat: { limit, windowMs } }, version }` |

## Auth

| Method + path | Body | Success | Errors |
|---|---|---|---|
| `POST /api/auth/signup` | `{ email, password (8-128), name (1-50) }` | `201 { token, user }` | `400 validation_error`, `409 email_taken`, `422 name_blocked`, `429` |
| `POST /api/auth/login` | `{ email, password }` | `200 { token, user }` | `401 invalid_credentials`, `429` |
| `GET /api/auth/me` | - | `200 { user }` | `401` |

`user` is `{ id, email, name, role: "fan" | "admin", createdAt }`. Roles are enforced on the server (the role is re-read from the database on every request). A `role` field in the signup body is ignored.

## Matches

| Method + path | Response |
|---|---|
| `GET /api/matches` | `{ matches: MatchSummary[] }` (the always-live match has `id: "demo"`) |
| `GET /api/matches/:id` | `{ match: MatchSummary, serverTime }` |
| `GET /api/matches/:id/snapshot` | `{ match, balls: Ball[] (current game), lastSeq, serverTime, prediction: { open: PredictionWindow \| null }, viewers, summaries: InningsSummaryDTO[] }` - everything a client needs to render, then connect the WebSocket with `since=lastSeq` |
| `GET /api/matches/:id/balls?since=<seq>&limit=<n>` | `{ balls: Ball[] (seq > since, ascending), lastSeq, hasMore }` - every ball after `seq` (default `since=0`, `limit` max 5000) |
| `GET /api/matches/:id/scorecard` | `{ game, status, result, teams, innings: InningsCard[], chase }` (see `GameState` in `src/shared/scoreboard.ts`) |
| `GET /api/matches/:id/summaries?game=<n>` | `{ summaries: InningsSummaryDTO[] }` (AI innings summaries, 3 highlights each) |

Unknown match: `404 match_not_found`.

## Predictions (M4)

Fans predict how many runs the **next over** will score: bucket `0-5`, `6-10` or `11+`.
An over is locked the moment its first delivery is bowled (wides and no-balls included). One prediction per fan per over.
Scoring after the over completes: **10** points for the right bucket, **3** for an adjacent bucket, otherwise 0. Overs cut short (innings ended mid-over) are voided.

| Method + path | Auth | Body / query | Response |
|---|---|---|---|
| `POST /api/matches/:id/predictions` | yes | `{ innings: 1\|2, over: 0..19, bucket }` | `201 { prediction: PredictionDTO, window: PredictionWindow \| null }` |
| `GET /api/matches/:id/predictions/open` | optional | - | `{ game, open: PredictionWindow \| null, upcoming: [{ innings, over, prediction: PredictionDTO \| null }] }` (next 3 overs; `prediction` filled when signed in) |
| `GET /api/matches/:id/predictions/mine?limit=` | yes | - | `{ predictions: PredictionDTO[], rank: LeaderboardEntry \| null }` |
| `GET /api/matches/:id/leaderboard?limit=` | optional | `limit` default 50, max 200 | `{ leaderboard: LeaderboardEntry[], me: LeaderboardEntry \| null, updatedAt }` |

Errors: `409 over_locked` (extra: `nextOpen`), `409 already_predicted`, `422 invalid_bucket | invalid_over | invalid_innings`, `409 no_active_game`, `404`.

## Fan chat (M5)

| Method + path | Auth | Body | Response |
|---|---|---|---|
| `GET /api/matches/:id/chat?limit=&before=` | - | - | `{ messages: ChatMessageDTO[] }` (oldest first) |
| `POST /api/matches/:id/chat` | yes | `{ text (1-280) }` | `201 { message: ChatMessageDTO, moderation: { checkedBy, llmChecked } }` |

Errors: `400 empty_message | message_too_long | invalid_text`, **`422 blocked_by_moderation`** (extra: `category`, `source`), **`429 rate_limited`** (5 accepted messages per 10 s per fan; `Retry-After` header and `retryAfterSeconds` in the body).

## Ask the match (M6b)

`POST /api/matches/:id/ask` `{ "question": "who is the top scorer?" }` (auth optional, rate limited per user/IP) ->
`200 AskResponse`: `{ answer, intent, refused, grounded, asOfSeq, plannedBy, phrasedBy, facts? }`.
Numbers in `answer` come from SQL/aggregates over the stored balls, never from the model. Questions the data cannot answer
(future, other matches, career stats, opinions) get a refusal with `refused: true`. `400 invalid_question`, `429`.

## Admin

`POST /api/matches/:id/simulate` - **admin only** (`401` without a token, `403` for a fan).
Body (all optional): `{ balls?: 1..60 (default 1), event?: "dot"|"single"|"two"|"three"|"four"|"six"|"wicket"|"wide"|"noball"|"bye"|"legbye", restart?: boolean }`.
Delivers the next ball(s) immediately and returns `200 { ok: true, balls: Ball[] }`. For an unknown id that matches `^[a-z0-9][a-z0-9_-]{1,40}$` the admin creates a manual match (no automatic ticking).

## Web push (bonus)

| Method + path | Auth | Body | Response |
|---|---|---|---|
| `GET /api/push/key` | - | - | `{ enabled, publicKey }` |
| `POST /api/push/subscribe` | optional | `{ subscription: { endpoint, keys: { p256dh, auth } }, matchId?, events?: ["wicket"] }` | `201 { ok: true }` |
| `POST /api/push/unsubscribe` | - | `{ endpoint }` | `200 { ok: true }` |
| `POST /api/push/test` | - | `{ endpoint }` | `200 { ok: boolean }` (sends a test notification) |

## WebSocket (M3)

`GET /ws?matchId=<id>&since=<seq>[&token=<jwt>]` (upgrade). `matchId` defaults to `demo`. Public: no token needed; a valid token only lets the server send you your own `prediction_result` events.

- With `since=<seq>`: the server first sends **every ball with seq > since in order**, then live ones, with no gaps and no duplicates (live balls arriving during the replay are queued and flushed afterwards). Without `since`: live only.
- If `since` is ahead of the server or more than `WS_MAX_REPLAY` balls behind, you get `{ "type": "resync", ... }` instead; reload the snapshot.
- Every ball is a JSON text frame `{ "type": "ball", "seq": <int>, ... }` - the same object `GET /balls` returns.
- Other frames (`ServerEvent` in `src/shared/types.ts`): `commentary` (LLM upgrade of a ball's line: `{ seq, text, source }`), `chat`, `over`, `leaderboard`, `prediction_result` (to you only), `innings_summary`, `status`, `resync`, `pong`.
- Send the text `ping` to receive `{ "type": "pong", "t": <ms> }`. The server also sends protocol-level pings every 20 s and drops dead connections.
- Slow consumers (more than ~1 MB buffered) are closed with code `1013`; reconnect with the last `seq` and replay.
