# Krikbuzz Live - load test and benchmark results

Measured on 26 Dec 2026 on one laptop. Every number below comes from a run that can be repeated with the commands in [section 11](#11-reproduce).
The load generators and the server share the machine, so absolute numbers are what a laptop does, not what a cloud VM does:
read them as ratios and as "where does it break", not as a capacity promise.

## Summary

* **The graders' test passes with a 400x margin.** 50 clients for 60 s with 20% churn: every ball reached every client, the spread between the first and the last client is p99 2.5 ms, the latency from the server's own ball timestamp p99 7.7-8.8 ms (limit: 1 s), 0 missing, 0 gaps, 0 duplicates (section 2).
* **Steady fan-out is cheap and linear: about 7 microseconds of CPU per client per ball.** One instance carries 10,000 WebSocket clients at 3-6% of a core, spread p50 51-64 ms, p95 62-101 ms (section 3). The cost is the kernel's socket write (53% of CPU in the profile), so there is no cheaper way to send a frame from Node, and the live path was left alone (section 8).
* **The first thing that breaks is mass arrival, not steady state.** 2,000 clients reconnecting together after a blip of 300 balls: 50-73% of their first connection attempts were reset (the macOS accept queue holds 128), p95 connect 2.1 s, 52-69% of a core (peak 104%) for 3.5 s, loop stalls of 214-559 ms. 500 clients asking for `since=0` ran 430-500 identical database queries (section 4, 5).
* **Five changes in `src/server/realtime/hub.ts` fix most of that** (same behaviour, same public API, existing tests green): a ball is serialized once, a replay is one corked write, replay work is cut into 4 ms event-loop turns, replays from the same point share one database read, pings are spread over the interval. Storm (N=300): failed first attempts 1,000-1,456 -> 207-439 (what is left is the kernel's accept queue), p95 connect 2.1 s -> 0.26-0.32 s, CPU 52-69% -> 15-27%, loop stall 214-559 ms -> 8-30 ms. `since=0` x 500: 430-500 database reads -> 3, failures 170-362 -> 0, p95 connect 0.7-4 s -> 1.5-3 ms, peak CPU 97-122% -> 17-23%; heartbeat stall at 10,000 clients 81-137 ms every 20 s -> at most 20-43 ms (section 8).
* **HTTP**: a trivial route serves 45,000 requests per second per core; **login is capped at about 115 per second per instance** (scrypt); the gzip'd snapshot costs 0.7-1.4 ms of CPU per request and a 300-ball `/balls` answer collapses throughput from 1,860 to 246 requests per second at 64 concurrent requests (section 6).
* **Two instances behind Redis**: no measurable overhead (a Redis hop is 0.03 ms; with the clients split, each instance's CPU halves and latency is the same on producer and follower). A 20 s Redis outage leaves the producer's fans untouched but delays the follower's fans by 0.8-5.7 s, in groups of 1-3 balls, because only the 3 s database watchdog is left (fix in section 10, step 10); the first normal ball comes 1.4 s after Redis is back. Killing an instance, producer or follower, loses no ball: the survivor claims the next slot at once and the 500 clients of the dead instance are back within 12 s with 0 missing and 0 gaps (section 7).
* **At 100,000 fans** the order of failure is reconnect storms, chat write amplification, an HTTP flash crowd on `/snapshot`, then the per-ball fan-out of 0.7 s on a single instance; the answer is 10-25 instances of 10,000-25,000 connections each, jittered client reconnects and a CDN in front of the read endpoints (sections 9 and 10).

## 1. Environment and methodology

| | |
|---|---|
| Machine | MacBook Air, Apple M5 (10 cores), 16 GB RAM, macOS 27.3, no thermal warning recorded by `pmset -g therm`; other work was running (load average 2-4 before each run, 4-8 right after a 10,000-client run) |
| Runtime | Node v22.24.0, `ws` 8.23.4, Fastify 5.12.10, `pg` 8.23.1, ioredis 5.11.1, PGlite 0.3.16, PostgreSQL 16.15, Redis 8.10.2, Caddy 2.11.9 |
| OS limits | `ulimit -n 65536` (the kernel caps a process at `kern.maxfilesperproc` = 61,440), `kern.ipc.somaxconn` = 128 (accept queue), ephemeral ports 49152-65535 (16,384 per address pair), TIME_WAIT 30 s |
| Server | private esbuild bundle of `src/server/index.ts` (same flags as `scripts/build-server.mjs`), run from a directory without `.env`: `SIM_INTERVAL_MS=2500 WS_MAX_PER_IP=100000 LOG_LEVEL=warn`, demo match ticking every 2.5 s. Default database is embedded PGlite (as in the dev command); runs marked "PG" use PostgreSQL 16 over TCP (pool of 10) |
| Starting state | every run starts from a clone of the same seeded database: 902 balls, 4 games, 414 balls retained (games 3 and 4); one ball is 742 bytes of JSON; `GET /snapshot` is 124 KB |
| WebSocket load | `scripts/loadtest-ws.ts` (one process per 2,500 clients above 2,500, because one Node generator cannot timestamp more than that without inflating the numbers; its own event-loop lag is printed in every run and stayed at p99 2-6 ms) |
| HTTP load | `scripts/bench-http.mjs` (closed loop, keep-alive, 1-4 generator processes, 8 s per level after 1 s warm-up; calibrated against ApacheBench in section 6) |
| Server-side numbers | a 1 Hz sampler preloaded into the server (`node --import`): `process.cpuUsage()`, memory, `monitorEventLoopDelay`, GC pauses and database query counters (appendix). `ps -o %cpu` is not used: on macOS it is a decayed average, not the current load |
| Repeats | every WebSocket scenario at least twice (runs `a` and `b`), reported separately; spread is per ball (last client minus first client, same clock) and, for multi-process runs, the worst process |

What the numbers do not include: TLS, a real network (loopback only: no latency, no packet loss, the kernel never has to push 750 B to a slow phone), a load balancer in the single-instance runs, LLM calls (no API keys: commentary stays on its templates), chat and predictions traffic (costed by arithmetic in section 9).
Two things inflate or deflate results on this machine and are visible in the raw runs: memory pressure (macOS compresses an idle process; the 10,000-client run `b` shows a 769 ms event-loop stall that run `a` does not have) and the accept queue of 128 (section 4).

## 2. Scenario 1: the graders' test (50 clients, 60 s)

`scripts/loadtest-ws.ts --clients 50 --duration 60` with the default 20% churn (10 clients drop their socket every few seconds and reconnect with `since=<last seq>`). Requirement: every ball reaches every client within 1 s.

| Run | Fan-out spread per ball p50 / p95 / p99 / max | Latency from `ball.ts` p50 / p95 / p99 / max | Reconnects (replay catch-up p95) | Integrity | Server CPU avg / max, loop stall max |
|---|---|---|---|---|---|
| a | 1.4 / 2.0 / 2.5 / 2.5 ms (24 balls) | 5.1 / 8.4 / 8.8 / 9.0 ms | 36 (0.1 ms) | 50/50 clients complete, 0 missing, 0 gaps, 0 duplicates, 0 resyncs | 1.4% / 12% of one core, 26 ms |
| b | 1.2 / 1.9 / 2.5 / 2.5 ms (24 balls) | 4.1 / 6.3 / 7.7 / 7.8 ms | 36 (0.2 ms) | same | 1.2% / 13%, 19 ms |
| final hub a | 1.3 / 2.2 / 2.4 / 2.4 ms (24 balls) | 4.3 / 6.3 / 7.0 / 7.3 ms | 32 (0.2 ms) | same | 1.4% / 13%, 28 ms |
| final hub b (a busier minute: loop stall 59 ms) | 1.7 / 5.6 / 10.4 / 10.4 ms (24 balls) | 7.0 / 12.3 / 24.6 / 24.8 ms | 36 (0.3 ms) | same | 1.7% / 9%, 59 ms |

The margin to the 1 s limit is about 400x on the spread (2.5 ms) and at least 40x in the worst run (24.8 ms from the server's timestamp, on a busy minute). "Latency from `ball.ts`" starts when the server stamps the ball (inside the database transaction), so it includes the commit, the broadcast and the loopback.

The same test with the commands as the graders type them (server from source with `npx tsx src/server/index.ts`, default configuration except `PORT`, `HOST` and `PGLITE_DIR`; then `npx tsx scripts/loadtest-ws.ts --clients 50 --duration 60 --url http://127.0.0.1:5441`): `RESULT: PASS`, spread p50 1.24 / p95 1.89 / p99 2.49 / max 2.49 ms (24 balls), latency from `ball.ts` 4.40 / 5.90 / 6.20 / 6.24 ms, 34 reconnects with replay catch-up p95 0.21 ms, 50/50 clients complete, 0 missing, 0 gaps, 0 duplicates, 0 resyncs.

## 3. Scenario 2: how many WebSocket clients one instance carries

Steady fan-out, no churn, 60 s per run (`--churn 0`), clients connected over about 10-23 s. Spread is the worst generator process (2,500 clients each above 2,500). "Loop stall" is the longest delay of the server's event loop in any second of the hold window, i.e. how long one ball broadcast blocks everything else. Heap is JS heap above the idle server (32 MB); RSS is not used here because PGlite's 190 MB WASM heap makes macOS swap the process in and out of its compressor.

| Clients | Run | Spread p50 / p95 / max (ms) | Latency from `ball.ts` p95 (ms) | Server CPU avg / max (% of 1 core) | Loop stall max (ms) | JS heap above idle | Integrity |
|---|---|---|---|---|---|---|---|
| 500 | a | 5.0 / 8.0 / 13.7 | 8.1 | 1.4 / 11 | 32 | +3 MB | all balls, 0 gaps |
| 500 | b | 7.2 / 13.2 / 15.0 | 17.6 | 1.5 / 15 | 27 | +3 MB | same |
| 2,000 | a | 12.7 / 23.4 / 28.1 | 20.6 | 1.5 / 14 | 28 | +11 MB | same |
| 2,000 | b | 20.5 / 29.3 / 31.1 | 27.8 | 2.1 / 15 | 53 | +12 MB | same |
| 5,000 | a | 23.0 / 64.4 / 66.8 | 41.5 | 2.3 / 16 | 65 | +26 MB | same |
| 5,000 | b | 26.5 / 43.6 / 52.6 | 38.5 | 3.2 / 18 | 91 | +29 MB | same |
| 10,000 | a | 57.8 / 89.2 / 174 | 72.7 | 4.4 / 19 | 181 | +50 MB | same |
| 10,000 | b | 56.2 / 368 / 467 | 255 | 4.6 / 23 | 769 | +55 MB | same |
| 15,000 (final hub, 6 generators, machine load 8) | a | 67.7 / 199.8 / 222.7 | 121 | 6.1 / 28 | 833 (a one-off spike; 60-70 in a typical ball second) | +83 MB | all balls, 0 gaps; 40-49 first attempts per generator were reset by the accept queue during the 2,000 per second ramp and retried |

Every run connected all clients (0 failures; the 15,000 run needed retries for the first attempts it lost, see its row), delivered every ball to every client in order (0 missing, 0 gaps, 0 duplicates, 0 resyncs), and no client was dropped as a slow consumer. 15,000 is as far as this machine goes: one loopback address pair has 16,384 ephemeral ports (and the 15,000-client run arrived at 2,000 connections per second, so it also met the accept queue of scenario 3).

* Fan-out is cheap and linear: about 7 microseconds of server CPU per client per ball (profile in section 8), so a ball costs 3.5 ms of event loop at 500 clients and 70-90 ms at 10,000. The server idles at 1-6% of one core even with 10,000 connections.
* The only outliers are noise, not the server: run `10,000 b` has the same CPU as run `a` but a 769 ms stall; the per-second samples show RSS falling to 47 MB and coming back, which is macOS compressing and decompressing the process under memory pressure. Run `a` shows what the code does, run `b` what a busy laptop does.
* JS heap grows 5.3 KB per connection (`ws` socket, parser state, `Client` record, four listeners). The resident figure on PostgreSQL follows.

### 3.1 The same on PostgreSQL, before and after the hub changes

On PostgreSQL the process is small enough for its resident memory to mean something (PGlite's WASM heap swamps it), and the run is quieter. 45 s hold, `--ramp-ms 8` (5,000, 2 generator processes) and 4 (10,000, 4 processes), one run per cell.

| Hub | Clients | Spread p50 / p95 / max (ms) | Latency from `ball.ts` p95 (ms) | Server CPU avg / max | Loop stall max | JS heap above idle | RSS above idle |
|---|---|---|---|---|---|---|---|
| before | 5,000 | 33.5 / 41.9 / 42.7 | 39.1 | 2.5% / 10.6% | 42 ms | +21 MB | +13.5 MB |
| final | 5,000 | 31.3 / 43.0 / 45.0 | 39.8 | 3.2% / 13.9% | 40 ms | +15 MB | +22 MB |
| before | 10,000 | 54.5 / 62.6 / 63.6 | 56.5 | 3.4% / 15.9% | 78 ms | +52 MB | +63 MB |
| final | 10,000 | 56.2 / 61.6 / 63.0 | 58.2 | 4.5% / 14.3% | 57 ms | +47 MB | +56 MB |

The live path is unchanged by design (section 8): the numbers before and after agree within the run-to-run noise. The same holds on PGlite: two more runs each of 10,000 clients (load average 3-4), before / final: spread p50 63.5 and 55.8 ms / 58.3 and 51.0 ms, p95 73.7 and 101.2 ms / 84.6 and 71.4 ms, max 91 and 117 ms / 86 and 94 ms, server CPU 5.4% and 5.0% / 5.8% and 4.7%, 0 missing in all four. One connection costs 5 KB of JS heap and 6 KB of resident memory in total (RSS +56-63 MB at 10,000), so a process with 100,000 connections needs about 0.6 GB. Everything was delivered everywhere (0 missing, 0 order violations).

## 4. Scenario 3: reconnect storm

2,000 clients are connected and receiving; the generator is killed with `kill -9` (all sockets drop in the same millisecond, like an instance or load-balancer failure); a new generator opens 2,000 sockets as fast as it can (`--ramp-ms 0`, bursts of 200) with `since=<lastSeq - N>`. N=3 is a blip, N=300 is about 12 minutes of play. A bystander client stays connected throughout and logs when each ball reaches it. "First-attempt failures" are connection attempts the kernel or server reset before the WebSocket opened (the generator retries up to 5 times with 0.2-1 s jitter); all 2,000 clients eventually connected and received every ball in every run (0 missing, 0 gaps, 0 duplicates).

PGlite, 2,000 clients per storm. "Load" is the machine's one-minute load average when the run started (other work shares this laptop). CPU is the server's, in the window from the first reconnect to the last replayed ball; "stall" is its longest event-loop delay in that window. The bystander client saw every ball on time in every run (longest silence 2.5 s = one tick, latency 2-5 ms), so the storm never starved the live path for an already-connected fan.

| Hub | Runs (load) | First-attempt failures of 2,000 | Connect p50 / p95 / max (ms) | Replay catch-up after open p50 / p95 / max (ms) | All 2,000 online after | CPU avg / peak | Stall |
|---|---|---|---|---|---|---|---|
| **N=3**, before | 2 (2.9, 3.7) | 31, 53 | 26-30 / 65-122 / 68-126 | 0.0 / 0.0 / 0 | 1.1 s | 18-19% / 25% | 22-30 ms |
| **N=300**, before (4 runs) | (3.4-6.0) | 1,215 / 1,362 / 1,282 / 1,000 (50-68%) | 148-181 / 2,090-2,223 / 2,163-4,087 | 1.0-1.1 / 2.0-2.6 / 101-114 | 3.5-4.3 s | 52-69% / 101-104% | 368-559 ms |
| N=300, + frame cache and cork (changes 1-2) | 2 (21.2, 7.3) | 394 / 402 | 296-472 / 437-651 / 468-712 | 0.6-0.9 / 1.2-1.6 / 6-16 | 2.2-3.8 s | 26% / 39-42% | 59-92 ms |
| N=300, + replay turns (changes 1-3) | 2 (6.1, 3.7) | 439 / 278 | 157-213 / 260-311 / 312-359 | 0.5 / 1.0-1.1 / 3-15 | 2.8 s | 15-16% / 43-44% | 4-13 ms |
| **N=300, final** (changes 1-5) | 2 (1.8, 2.0) | 332 / 325 | 192-201 / 280-289 / 331-334 | 0.5 / 0.9-1.0 / 3-4 | 2.4-2.9 s | 21% / 28-49% | 26-30 ms |

* **The cause of the first-attempt failures is the kernel, not the application.** macOS answers `connect()` with a reset (`ECONNRESET`) when the 128-slot accept queue overflows, and also resets connections that finished the handshake but were not yet `accept()`ed (the `read ECONNRESET` rows: 185-734 per run before the changes, none after). Before the changes the replay work ran inside each upgrade callback, so the loop stopped accepting for seconds; the generator retried, which added load. Even the cheapest storm (N=3) loses 1.5-2.9% of first attempts to the queue alone (3 runs, one of them on PostgreSQL), and that part remains: the fix for it is to never let 2,000 clients arrive in the same millisecond (jittered backoff) and a larger `somaxconn` on Linux hosts.
* **The ring served every replay from memory** (0 database reads of balls in every storm run, N=3 and N=300), as designed.
* **Worst case cost per replayed frame** fell from 3.9 microseconds (storm CPU 2.3 s for 600,000 frames) to about 1 microsecond.

On PostgreSQL (pool of 10, N=300, machine quiet: load 1.8-2.9) the same storm gives the same picture, so the result is not an artefact of the embedded database:

| Hub | Runs (load) | First-attempt failures of 2,000 | Connect p50 / p95 / max (ms) | Replay catch-up after open p50 / p95 / max (ms) | All 2,000 online after | CPU avg / peak | Stall |
|---|---|---|---|---|---|---|---|
| PG, before | 2 (2.9, 2.7) | 1,181 / 1,456 | 142-148 / 2,104-2,123 / 2,165-2,174 | 1.0 / 2.0-2.2 / 103-104 | 3.4-3.5 s | 54-65% / 102-109% | 214-240 ms |
| PG, final | 2 (1.8, 2.2) | 336 / 207 | 192-233 / 269-317 / 306-337 | 0.5 / 0.8 / 4-5 | 1.8-2.8 s | 15-27% / 28-40% | 8-17 ms |

## 5. Scenario 4: mass replay with `since=0`

500 clients connect together asking for everything the server still has: 414-440 balls each (games 3 and 4). The server is restarted first, so its ring holds only what the database retains and `since=0` is not covered by memory (in a long-running instance the ring drops seq 1 after about 50 minutes, so this is the steady state, not an edge case). Every row is two runs unless it says otherwise; "before" is the unmodified hub.

PGlite unless marked PG. "DB reads" are the replay queries (`select ... from balls where seq > $2`) the server ran during the connect phase; each returns about 430 rows. CPU, heap and GC are the server's in the connect phase (about 5 s). Heap at idle is 32 MB.

| Hub | Runs (load) | DB reads | First-attempt failures of 500 | Connect p50 / p95 / max (ms) | Replay catch-up after open p50 / p95 (ms) | CPU avg / peak | Heap max, GC |
|---|---|---|---|---|---|---|---|
| before (4 runs) | (2.3-4.1) | 468 / 410 / 440 / 428 | 362 / 248 / 297 / 345 | 1,156-1,321 / 3,138-4,273 / 4,122-4,359 | 8.6-8.9 / 10.0-13.4 | 88-102% / 112-115% | 118-148 MB, 111-125 ms |
| + frame cache and cork (changes 1-2) | 2 (8.7, 14.6) | 431 / 483 | 239 / 209 | 1,097-2,696 / 3,213-7,096 / 3,970-7,277 | 16-31 / 25-46 | 101% / 118-119% | 121-129 MB, 158-295 ms |
| + replay turns, in-flight sharing (changes 1-4 as first written) | 2 (3.8, 2.8) | 429 / 386 | 274 / 223 | 932-980 / 3,003-3,091 / 3,161-3,973 | 14 / 22 | 92-104% / 121-122% | 127-144 MB, 135-157 ms |
| **final** (changes 1-5) | 2 (1.3, 2.3) | 3 / 3 (one is the warm-up query, one the generator's probe) | **0 / 0** | 0.7 / 1.5 / 17 ms and 1 / 2 / 15 ms | 0.9 / 1.1 | 3-4% over the run, 19-23% in the busiest second | 47 MB, 19-28 ms |
| PG, before | 2 (2.9, 2.1) | 502 / 503 | 214 / 170 | 344-499 / 655-784 / 979-1,330 | 6.5-7.0 / 7.7-14.7 | 76-87% / 97-111% | 87-106 MB, 51-76 ms |
| PG, final | 2 (2.0, 1.8) | 3 / 3 | **0 / 0** | 1 / 1 / 7 ms and 1 / 3 / 17 ms | 0.9 / 1.1 and 0.9 / 25.7 (the clients that arrived during the one 20 ms read wait for it) | 2% / 17-18% | 41-42 MB, 14-17 ms |

Every replay was complete (500/500 clients, 0 missing, 0 gaps). The replay itself is cheap (a client has its 430 balls 9-30 ms after its socket opens); what hurts is 430 identical queries that parse 185,000 rows into 185,000 objects: the connect phase pegs a core at 100%, the heap grows by 100 MB and the accept queue overflows while the loop is busy (the same resets as in scenario 3). Sharing the read only while it is in flight (the first version of change 4) did not help: a read takes 3-10 ms and clients arrive every 2-10 ms, so almost none overlap. The final version keeps a read for one second. Only the first round of a client's catch-up may reuse such a read (`ballsSince(..., shared = true)`); every later round, and the `GET /balls` route, read fresh data, and a client whose shared read predates its attach takes one more round from memory before it goes live.

**Backpressure check.** The same replay with `WS_MAX_BUFFERED_BYTES=150000` (200 clients, `since=0`): a replay of 319 KB no longer fits what a socket may buffer, so every client is paced in bursts of at most 75 KB that wait for the reader to drain. Before and final both completed all 200 clients with no slow-consumer close (`closeCodes {}`); before: 202 database reads, CPU 88-89% (peak 115-116%), 26-27 first-attempt failures, connect p95 1.25 s; final (2 runs each): 3 reads, CPU 3%, 0 failures, connect p95 9-12 ms. The cork/turn changes keep the pacing rule (stop when the buffer is half full, wait, resume).

## 6. Scenario 5: HTTP

`scripts/bench-http.mjs`, 8 s per level, 4 generator processes (2 for login), PGlite, simulator off (so `since=<lastSeq-10>` stays 10 balls). Requests per second, with p50 / p99 latency in ms in brackets. A level where the generator process was busy more than 90% would be flagged; none was (they were 10-70% busy, so the server is the limit).

| Endpoint (response size) | c=1 | c=16 | c=64 | c=256 | Server CPU avg |
|---|---|---|---|---|---|
| `GET /api/health` | 18,946 (0.05 / 0.13) | 45,640 (0.24 / 1.3) | 42,520 (1.2 / 4.7) | 47,492 (4.9 / 11.9) | 88% of one core |
| `GET /api/matches/demo` (one PGlite row, 0.5 KB) | 4,181 (0.19 / 0.74) | 4,864 (2.8 / 8.6) | 5,215 (11.4 / 26.9) | 1,220 (50.7 / 647), 67 resets | 88%, loop delay avg 30 ms |
| `GET /snapshot` (124 KB, cached JSON) | 2,470 (0.20 / 3.2) | 5,358 (1.5 / 27.9) | 11,090 (5.3 / 13.2) | 11,387 (19.2 / 66.6) | 71% |
| same with `Accept-Encoding: gzip` (9.5 KB) | 738 (1.0 / 6.1) | 1,073 (8.8 / 97) | 3,457 (17.2 / 38) | 2,170 (93 / 340) | 247% avg, 490% peak (zlib threads) |
| `GET /balls?since=<last-10>` (7.3 KB) | 5,050 (0.13 / 0.74) | 11,333 (1.1 / 5.2) | 6,611 (5.4 / 61) | 13,070 (17.7 / 43.5) | 67% |
| same with gzip (1.2 KB) | 3,931 (0.18 / 1.2) | 7,752 (1.65 / 5.7) | 6,053 (8.8 / 32) | 6,389 (37 / 83) | 158% |
| `GET /balls?since=<last-300>` (220 KB) | 1,861 (0.45 / 1.5) | 1,536 (8.8 / 30) | **246** (154 / 877) | **495** (154 / 1,753), 302 failed | 64%, loop delay avg 76 ms, max 761 ms |
| same with gzip (16 KB) | 476 (1.7 / 5.8) | 1,554 (9.6 / 21) | 1,064 (54 / 150) | 929 (227 / 422) | 217% |
| `POST /api/auth/login` (scrypt N=16384) | 40 (22.8 / 39) | 98 at c=4 (37 / 101) | 115 at c=16 (118 / 256), 110 at c=64 (496 / 958) | n/a | 307% (3 libuv threads) |

What this says:

* A trivial route costs about 21 microseconds, so one core serves about 45,000 `/health` per second; that is what the load balancer's health check and the keep-alive pings can use.
* **Login is capped at about 115 per second per instance** (about 21 ms of scrypt each, run on libuv's 4 threads). A burst of 10,000 sign-ins takes 90 s and the queue at c=64 already shows 0.5 s latency.
* **The compressed snapshot is the most expensive read**: gzip of a 124 KB document costs 0.7-1.4 ms of CPU per request (4.9 cores busy at 3,457 requests per second in the long run, 0.75 ms on a fresh server) although the uncompressed document costs 0.05 ms and is served from a cached string at 11,000-21,000 per second. Browsers always send `Accept-Encoding`, so real fans pay the gzip price on every app open.
* **Large `/balls` answers collapse the server**: 300 balls (220 KB) are stringified per request; throughput peaks at 1,900 per second with one client and falls to 246 per second at 64 concurrent requests (event-loop delay averages 76 ms, 7% of the time goes to GC) and connections start to reset at 256. The cached snapshot, the same size class, never does this.
* PGlite makes any database-backed route a ceiling of about 5,000 queries per second on the same thread as the WebSocket fan-out (loop delay averaged 30 ms in that run): it is a development database. On PostgreSQL the same route is four to five times faster (table below), up to the pool of 10 connections.
* The resets at c=256 are the 128-slot accept queue again (see section 4).

On PostgreSQL (pool of 10, final hub, same method; the machine was busy, load average 6-10, so read these as lower bounds):

| Endpoint (response size) | c=1 | c=16 | c=64 | c=256 | Server CPU avg / peak |
|---|---|---|---|---|---|
| `GET /api/health` | 18,427 (0.05 / 0.13) | 55,231 (0.22 / 0.84) | 51,450 (1.0 / 3.3) | 50,779 (4.7 / 9.3) | 90% / 173% |
| `GET /api/matches/demo` (one row from PostgreSQL, 0.5 KB) | 8,060 (0.11 / 0.36) | 23,641 (0.66 / 1.46) | 21,092 (2.7 / 8.0) | 12,666 (11.9 / 137) | 81% / 107%, loop delay max 106 ms |
| `GET /snapshot` with gzip (9.2 KB) | 423 (1.6 / 14) | 2,714 (4.8 / 21) | 4,468 (10.1 / 47) | 5,931 (39 / 81) | 282% / 503% |

**Calibration of `scripts/bench-http.mjs` against ApacheBench** (`ab -k -q`, same server and routes, a fresh server with the simulator off, machine busy at load average 8, `-p 4`; "server CPU" is the server process's CPU time over the run divided by the requests, from `ps`):

| Route | c | `ab` req/s | `bench-http` req/s | Server CPU per request (`ab` / `bench-http`) |
|---|---|---|---|---|
| `/api/health` | 16 | 20,128 (the first `ab` run, started while another process held the CPU) | 47,024 | 0.04 / 0.02 ms |
| `/api/health` | 64 | 54,096 | 50,121 (0.93x) | 0.02 / 0.02 ms |
| `/snapshot`, 124 KB | 16 | 21,611 | 19,768 (0.91x) | 0.05 / 0.05 ms |
| `/snapshot`, 124 KB | 64 | 21,512 | 19,196 (0.89x) | 0.05 / 0.05 ms |
| `/snapshot`, gzip | 16 | 4,035 | 6,123 | 0.73 / 0.69 ms |
| `/snapshot`, gzip | 64 | 3,792 | 6,439 | 0.78 / 0.74 ms |

For plain responses the two agree within 7-11% (`ab` is a C program and a little faster than a Node generator; the Node one reports the lower number, so no figure above is flattered). With gzip `ab` is slower and counts every response as a length failure because it speaks HTTP/1.0, so the server must buffer the compressed body instead of chunking it; only the server CPU per request is comparable there, and it agrees (0.7-0.8 ms). A gzip'd 124 KB snapshot therefore costs 0.7-0.8 ms of CPU on a fresh server and up to 1.4 ms in the long runs above (4.9 cores at 3,457 requests per second; that server had already served the other routes and spent 5 s in garbage collection), 15-30 times the 0.05 ms of the uncompressed one.

## 7. Scenario 6: two instances behind Redis and PostgreSQL

PostgreSQL 16 (pool of 10 per instance) and Redis 8 on loopback, instances `a` and `b` on ports 5444 and 5445 started with the same `DATABASE_URL` and `REDIS_URL`. Every instance runs the simulator tick: each tries to claim every 2.5 s slot with a row-locked transaction and exactly one wins, so exactly one instance (the "producer" of that slot) delivers the ball while the other only listens. Each instance starts its tick 0-29 ms after the slot boundary (a random offset chosen at start-up), so the instance with the smaller offset takes the row lock first and normally wins every slot; the other one, the "follower", only listens. Every instance, including the producer, receives the ball back through Redis pub/sub, so a client on the producer pays the same hop as a client on the follower.

### 7.1 What the second instance and the Redis hop cost

1,000 clients, 60 s, no churn, two runs per configuration (r1, r2). Spread includes the generator's own time to read the frames (about 10 microseconds per client per ball, about as much as the server spends), so 1,000 clients on one generator read about 10 ms wider than 500 on each of two.

| Configuration | Run (load) | Spread p50 / p95 / max (ms) | Latency from `ball.ts` p50 / p95 / max (ms) | Server CPU avg / max | Loop stall max |
|---|---|---|---|---|---|
| 1 instance, in-process bus (no Redis) | r1 (2.6) | 11.0 / 19.7 / 19.9 | 7.5 / 17.8 / 21.5 | 1.3% / 8.1% | 15 ms |
| | r2 (2.0) | 16.7 / 19.1 / 21.0 | 10.5 / 19.2 / 23.4 | 1.4% / 8.3% | 21 ms |
| 1 instance + Redis bus | r1 (2.5) | 16.5 / 20.3 / 20.4 | 9.8 / 19.1 / 22.2 | 1.2% / 7.8% | 16 ms |
| | r2 (1.8) | 16.0 / 19.9 / 26.5 | 11.3 / 20.7 / 29.3 | 1.3% / 6.3% | 11 ms |
| 2 instances + Redis, 500 clients on each | r1 (2.5) | A 9.1 / 17.7 / 19.2, B 8.9 / 17.4 / 18.5 | A 7.5 / 15.4 / 24.0, B 7.4 / 16.7 / 24.3 | A 0.9% / 4.3%, B 1.1% / 9.5% | A 7 ms, B 8 ms |
| | r2 (2.2) | A 7.5 / 13.1 / 13.7, B 7.5 / 13.3 / 13.5 | A 6.2 / 12.5 / 18.2, B 6.1 / 12.5 / 16.4 | A 1.1% / 5.6%, B 0.9% / 4.6% | A 12 ms, B 12 ms |
| *final hub, one run each, busier machine* | | | | | |
| 1 instance, in-process bus | f1 (2.1) | 15.2 / 22.1 / 119.4 | 9.3 / 22.8 / 120.6 | 1.4% / 7.7% | 45 ms |
| 1 instance + Redis bus | f1 (3.5) | 15.7 / 18.9 / 20.5 | 9.8 / 18.6 / 23.9 | 1.6% / 22.3% | 31 ms |
| 2 instances + Redis, 500 clients on each | f1 (2.2) | A 8.8 / 16.5 / 16.5, B 9.2 / 17.1 / 17.7 | A 9.6 / 62.8 / 93.5, B 9.4 / 64.8 / 88.5 | A 1.0% / 4.8%, B 1.1% / 5.3% | A 83 ms, B 79 ms |

The last block ran while the machine's load average climbed from 2 to 6 (other work): a second of the single-instance run and two seconds of the cluster run (the same two seconds on both instances, 52-83 ms stalls) lost time to the machine, not to the hub, which is why p95 and max are wider there; the medians and the CPU agree with the unmodified hub.

Every client of every configuration got every ball (1,000/1,000, 0 missing, 0 gaps, 0 duplicates).

* **The Redis hop is not measurable end to end.** A publish -> `pmessage` round trip on loopback with the hub's client library (ioredis, the 759-byte ball envelope) is p50 0.031 ms, p99 0.109 ms, max 0.317 ms (2,000 round trips); the latency differences between the rows are the run-to-run noise of the generator.
* **The second instance splits the fan-out and adds no cost of its own**: each instance fans out to half the clients (CPU 0.9-1.1% each against 1.2-1.4% for one instance with all the clients; the ticks and database work do not split), and a client on the follower sees the same latency as a client on the producer (A and B rows agree within 0.1-0.2 ms at p50).
* Redis' own limits are in section 9 (row 8): it carries 223,000 messages per second on this machine, but 100,000 messages sent without flow control overrun a subscriber's default 32 MB output buffer and Redis closes that connection (2,685 of 100,000 arrived); the bus resubscribes by itself and the hub repairs the gap (a later ball triggers a replay from the ring or the database; the 3 s watchdog covers a lost last ball, see 7.2).

### 7.2 Redis outage

Redis is shut down (`redis-cli shutdown nosave`) after 35 s of steady play and started again 20 s later. 400 clients on each instance plus one probe client per instance that logs every ball's arrival. Two runs: the first on the unmodified hub (instance B was the producer), the second on the final hub (instance A was); the table gives both, "run 1 / run 2".

| Phase | Probe on the producer | Probe on the follower |
|---|---|---|
| before the outage (last 25 s) | 10 balls, latency p50 2 / 3 ms, p95 20 / 12 ms | same |
| **Redis down, 20 s** | 8 balls, p50 2 / 1 ms, p95 3 / 2 ms, longest silence 2.5 s (one tick) | 6 balls, latency **p50 2,249 / 2,014 ms, p95 5,744 / 4,508 ms**, longest silence **6.0 s** in both; balls arrive in groups of 1-3 at about +3, +9, +15 and +20.6 s |
| first 10 s after the restart | 4 balls, p50 1 ms, p95 3 ms | 6 balls: the last late ones (4,245 and 1,750 ms / 5,003 and 2,503 ms, still from the database poll), then 1-5 ms |
| from +10 s | 12 balls, p50 2 ms | 12 balls, p50 2 ms, p95 3 / 18 ms |

* **The producer's fans do not notice**: with Redis unreachable `RedisBus.publish` dispatches to the local hub itself.
* **The follower's fans get the balls late and in bursts** until Redis is back: the only path left is the hub's database watchdog, which polls a silent match every 3 s but only after 3 s of silence, so a ball waits up to 5.7 s (5.0 s in run 2) and the follower's fans see 1-3 balls every 6 s. This is correct (every ball arrived, in order, no gap or duplicate: 800/800 clients complete in both runs) but visibly laggy for a live feed.
* **Recovery is quick**: the first ball with normal latency (below 100 ms) arrived 1.4 s / 0.5 s after Redis came back on both instances (ioredis reconnects and re-subscribes by itself).
* Cheapest improvement (next step 10): poll the database every second while `bus.healthy()` is false, which brings the follower's worst case from about 5.7 s down to about 1.5 s.

### 7.3 Killing an instance

Both instances sit behind Caddy (round robin, health check every 3 s, retry window 5 s) at one port; 1,000 clients connect through it (about 500 each), play for about 35 s, then one instance is killed with `SIGKILL`. The survivor's probe stays connected throughout.

| Kill | What the clients saw | Survivor |
|---|---|---|
| the producer (`a`, the instance that was delivering the balls) | 500 clients lost their socket (close code 1006) and reconnected through Caddy with `since=<last seq>`; replay catch-up p50 0.1 / p95 0.1 ms; 1,000/1,000 complete, 0 missing, 0 gaps, 0 duplicates | took over the next slot with no failover delay (every instance already tries to claim every slot): balls kept coming every 2.5 s (probe: #916 at -0.3 s, #917 at +2.2 s, #918 at +4.7 s, latency 1-8 ms, longest silence 2.5 s); 1,001 connections 12 s after the kill; CPU 1.9%. Repeated on the final hub (`b` killed, `a` survived): the same, probe latency 1-9 ms, longest silence 2.5 s, 1,001 connections, 1,000/1,000 complete |
| a follower (`a`, while `b` was the producer) | the same 500 reconnects, 1,000/1,000 complete, 0 missing | unaffected (probe latency 2-3 ms, longest silence 2.5 s); 1,001 connections after the kill |

Reconnecting 500 clients is a small storm (section 4): the generator saw connect times of 1-3 ms (p50 / p95) and at most 255 ms (the connections Caddy had to retry on the other upstream while its health check had not yet marked the dead one down).

## 8. Profile: where the time goes, and what changed

### Live fan-out

`node --cpu-prof` (500 microsecond sampling) on the 5,000-client run, 38 s of steady state, 0.70 s of CPU:

| Share of CPU | Where |
|---|---|
| 74.7% | `Hub.ingest` (one ball to 5,000 sockets) |
| 52.5% | of which the `writev` system call itself (about 4.9 microseconds per client per ball) |
| 9.3% | `ws` `Sender.send` JavaScript |
| about 12% | Node's stream layer (`writevGeneric`, `writeBuffer`, `createWriteWrap`, `writeOrBuffer`, `onwrite`) |
| 6.1% | garbage collection |
| 1.4% | the hub's own code (`ingestBall`) |

The live path is at its floor: the kernel copy to each socket is the cost, and the rest is about 2 microseconds of JavaScript per frame. A micro-benchmark (2,000 loopback clients, server-side synchronous cost of one 742-byte frame) confirms that no cheaper way to send it exists:

| Strategy | microseconds per client |
|---|---|
| `ws.send(string)` (what the hub does) | 4.27 |
| `ws.send(Buffer, { binary: false })` | 6.43 |
| `socket.write(prebuilt frame)` bypassing `ws` | 4.39 |
| `JSON.stringify` per client + `ws.send` | 6.04 |

So the live broadcast was left alone. What the profile and the storms did show is that the **replay path** pays for the same work again and again (a `JSON.stringify` and one syscall per replayed ball per client), and that bursts of work run in one event-loop turn.

### Replay path (micro-benchmark, 300 balls to each of 2,000 clients, server-side synchronous cost)

| Strategy | microseconds per frame | milliseconds per client |
|---|---|---|
| stringify per client + `ws.send` (before) | 4.10 | 1.229 |
| cached frame + `ws.send` | 2.32 | 0.695 |
| cached frame + `ws.send` inside `socket.cork()` | 0.63 | 0.189 |
| one pre-concatenated buffer, one write (not done) | 0.16 | 0.047 |

### What changed in `src/server/realtime/hub.ts` (public API, replay-before-live ordering, gap repair, resync and backpressure unchanged)

| # | Change | Why | Effect (before -> after, same machine and seed, 2 runs each) |
|---|---|---|---|
| 1 | **`frameOf()`**: a ball is serialized once (`WeakMap<Ball, string>`, entry dropped when a commentary upgrade edits the ball) and every live send and every replay reuses the string | the replay path stringified every ball for every client | replay cost per frame 4.10 -> 2.32 microseconds |
| 2 | **`replayBalls()` / `sendBurst()`**: the frames of one burst are written inside `socket.cork()` (public `net.Socket` API; skipped when the connection has no socket, as in the unit-test doubles), so a burst is one `writev` instead of one syscall per frame; the half-full-buffer pacing is unchanged | one syscall per replayed frame | replay cost per frame 2.32 -> 0.63 microseconds. Storm N=300 with changes 1+2: first-attempt failures 1,000-1,362 -> 394 / 402, connect p95 2.1-2.2 s -> 437-651 ms, storm CPU 52-69% (peak 101-104%) -> 26% (peak 39-42%), loop stall 368-559 -> 59-92 ms |
| 3 | **`turn()` / `runTurns()`**: each burst runs as its own slice of at most 4 ms per event-loop turn (`setImmediate` hand-off) | a storm ran every client's replay inside the accept callback, so the loop never got back to `accept()` | storm N=300 with changes 1-3: failures 439 / 278, connect p95 260-311 ms, CPU 15-16% (peak 43-44%), loop stall 59-92 -> 4-13 ms |
| 4 | **Shared database reads** (`MatchRuntime.reads`, opt-in through a new `shared` argument of `ballsSince()` that only the first round of `catchUp` sets, so `GET /balls` keeps reading fresh data): clients replaying from the same `since` share one query and one set of `Ball` objects (so also one set of frames) for 1 s (at most 8 distinct reads kept); `catchUp` takes another round, from memory when it can, before flipping a client to live whenever the hub has heard of balls newer than the shared read | `since=0` from 500 clients ran 430-480 identical queries of 430 rows each | `since=0` x 500: DB reads 428-483 -> 3 (one is the warm-up, one the generator's probe), first-attempt failures 209-362 -> 0, connect p95 3.0-7.1 s -> 1.5-2 ms, heap 118-148 MB -> 47 MB, busiest second 112-122% -> 19-23% of a core |
| 5 | **Sliced heartbeat**: `ping()` goes out in 20 slices per `WS_PING_INTERVAL_MS` (client id modulo 20); every client is still pinged once per interval and reaped after one missed pong | a heartbeat pinged every client in one loop turn: about 100 ms at 10,000 clients, about 1 s at 100,000 | 10,000 idle clients (simulator off), 58 s, 2 runs each: loop stall of **81-137 ms every 20 s** (all 6 beats: 114, 81, 83 and 137, 134, 100 ms) -> **at most 20 ms (43 ms once)**, 5-15 ms in most seconds; total CPU 4.0-4.2% -> 4.7% (the same work, in 20 slices) |

What I deliberately did not change: the live send path (profile above: the kernel write is the cost and a raw prebuilt frame is not cheaper), per-message deflate (off already), and the 0.16 microsecond-per-frame "one prebuilt buffer" replay (it bypasses `ws` internals for a saving that is now below the cost of accepting the connection).

## 9. What breaks first at 100,000 concurrent fans

Extrapolated from the measurements above (constants: 7 microseconds of CPU per client per frame, 5.3 KB JS heap plus 1 KB of other resident memory per connection, 60-90 microseconds to accept and upgrade a connection, 115 logins per second per instance, 0.7-1.4 ms CPU per gzip'd snapshot, 0.5 ms per `/balls` replay answer). A real 100,000-fan night is 10-25 instances; where one number says "one instance" it is the arithmetic for the case nobody should run.
Ranked by "first to fail, hardest to fix":

| # | What breaks | Evidence and arithmetic | Fix |
|---|---|---|---|
| 1 | **Reconnect storms** (a deploy, an instance crash, a load-balancer flip, mobile networks coming back after a goal) | 2,000 simultaneous arrivals: before the changes 50-73% of first attempts were reset by the 128-slot accept queue and the replay work saturated the loop for 3.5 s (stall 370-560 ms); a bare 2,000-arrival burst with no replay still lost 1.5%. 100,000 arrivals is 50 times that; with every client retrying after 0.2-1 s the herd never thins | jittered backoff in the client (next step 1), shed with `503` + `Retry-After`, small instances, `somaxconn`; the replay changes in section 8 |
| 2 | **Chat write amplification** | a chat message is one frame to every client: 100,000 x 7 microseconds = 0.7 s of CPU per message fleet-wide. The rate limit is 5 per 10 s per fan, so 1% of fans chatting is 500 messages per second = 350 cores. The ball itself is 1 message per 2.5 s | batch and sample chat per client (next step 7); never fan chat out frame by frame |
| 3 | **HTTP flash crowd on the read endpoints** | `/snapshot` with gzip costs 0.7-1.4 ms CPU (3,500-6,400 per second saturate the 4 compression threads, 3-5 cores, on this machine): 100,000 fans opening the app within a minute is 1,700 per second (1.2-2.4 cores), within 10 s (a wicket push notification) 10,000 per second (7-14 cores). `/balls?since=` of 300 balls collapses the server at 64 concurrent requests | cached compressed bodies per ball version + CDN (next step 4) |
| 4 | **Per-ball fan-out spread on one instance** | 4-7 microseconds x clients (15,000 clients measured a 60-70 ms loop stall per ball): 70 ms at 10,000 (measured: spread p95 62-101 ms), 0.4-0.7 s at 100,000 (extrapolated), and for that long nothing else runs (HTTP, pings, bus). The 1 s limit is crossed at roughly 140,000-230,000 connections even on an idle core | 10,000-25,000 connections per instance (next step 3), edge fan-out (next step 5) |
| 5 | **Memory, descriptors, kernel** | JS heap 5.3 KB + 1 KB of other resident memory per connection (measured on PostgreSQL: RSS +63 MB over idle at 10,000 connections) = about 0.6 GB for 100,000 on one process, plus the kernel's socket buffers (not in RSS); each connection is one descriptor (`ulimit -n`, `fs.file-max`), and a reverse proxy in front needs one more upstream socket per client: a single proxy-to-instance address pair has only 16,384-28,000 ephemeral ports, so 100,000 sockets need at least 4-7 upstream addresses | per-instance budget, several upstream ports, `LimitNOFILE` |
| 6 | **Sign-in and sign-up bursts** | scrypt caps login at about 115 per second per instance (22 ms each on libuv's 4 threads): 10,000 fans signing in at kick-off wait 90 s on one instance, and the threads are shared with zlib | `UV_THREADPOOL_SIZE`, more instances, social login or a token issued before the match |
| 7 | **PostgreSQL** | fans do not touch the database to watch: a ball is one transaction per 2.5 s and replays come from the ring. Writes are chat and predictions: 100,000 predictions in the 15 s an over lasts is 6,700 inserts per second plus one scoring pass over 100,000 rows and a `prediction_result` frame per fan; reads beyond the ring (`since` older than 1,200 balls) hit the pool, which section 5 shows turning 500 clients into hundreds of queries before change 4 (shared reads). PGlite is not an option: 5,000 queries per second on the same thread as the fan-out | PostgreSQL with a pool per instance, prediction writes through a queue, leaderboard computed once per over |
| 8 | **Redis pub/sub** | measured 223,000 messages per second (170 MB/s) with one publisher, one subscriber and flow control on this machine, against about 1 ball + 1 commentary + chat per 2.5 s: not a bottleneck. Every instance receives every event, so chat at 500 messages per second is 500 messages per second into each of 10 instances. One limit is a trap: Redis closes a subscriber that falls more than 32 MB behind (default `client-output-buffer-limit pubsub 32mb 8mb 60`, about 44,000 ball-sized messages): a 100,000-message burst without flow control reached the subscriber 2,685 times and the connection was closed (the hub then repairs gaps from its ring and the database, and the bus resubscribes by itself) | still fine; alert on `client_output_buffer_limit_disconnections` in Redis `INFO`; revisit with NATS/Kafka when one match needs replay after an outage (next step 6) |
| 9 | **Load balancer idle timeouts and health checks** | pings every 20 s keep sockets under the usual 60 s idle timeout (ALB 60 s, Cloudflare 100 s); 100,000 sockets mean 5,000 pings and 5,000 pongs per second fleet-wide, now spread over 20 slices per interval so no 100 ms stall every 20 s at 10,000 connections (1 s at 100,000) | none needed |
| 10 | **LLM budget** | commentary is one micro-batch per 6 balls (4 calls per minute) whatever the audience; Ask and chat moderation scale with fans: a free tier of 12 requests per minute is exhausted by 12 questions, so everything must be rule-based first, cached, and the LLM only a polish step (the code already does this) | keep the LLM off the per-fan path |

Two defaults to change before a big night, found by reading the code while running the tests above (not measured): `WS_MAX_PER_IP` is 1,000, so behind a reverse proxy without `TRUST_PROXY`, or for a stadium's shared NAT address, the 1,001st connection from one address is refused with `429` (`src/server/http/ws.ts`); and the accept queue of the host (`somaxconn`, 128 on this laptop) caps how fast a herd can be accepted.

## 10. Next steps, in the order they pay off

1. **Jittered reconnect backoff in the web client** (`src/web/live`): full jitter over 1-10 s (`delay = random(0, min(10 s, 0.5 s * 2^attempt))`), always `since=<last seq>`, and honour `Retry-After`. This alone turns a 100,000-client reconnect storm from one instant into a 10 s ramp (10,000 connections per second spread over 10 instances), which every measurement above says an instance survives.
2. **Shed load at the door**: when an instance is over its connection budget (`hub.stats().connections`) or its event loop is behind, answer the upgrade with `503` and `Retry-After` instead of accepting and starving. `ws.ts` already counts connections per IP; a global cap is three lines.
3. **Shard by match, run many small instances.** Fan-out cost is per connection, not per match, so the unit of scale is "10,000-25,000 connections per instance": 6-10 instances for 100,000 fans, each with its own ring buffer (already the case) fed by Redis pub/sub. Pin a match to a subset of instances only when there are many concurrent matches.
4. **Put a CDN or reverse-proxy cache in front of the read endpoints.** `GET /snapshot` and `GET /balls?since=` are identical for everybody and change once per ball: `Cache-Control: public, max-age=1, stale-while-revalidate=2` plus a cached gzip/brotli body per `version` (the hub already has the version) removes the 0.7-1.4 ms gzip per request and the stringify of the replay window; the origin then sees one request per URL per second.
5. **Edge fan-out for the last mile**: terminate WebSockets in a tier that only forwards (Caddy/Envoy/ nginx, or a managed pub/sub such as Cloudflare Durable Objects, Ably, Pusher, API Gateway WebSockets), so the application instances publish a ball once and the edge does the 100,000 writes. This is the only change that makes the broadcast cost disappear from the application.
6. **NATS JetStream or Kafka instead of Redis pub/sub** once one match has to be replayable after an outage: Redis pub/sub is at-most-once (the hub repairs gaps from the database, which is what the 3 s watchdog does), a log gives every instance the exact missed range without touching PostgreSQL.
7. **Sample chat**: deliver at most N chat frames per client per second (batch them into one frame, newest first) and keep the full stream for the people who scroll; a fixed 5 messages per 10 s per fan is not a fan-out limit.
8. **Raise the process limits in the deployment**: `LimitNOFILE`/`ulimit -n` above the connection budget, `net.core.somaxconn=4096` (the 128-slot accept queue on this laptop is what reset connections in every storm), `UV_THREADPOOL_SIZE` equal to the core count (scrypt and zlib share it), and one PostgreSQL pool per instance sized to cores, not to fans.
9. **Single ticker**: every instance tries to claim every 2.5 s slot (one row-locked transaction each). With 10 instances that is harmless; with 100 take a Postgres advisory lock for "the writer" and let the others only listen.
10. **Poll faster while Redis is down** (`Hub.watchdog`): it waits for 3 s of silence and polls every 3 s, so the follower's fans see a ball 0.8-5.7 s late and in groups during a Redis outage (section 7.2). While `bus.healthy()` is false, polling every second (and without the 3 s silence rule) brings the worst case to about 1.5 s; the cost is one indexed query per match per second per instance.

## 11. Reproduce

Node 22 (`export PATH=$HOME/.local/node22/bin:$PATH`). All servers below bind 127.0.0.1; use ports 5441-5459 if other engineers share the machine.

```bash
# server: the graders' configuration, embedded PGlite (add DATABASE_URL=... for PostgreSQL, REDIS_URL=... for the Redis bus)
PORT=5441 HOST=127.0.0.1 PGLITE_DIR=/tmp/kb-bench/pg SIM_INTERVAL_MS=2500 WS_MAX_PER_IP=100000 LOG_LEVEL=warn npx tsx src/server/index.ts

# scenario 1: the graders' test (`npm run loadtest -- --clients 50 --duration 60` is the same script)
npx tsx scripts/loadtest-ws.ts --url http://127.0.0.1:5441 --clients 50 --duration 60

# scenario 2: scale. One generator process per 2,500 clients (raise the descriptor limit first), no churn
ulimit -n 65536
npx tsx scripts/loadtest-ws.ts --url http://127.0.0.1:5441 --clients 2500 --duration 60 --churn 0 --ramp-ms 4 --json /tmp/gen1.json   # start 4 of these for 10,000

# scenario 3: reconnect storm. Phase A: 2,000 clients connected for ~15 s, then kill -9 the generator (the sockets drop at once).
# Phase B: the same number of clients arrive together, N balls behind
LAST=$(curl -s localhost:5441/api/matches/demo | node -pe 'JSON.parse(require("fs").readFileSync(0)).match.lastSeq')
npx tsx scripts/loadtest-ws.ts --url http://127.0.0.1:5441 --clients 2000 --since $((LAST-300)) --ramp-ms 0 --churn 0 --duration 25    # N=3: --since $((LAST-3))

# scenario 4: mass replay from the start of retained history (restart the server first so the ring holds only what the database keeps)
npx tsx scripts/loadtest-ws.ts --url http://127.0.0.1:5441 --clients 500 --since 0 --ramp-ms 1 --churn 0 --duration 25

# scenario 5: HTTP
node scripts/bench-http.mjs http://127.0.0.1:5441/api/health -c 1,16,64,256 -d 8 -p 4
node scripts/bench-http.mjs http://127.0.0.1:5441/api/matches/demo/snapshot -H 'Accept-Encoding: gzip' -p 4
node scripts/bench-http.mjs "http://127.0.0.1:5441/api/matches/demo/balls?since=$((LAST-300))" -c 1,16,64,256 -p 4   # with SIM_ENABLED=false so the window stays 300 balls
AUTH_RATE_LIMIT=100000000 ...   # start the server with this to benchmark login; create 64 users bench0..bench63@example.com first
node scripts/bench-http.mjs http://127.0.0.1:5441/api/auth/login -X POST -H 'content-type: application/json' \
     --vary 64 --body '{"email":"bench{i}@example.com","password":"bench-password-1"}' -c 1,4,16,64 -p 2

# scenario 6: two instances behind one Redis and one PostgreSQL (or `npm run cluster:dev`, which adds Caddy)
DATABASE_URL=postgres://.../kb REDIS_URL=redis://127.0.0.1:6394 PORT=5444 INSTANCE_ID=a npx tsx src/server/index.ts   # and PORT=5445 INSTANCE_ID=b
redis-server --port 6394 --save '' --appendonly no                      # the outage: `redis-cli -p 6394 shutdown nosave`, 20 s later start it again
kill -9 <pid of instance a>                                              # the instance kill, with 1,000 clients connected through Caddy on :5443
# Caddyfile: { admin off  auto_https off }  http://:5443 { bind 127.0.0.1  reverse_proxy 127.0.0.1:5444 127.0.0.1:5445 {
#   lb_policy round_robin  lb_try_duration 5s  lb_try_interval 250ms  health_uri /api/health  health_interval 3s  health_timeout 2s  fail_duration 10s } }
```

Server-side CPU, memory, event-loop delay and database query counts were sampled with the preload in the appendix: `node --import ./sampler.mjs dist/server/index.js` with `KB_METRICS_FILE=/tmp/metrics.jsonl`.
CPU profiles: `node --cpu-prof --cpu-prof-interval=500 dist/server/index.js`, stop with SIGINT so the profile is written.

## Appendix: the sampler

```js
// sampler.mjs - one JSON line per second: CPU %, memory, event-loop delay, GC pause.
// (The database query counts of sections 5 and 8 came from the same preload wrapping the driver's `query` method
//  of PGlite and of `pg` to count statements by their text; that part is not reproduced here.)
import { appendFileSync } from 'node:fs';
import { monitorEventLoopDelay, PerformanceObserver, performance } from 'node:perf_hooks';
const file = process.env.KB_METRICS_FILE;
const eld = monitorEventLoopDelay({ resolution: 10 });
eld.enable();
let gcMs = 0;
new PerformanceObserver((l) => l.getEntries().forEach((e) => (gcMs += e.duration))).observe({ entryTypes: ['gc'] });
let cpu = process.cpuUsage(), at = performance.now();
setInterval(() => {
  const used = process.cpuUsage(cpu), wall = (performance.now() - at) * 1000, m = process.memoryUsage();
  cpu = process.cpuUsage(); at = performance.now();
  const ms = (ns) => Math.max(0, ns / 1e6 - 10); // the histogram holds the whole 10 ms timer interval
  appendFileSync(file, JSON.stringify({ t: Date.now(), cpu: ((used.user + used.system) / wall) * 100, rss: m.rss / 1e6, heap: m.heapUsed / 1e6,
    eldP99: ms(eld.percentile(99)), eldMax: ms(eld.max), gcMs }) + '\n');
  eld.reset(); gcMs = 0;
}, 1000).unref();
```
