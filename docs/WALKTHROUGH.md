# Walkthrough: the three big questions, and twelve more

Honest answers with code pointers. Numbers marked *measured* come from runs on the author's laptop (local, indicative); the full load-test numbers live in [BENCHMARKS.md](BENCHMARKS.md).

## 1. How does a reconnecting fan get missed balls?

**Contract.** The client connects to `/ws?matchId=demo&since=<last seq it holds>`. The server sends every ball with `seq > since` in order, then live balls, with no gap and no duplicate. Ball frames are the same objects `GET /balls` returns.

**Client** ([`live/socket.ts`](../src/web/live/socket.ts), [`live/LiveProvider.tsx`](../src/web/live/LiveProvider.tsx), [`live/reducer.ts`](../src/web/live/reducer.ts)):
1. Paint the offline copy from IndexedDB if there is one (marked stale), then `GET /snapshot` and apply it (`applySnapshot` never rewinds a newer state).
2. Open the socket. `buildUrl()` is called on **every** attempt, so `since` is always the freshest `lastSeq`.
3. Reconnect with jittered exponential backoff (500 ms doubling to 15 s), immediately on `online` and when the tab becomes visible; a 15 s silence watchdog and a 10 s `ping` catch connections that die silently.
4. The reducer applies a ball only if `seq == lastSeq + 1`. `seq <= lastSeq` is a duplicate and is dropped; a larger jump is a gap: the ball is not applied and the snapshot is reloaded (at most every 2 s). A `resync` frame does the same.

**Server** ([`Hub.attach` and `Hub.catchUp`](../src/server/realtime/hub.ts)):
1. `http/ws.ts` validates `since` (400), the per-IP cap (429) and the match (404), and reads the optional token.
2. `attach` loads the match's ring buffer (newest 1200 balls) if cold, then registers the client in `mode = 'replay'` with an empty queue **before** reading anything, so no live ball can slip past.
3. `catchUp` reads `ballsSince(c.lastSeq)`: from the ring when it provably covers the range (contiguous and starting at or before `since + 1`), otherwise from the database (identical reads in flight, as in a mass reconnect, share one query). It sends each ball in order and advances `c.lastSeq`, in corked bursts (one TCP write per burst, ball frames serialised once and shared), each burst a slice of at most 4 ms of work per event-loop turn so a reconnect storm cannot starve live balls, pausing while the socket buffer is more than half of `WS_MAX_BUFFERED_BYTES`.
4. Balls that arrived meanwhile sit in `c.queue`. The loop sorts the queue, drops anything `<= lastSeq`, sends the head while it equals `lastSeq + 1`, and re-reads on a hole. When the queue is empty and `c.lastSeq` has reached the runtime's newest seq (a shared database read can predate this client's attach, which earns another round from memory) it sets `mode = 'live'`; there is no `await` between that check and the flip, so in single-threaded JavaScript nothing can slip in between.
5. In live mode a ball is sent only if `seq == c.lastSeq + 1`.

| Race or failure | What stops it |
|---|---|
| Live ball arrives during the replay | Queued per client, flushed in order afterwards |
| Ball arrives just before going live | Queue re-checked synchronously; check and flip have no `await` between them |
| Database read shared with an earlier client predates this client's attach | Not live until `c.lastSeq` has reached the runtime's newest seq; otherwise another round, read from memory |
| Same ball twice (replayed and queued, bus duplicate) | `head.seq <= lastSeq` is dropped; `ingestBall` ignores seqs already in the ring; the client reducer ignores them again |
| Hole in the live stream (Redis dropped or reordered a message) | `ball.seq > lastSeq + 1`: that client flips to replay and `catchUp` reads the missing range from the ring or the DB |
| Last message lost and no later ball | `Hub.watchdog` polls the DB when a match with viewers has had no ball for 3 s |
| Client claims a seq this instance has not heard of yet | `isAhead` asks the DB (`matches.last_seq`) before answering `resync` |
| Too far behind (`WS_MAX_REPLAY`), history pruned, client ahead of the DB | `resync` frame (`too_far_behind`, `history_pruned`, `since_ahead_of_server`), then live; the client reloads the snapshot |
| Slow reader | `waitDrained` bounds the wait to one ping interval, then close 1013; it replays by seq when it returns |
| Replay does not converge (50 rounds) | Close 1011; the client reconnects |

**Evidence.** Measured against a running server: `since=lastSeq-3` delivered the 3 missed balls within 3 ms and then live balls every 2.5 s; `since` far ahead answered `resync` (`since_ahead_of_server`); `since=0` returned every retained ball contiguously; with two instances, a client moved from the killed instance to the other with `since=25` received 26..31 in order. Automated: `scripts/smoke.mjs` (`ws: replay`), `scripts/loadtest-ws.ts` (order, completeness and reconnect-replay checks with `--churn`), and [`test/unit/hub.test.ts`](../test/unit/hub.test.ts) including a randomised drop/reorder/reconnect/slow-reader suite, plus [`test/unit/hubPerf.test.ts`](../test/unit/hubPerf.test.ts) (corked bursts, one database read for simultaneous replays, a client not stranded behind a shared read, a mass replay spread over many loop turns).

**Honest limits.** Only `ball` frames are sequenced. `chat`, `over`, `leaderboard`, `commentary` and `prediction_result` are best-effort: a client that was offline misses them and recovers through the snapshot and REST reads (chat history, leaderboard). The ring is per instance and in memory; a cold instance reads the DB.

## 2. How do you stop the AI from inventing stats?

**Principle: the model never supplies a fact.** It either rewords facts that code computed, or chooses among tools that code runs; deterministic code then checks the result. Anything that fails a check is replaced by a deterministic template. Details: [AI.md](AI.md).

**Commentary (M6a)**
- Every ball is committed with a **template line** built only from the ball's fields (`ai/templates.ts`), so the live feed never waits for an LLM.
- Afterwards a background worker batches up to 6 balls into one request. The model sees a JSON of verified facts per ball (`deliveryFacts`) and rules, but the prompt is not the defence.
- Each returned line must pass `validateCommentaryLine` ([`ai/validators.ts`](../src/server/ai/validators.ts)): clean format (one line, no emoji, markdown, URLs), no unsupported claims (records, crowd, weather, reviews, career, "again", "in a row"...), event consistency (a four is not a six, no dismissal words on a non-wicket, a wide must be called a wide), every number a fact **and attached to the right unit**, only names and teams of that delivery, no invented proper nouns, and shot, direction and delivery wording only if the facts contain it.
- Rejected: `Mukherjee smashes 57 off the over` (`number_not_in_facts:57`), `Mukherjee makes it his third four in a row` (`unsupported_claim`), `SIX!` on a four (`event_mismatch`), `Mukherjee is caught at long-on` on a non-wicket (`event_mismatch`), `The crowd erupts` (`unsupported_claim:crowd`), `pulls it through midwicket` when the shot was a sweep (`direction_not_in_facts`). All were run through the real validator; more in AI.md.

**Ask the match (M6b)** ([`ai/ask/`](../src/server/ai/ask))
1. A **rule parser** (English plus Hinglish, typo tolerant) turns the question into one of 23 intents (or `unanswerable`); refusals come first (prompt injection, SQL or markup, predictions, other matches, career stats, opinions, rules, weather and venue, unknown players or teams).
2. If the rules do not recognise it, an **LLM planner** may only return an intent from the closed list plus parameters; every player and team is resolved against this game's roster or the question is refused.
3. A **tool** computes the facts from the stored balls of the current game (the same `buildGameState` the scoreboard uses). A **template** writes the answer.
4. Optional **polish**: the LLM may reword the template; `verifyPolish` accepts it only if the numbers are identical and in the same order, no new names, claim words or number words appear, negations are unchanged and no name was dropped.
5. **Safety net**: `answerIsGrounded` requires every number in the final text to occur in the facts, else the answer becomes a refusal.

| Part | Deterministic | LLM |
|---|---|---|
| Understanding the question | Rules (first) | Planner for unrecognised phrasing; can only pick a tool |
| Numbers and names | Always (tools over SQL rows) | Never |
| Wording | Templates | Optional rephrase, verified |
| Refusals | Rules and tool results | A planner "unanswerable" verdict also refuses |

**Residual risks (known, not fixed).**
- Commentary role checks are pattern based. `role_mismatch` rejects a name next to a job it does not do on that delivery (the fielder named as the batter who is out, the bowler as the catcher, the non-striker given out, "bowled by" on a caught dismissal, `Goud to Mukherjee` reversed, a bowler "defending"). A line that words the same mistake in a way the patterns do not cover (a name separated from its verb by a comma or several words) is still accepted. Innings summaries and catch-up carry no per-delivery roles, so they get only the name, number and proper-noun checks.
- An unknown capitalised word at the start of a sentence (or shouted in capitals) is rejected unless it is a known name, team or an ordinary English or cricket word from a fixed list (`ai/starters.ts`, plus adverbs and gerunds ending in `-ly` and `-ing`). That list can reject an unusual but harmless opener; the line then keeps the template.
- The Ask planner can route to a valid but different tool than the fan meant; the answer is still true (and names its team and innings) but may not answer the question. `asOfSeq` shows which ball it reflects.
- Rewording can shift emphasis without changing a number; claim words and negations are policed, tone is not.
- Moderation fails open on the LLM layer: with no budget or an outage only the rules decide.

## 3. What breaks first at 100,000 fans?

Ball traffic is tiny (about 0.4 balls per second, one write each). What scales with fans is the fan-out and the reads fans trigger. Ranked by how soon it fails, assuming enough WebSocket instances are added:

| # | Breaks | Why | Already in place | Next step |
|---|---|---|---|---|
| 1 | **Postgres CPU at every over boundary** | Each `over` frame makes signed-in fans on the Predict screen refetch `predictions/open`, `predictions/mine` and `leaderboard` ([`PredictPanel`](../src/web/features/predict/PredictPanel.tsx), [`LeaderboardPanel`](../src/web/features/leaderboard/LeaderboardPanel.tsx)), all at the same moment, every ~15 s. `mine` and `leaderboard` call `rankOf`, a window function over the whole match leaderboard: *measured* 70 ms per call at 100,001 rows on local Postgres 16 (top-50 67 ms). Cost is O(rows) per call, so O(fans²) per over | Scoring is one set-based statement. **Fixed:** `rankOf` now counts only the rows strictly ahead (more points, or equal points and more correct) with two range counts on the new index `leaderboard_rank_idx2 (match_id, points desc, correct desc)`, migration 2. Ties still share a rank, and a test checks it against the old window query on random boards (the new query has not been re-timed here; 12.6 ms was the figure for an index range count in the earlier test). The top-N read is single-flight: simultaneous callers share one query, and the result is reused for 750 ms until an over is scored | Push the fan's own rank in `prediction_result` (the field exists and is sent as `null`), jitter the refetch, micro-cache public GETs at the CDN; a Redis sorted set if the range count is still too slow |
| 2 | **Chat broadcast amplification** | Each accepted message is sent to every socket. The 5 per 10 s limit bounds a fan, not the room: 1% of fans at the limit is 500 messages/s, i.e. 50 million frame sends per second at 100k sockets | Per-fan limit, 280 characters, per-socket backpressure, newest-500 retention. **Added:** a room cap, `CHAT_ROOM_RATE_LIMIT` messages per `CHAT_ROOM_RATE_WINDOW_MS` per match across all fans (default 200 per 10 s, so at most 20 broadcasts per second per match; 0 turns it off). Over it, a fan gets `429 chat_room_busy` with `Retry-After` and keeps their own allowance. The count is shared across instances with Redis, per instance without | Sampling, shard fans into rooms, batch chat frames every few hundred ms |
| 3 | **WebSocket egress and event-loop CPU** | A ball frame averages 756 B (*measured*): 100k sockets is about 76 MB per ball, 30 MB/s or roughly 240 Mbit/s sustained, plus commentary and over frames. One Node process cannot do that and hold 100k sockets: [BENCHMARKS.md](BENCHMARKS.md) measured about 7 microseconds of server CPU per client per ball (70-90 ms of event loop per ball at 10,000 clients on one instance), which extrapolates linearly (arithmetic, not a measurement) to 0.7-0.9 s per ball at 100,000 | One `JSON.stringify` per ball per instance (`frameOf` cache), no per-fan DB work, compression off, ring buffer replay in corked bursts, sliced heartbeat, slow-consumer drop, Redis fan-in so Redis load is O(instances) | 10-20 instances behind an L4 load balancer; measure the per-instance ceiling with `npm run loadtest`; dedicated socket tier if needed |
| 4 | **Connection and per-IP limits, reconnect storms** | `WS_MAX_PER_IP` (1000) and the sign-up limit (120 per minute per IP) can reject real fans behind carrier-grade NAT or stadium Wi-Fi. After a restart every client calls `/snapshot` (gzip per request) and re-attaches | Backoff with jitter, ring replay without DB reads (a mass replay that must read the DB shares one query), replay time-sliced to 4 ms per loop turn, snapshot cached per ball version | Raise or re-key the limits, cache the gzip body per version, CDN in front of `/snapshot` |
| 5 | **Polling the match row** | Every client polled `GET /api/matches/:id` every 15 s for the viewer count: about 6,700 uncached DB reads per second at 100k fans (*measured* ceiling on this laptop: 4.9k req/s on PGlite, 16k req/s on Postgres 16) | **Fixed:** the count is pushed as a `viewers` frame, at most one per match every 5 s and only when it changed. It is never sent to a client that is replaying or has more than a quarter of `WS_MAX_BUFFERED_BYTES` queued, and it is not part of the ball sequence. The client keeps a 60 s poll as a fallback for servers that do not push it and for when the socket is down. With several instances each reports **its own** socket count, not a total (as `GET /api/matches/:id` always did); a true total would need a Redis counter per instance and was not added | Sum the per-instance counts through Redis if one number for the whole match matters |
| 6 | **Hot `matches` row** | Every ball takes `FOR UPDATE`, every prediction `FOR SHARE`; shared row locks use multixact bookkeeping that gets costly under very high concurrency (reasoned, not measured) | Short transactions; shared locks do not block each other | Accept predictions against a cached window with a conditional insert, or shard by game |
| 7 | **LLM quota** | The default per-provider budgets are 9 to 15 requests per minute for Gemini, Groq and OpenRouter (`*_RPM`), sized for free tiers | Commentary cost is per ball (one call per ~15 s), not per fan; token buckets keep 40% for interactive work; templates and rules always answer | Paid tier or a self-hosted model for Ask and moderation |

The ranked list above assumes enough socket instances are added. Where a single instance degrades first, measured on a laptop with the load generators on the same machine, is in [BENCHMARKS.md](BENCHMARKS.md); `fly.toml` caps connections as a guard (a configured value, not a measurement). The zero-config PGlite database is one process and cannot be shared, so any multi-instance deployment needs Postgres plus Redis ([SCALING.md](SCALING.md)).

## Twelve more questions

1. **Why 0-based overs?** It matches Cricsheet-style data and makes `over` an array index, while `${over}.${ball}` stays the cricket notation (`4.3` is over index 4, third ball, after 4 completed overs and 3 balls). The UI shows `over + 1`. Fans who say "5th over" to Ask are mapped to index 4. It is stated in [API.md](API.md#conventions) and `shared/types.ts`.
2. **Why leaderless ticking?** Leader election adds a failover delay and a split-brain risk. Every instance runs the same timer and the database arbitrates per time slot (`FOR UPDATE` plus `last_tick_slot` plus the DB clock). Two instances ticking at once is harmless. *Measured*: killing one of two instances delayed the next ball by 1.8 s and the stream stayed contiguous.
3. **Why PGlite?** `npm install && npm start` works with no database and still runs real Postgres (row locks, CTEs, jsonb, advisory locks), so tests and demos use the production SQL. It is one process with one connection: use `DATABASE_URL` for anything shared. The suites also run against real Postgres (`TEST_DATABASE_URL`).
4. **How can a prediction not be double-submitted or accepted late?** Unique key `(match, game, innings, over, user)` with `ON CONFLICT DO NOTHING`, and the `FOR SHARE` / `FOR UPDATE` interlock with the ball write ([ARCHITECTURE.md](ARCHITECTURE.md#6-prediction-lock-correctness)). *Measured*: six simultaneous posts split over two instances gave one `201` and five `409`.
5. **How does moderation resist prompt injection?** Rules decide first and cannot be argued with (normalisation defeats leetspeak, homoglyphs and zero-width text). The LLM can only add blocks, sees the message between random delimiters as data, must answer in a schema, and needs confidence of 0.6 or more to block. Regexes are bounded and tested against ReDoS inputs (`moderationReDoS.test.ts`).
6. **Why does the rate limit count accepted messages?** The slot is reserved atomically before moderation, so a burst cannot exceed 5, and handed back when the message is blocked, so a filter false positive does not lock a fan out. What costs fan-out is accepted messages; blocked attempts are capped separately (20 per 10 s) to protect the LLM budget. Eight parallel posts give five `201` and three `429` (smoke test).
7. **What is the retention policy?** `balls` and summaries: the last 2 games (about 460 balls), because the demo loops forever. Chat: newest 500 per match. `predictions`, `leaderboard` and `moderation_events` are not pruned: the leaderboard is cumulative per match, and prediction rows grow with fans times overs, which a long-running demo would eventually need to archive.
8. **How do you know the scoreboard is right to the ball?** It is never stored incrementally: `buildGameState` recomputes it from deliveries on server and client, with legal-ball overs, extras rules (byes not charged to the bowler) and free hits. `scoreboard.test.ts` compares it with a brute-force recomputation over simulated games.
9. **Why a per-match `seq` rather than timestamps or Redis Streams?** Gap detection needs a dense integer that no clock can disturb. It is assigned under the row lock, so it is gap-free, and the database stays the single source of truth; a stream would be a second one with its own retention.
10. **What if Redis or the writer dies?** The ball is already in Postgres. *Measured*: with Redis killed both instances reported `degraded` and no ball was lost on either; cross-instance latency rose from about 0 to between 0.4 and 3.4 s (the 3 s watchdog polls the DB). If the writer dies after COMMIT, the watchdog fans the ball out and the 5 s janitor scores its over.
11. **Why is the LLM never on the live path?** It is slow and rate limited. Commentary is a post-commit upgrade; chat moderation has a 3 s timeout and falls back to rules; Ask has a 6 s budget and falls back to templates or refusal; a breaker and token buckets stop hopeless calls.
12. **What are the main security choices?** Parameterised SQL only; zod validation; scrypt passwords; HS256 JWT with pinned issuer, audience and algorithm; roles read from the DB; Helmet CSP (`default-src 'self'`); 32 KB body and 1 KB WebSocket message limits; per-IP, per-user and per-socket limits; push endpoints must be public HTTPS hosts (SSRF guard); the `Authorization` header is redacted in logs. Trade-offs: the WebSocket takes the JWT as a `bearer.<token>` subprotocol (browsers cannot set headers; a query-string token is ignored), so proxy logs must not record `Sec-WebSocket-Protocol`, and tokens are stateless with no revocation list (7-day life by default). `TRUST_PROXY` is a hop count (`true` means 1): the client address is the entry that many hops from the right of `X-Forwarded-For`, so a client-written leftmost entry cannot be rotated to evade the per-IP limits; set it to the exact number of proxies in front of the app (regression tests in `test/security/proxy-ip.security.test.ts`).

## Code map for the walkthrough

| Question | Start here |
|---|---|
| How is a ball created? | `MatchService.deliver` ([`matches.ts`](../src/server/services/matches.ts)), `nextDelivery` ([`sim/engine.ts`](../src/server/sim/engine.ts)), `SimRunner.tick` ([`sim/runner.ts`](../src/server/sim/runner.ts)) |
| How does it reach fans? | `Hub.ingestBall`, `Hub.attach`, `Hub.catchUp`, `Hub.replayBalls`, `Hub.watchdog` ([`hub.ts`](../src/server/realtime/hub.ts)); `RedisBus` ([`bus.ts`](../src/server/realtime/bus.ts)); `LiveSocket`, `applyBall` ([`src/web/live`](../src/web/live)) |
| How is the scoreboard derived? | `buildGameState`, `buildInnings` ([`shared/scoreboard.ts`](../src/shared/scoreboard.ts)) |
| Predictions | `PredictionService.create` (lock), `scoreOver` (scoring), `reconcile` ([`predictions.ts`](../src/server/services/predictions.ts)); `OverProcessor.onBall` ([`overs.ts`](../src/server/services/overs.ts)) |
| Chat and abuse | `ChatService.post` ([`chat.ts`](../src/server/services/chat.ts)), `ModerationService.check`, `runRules` ([`ai/moderation*.ts`](../src/server/ai)), `Limiter` ([`rateLimit.ts`](../src/server/services/rateLimit.ts)) |
| LLM plumbing | `LlmRouter.run`, `completeJson`, `httpError` and `clientError` (what each status changes) ([`ai/llm.ts`](../src/server/ai/llm.ts)); signup and quirks per provider in [PROVIDERS.md](PROVIDERS.md) |
| Commentary grounding | `CommentaryService.runBatch`, `validateCommentaryLine` ([`ai/commentary.ts`](../src/server/ai/commentary.ts), [`validators.ts`](../src/server/ai/validators.ts)) |
| Ask the match | `AskService.compute` ([`ask/index.ts`](../src/server/ai/ask/index.ts)), `parseQuestion`, `runTool`, `verifyPolish`, `answerIsGrounded` |
| Auth | `requireAuth`, `requireAdmin` ([`http/helpers.ts`](../src/server/http/helpers.ts)), `hashPassword`, `TokenService`, `UserRepo.ensureAdmin` |

## Show it live

```bash
# 1. Replay: prints the 3 balls the client "missed", then live balls every 2.5 s (Node 22+; Ctrl-C to stop)
node -e 'fetch("http://localhost:8080/api/matches/demo/balls?limit=1").then(r=>r.json()).then(({lastSeq})=>{const w=new WebSocket("ws://localhost:8080/ws?matchId=demo&since="+(lastSeq-3));w.onmessage=e=>{const m=JSON.parse(e.data);if(m.type==="ball")console.log("seq",m.seq)}})'
# 2. State of one instance: database, bus, ticker, sockets per match, AI and push counters
curl -s localhost:8080/api/ready
# 3. The whole contract in a few seconds
node scripts/smoke.mjs http://localhost:8080
# 4. With the compose cluster: kill one instance, then Redis, and watch the stream (step 1 against :8081 or :8082)
docker compose stop app1        # the other instance keeps ticking; `docker compose start app1` rejoins
docker compose stop redis       # /api/ready turns "degraded"; balls still arrive (seconds later across instances)
```

Steps 1 to 3 were run against a local server. The kill and Redis drills were run as processes (results above); the `docker compose` form has the same effect but was not run here because Docker was unavailable.

