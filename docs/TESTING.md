# Testing

Vitest 3 runs everything (`vitest.config.ts`: `test/**/*.test.ts` and `src/**/*.test.ts`, fork pool, 60 s test timeout). Server tests run on embedded Postgres (PGlite, in memory) by default and on real PostgreSQL and Redis when the variables below are set, with no change to the tests.

## Pyramid

| Layer | Where | What it proves | Needs |
|---|---|---|---|
| Unit | [`test/unit/`](../test/unit) | Pure logic and single services: cricket maths, scoreboard, simulator, prediction lock and scoring, hub replay, rate limiters, auth, chat, moderation, LLM router, validators, Ask, push, summaries | Nothing (PGlite); Postgres, Redis optional |
| Web | `src/web/**/__tests__` | React panels, live reducer, socket backoff, PWA rules and service worker (jsdom + Testing Library) | Nothing |
| Integration | [`test/integration/`](../test/integration) | The real app booted in-process on an ephemeral port ([`helpers/server.ts`](../test/helpers/server.ts) `startTestServer`) with a fake LLM: HTTP layer, commentary upgrade flow, moderation, prediction lifecycle, game rollover, rate limits, auth security, WebSocket upgrade and limits, snapshot shape and freshness, graceful shutdown (including the real process on SIGTERM and SIGINT) | Nothing; Postgres, Redis optional |
| Contract | [`test/contract/`](../test/contract) | Black-box checks written from the brief: auth and roles, balls and scoreboard, WebSocket replay and fan-out, predictions, chat, Ask, admin simulate. The same files run against **a deployed URL** | Nothing locally; `BASE_URL` for a deployment |
| Security | [test/security](../test/security) | Regression checks covering authentication, proxy handling, rate limits, input validation, push, the client and AI guardrails | Nothing |
| Smoke and load | [`scripts/smoke.mjs`](../scripts/smoke.mjs), [`scripts/loadtest-ws.ts`](../scripts/loadtest-ws.ts) | 19 live checks against any URL; fan-out, order, completeness and reconnect replay with many sockets | A running server |
| Cluster | [`test/cluster/cluster.test.ts`](../test/cluster/cluster.test.ts) (`npm run test:cluster`) | Two in-process instances on one PostgreSQL and one Redis: one ball per slot, fan-out across instances, shared chat limit, one scoring per prediction, Redis loss and recovery, the writer stopped mid-stream | `TEST_DATABASE_URL` and `TEST_REDIS_URL` (the suite skips itself without both) |
| Browser end-to-end | [`test/e2e/`](../test/e2e) (`npm run test:e2e`) | The built app in a real browser, on a desktop and a phone viewport: live scoreboard and feed, sign-up, predictions (lock, duplicate, leaderboard), chat between two browser contexts and moderation, Ask answers and refusals, scorecard and match story, offline then online with no gap or duplicate in the feed, keyboard tabs, no console errors or failed `/api` calls, no sideways scroll at 320 px | Chrome (or Playwright's Chromium), a free port 8197 |

Not automated: PWA install and service worker behaviour (the e2e run blocks the service worker), and real LLM providers (use `npm run ai:smoke`).

## Browser end-to-end tests

`npm run test:e2e` runs Playwright ([`playwright.config.ts`](../playwright.config.ts)). Its `webServer` runs [`test/e2e/serve.mjs`](../test/e2e/serve.mjs), which builds the app (`npm run build`; set `E2E_SKIP_BUILD=1` to reuse `dist/`) and starts `node dist/server/index.js` on `127.0.0.1:8197` with:

- a fresh temporary `PGLITE_DIR`, deleted on exit (a developer's `.data` is never touched);
- no LLM providers (`LLM_PROVIDERS=none`), so chat moderation uses the rules only and Ask uses its rule planner and templates;
- `SIM_INTERVAL_MS=700`, `SIM_OVERS=50` (a game cannot roll over during the run), and test-only `ADMIN_EMAIL` / `ADMIN_PASSWORD` / `JWT_SECRET`.

It never reuses a running server: if port 8197 is taken, change it with `E2E_PORT`. The browser is the installed Chrome locally and Playwright's bundled Chromium with `E2E_BROWSER=chromium` (CI runs `npx playwright install --with-deps chromium` first). The `desktop` (1280 px) and `phone` (Pixel 7 emulation) projects run the same specs.

Forced events and bursts of balls go through `POST /api/matches/demo/simulate` as the admin. Tests wait on page state (`expect` retries and `expect.poll`), never on fixed sleeps. They run on one worker because they share one live match and admin bursts would otherwise lock the overs another test is predicting; a full run takes under a minute. Failures leave screenshots and traces in `test-results/e2e/` and an HTML report in `playwright-report/` (CI uploads both as the `playwright-failures` artifact).

The offline test uses `context.setOffline`: while offline, the admin bowls extra balls so the page demonstrably misses some, then on reconnect the feed's `data-seq` rows must be strictly consecutive and equal to `GET /api/matches/demo/balls`.

## Brief requirement to tests

| Requirement | Tests |
|---|---|
| M1 auth and roles | [`contract/auth.test.ts`](../test/contract/auth.test.ts), [`integration/security.test.ts`](../test/integration/security.test.ts), [`unit/auth.test.ts`](../test/unit/auth.test.ts), [`security/auth.security.test.ts`](../test/security/auth.security.test.ts) |
| M2 balls and scoreboard | [`contract/balls.test.ts`](../test/contract/balls.test.ts), [`unit/scoreboard.test.ts`](../test/unit/scoreboard.test.ts), [`unit/engine.test.ts`](../test/unit/engine.test.ts), [`unit/matchService.test.ts`](../test/unit/matchService.test.ts), [`integration/gameRollover.test.ts`](../test/integration/gameRollover.test.ts) |
| M3 realtime and replay | [`contract/websocket.test.ts`](../test/contract/websocket.test.ts), [`contract/simulate.test.ts`](../test/contract/simulate.test.ts), [`unit/hub.test.ts`](../test/unit/hub.test.ts), [`unit/hubPerf.test.ts`](../test/unit/hubPerf.test.ts), [`integration/wsLimits.test.ts`](../test/integration/wsLimits.test.ts), [`integration/snapshot.test.ts`](../test/integration/snapshot.test.ts), `scripts/loadtest-ws.ts` |
| M4 predictions | [`contract/predictions.test.ts`](../test/contract/predictions.test.ts), [`integration/predictionLifecycle.test.ts`](../test/integration/predictionLifecycle.test.ts), [`unit/predictions.test.ts`](../test/unit/predictions.test.ts) |
| M5 chat | [`contract/chat.test.ts`](../test/contract/chat.test.ts), [`unit/chat.test.ts`](../test/unit/chat.test.ts), `unit/moderation*.test.ts`, [`integration/moderation.test.ts`](../test/integration/moderation.test.ts), [`integration/rateLimits.test.ts`](../test/integration/rateLimits.test.ts) |
| M6a commentary | [`unit/commentary.test.ts`](../test/unit/commentary.test.ts), [`unit/validators.test.ts`](../test/unit/validators.test.ts), [`integration/commentary.test.ts`](../test/integration/commentary.test.ts) |
| M6b Ask the match | [`contract/ask.test.ts`](../test/contract/ask.test.ts), `unit/ask*.test.ts` |
| M7 product quality | `src/web/**/__tests__` (loading, empty and error states, keyboard and live-region behaviour) |
| G1 Redis fan-out | `RedisBus` in [`unit/hub.test.ts`](../test/unit/hub.test.ts), Redis limiter in [`unit/rateLimit.test.ts`](../test/unit/rateLimit.test.ts), [`cluster/cluster.test.ts`](../test/cluster/cluster.test.ts) |
| G2 summary | [`unit/summary.test.ts`](../test/unit/summary.test.ts) |
| Bonus: push, PWA, voice | [`unit/push.test.ts`](../test/unit/push.test.ts), `src/web/pwa/__tests__`, `src/web/features/notify`, `src/web/features/ask/__tests__` |

## Commands

| Command | Runs |
|---|---|
| `npm test` | All tests in `test/**` and `src/**`. Cluster checks need both service URLs. |
| `npm run test:unit` | `test/unit` only |
| `npm run test:integration` | `test/integration` |
| `npm run test:contract` | `test/contract` |
| `npm run test:cluster` | `test/cluster` (needs `TEST_DATABASE_URL` and `TEST_REDIS_URL`) |
| `npm run test:e2e` | Browser tests with Playwright (builds and starts the app itself; not part of `npm test`) |
| `npm run test:watch` | Vitest watch mode |
| `npx vitest run test/security` | The security suites (no dedicated script) |
| `npx vitest run src/web` | The web tests |
| `npx vitest run test/unit/hub.test.ts -t "gaps"` | One file, filtered by test name |
| `npm run typecheck` | `tsc` for `tsconfig.server.json` and `tsconfig.web.json` |
| `node scripts/smoke.mjs [URL]` | Contract smoke test against a running server |
| `npm run loadtest -- --url <URL> --clients 50 --duration 60` | WebSocket load and replay test (`--churn`, `--since`, `--max-spread-ms`, `--json`, `--deflate`; exit 1 on a gap, a duplicate or a ball slower than the spread limit) |
| `node scripts/bench-http.mjs <URL> -c 1,16,64 -d 10` | HTTP throughput and latency percentiles per concurrency level ([BENCHMARKS.md](BENCHMARKS.md)) |
| `npm run calibrate -- 1000` | Simulator statistics over 1,000 games |
| `npm run ai:smoke` | Live LLM probes with the keys in `.env` |

## Environment variables

| Variable | Effect |
|---|---|
| `TEST_DATABASE_URL` | Runs database tests on a real PostgreSQL. [`createTestDb`](../test/helpers/db.ts) creates a throwaway schema per test (`kbt_<hex>`) and drops it afterwards; integration servers use `kbi_<hex>` schemas. Use a database whose contents you do not need. Example: `TEST_DATABASE_URL=postgres://user:pass@127.0.0.1:5432/krikbuzz_test npm run test:unit` |
| `TEST_REDIS_URL` | Enables the suites marked `skipIf(!TEST_REDIS_URL)`: `RedisLimiter` with its Lua script and `RedisBus` with two instances; together with `TEST_DATABASE_URL` it also enables the cluster suite. Example: `TEST_REDIS_URL=redis://127.0.0.1:6379` |
| `PUSH_TEST_DATABASE_URL` | Runs the web-push suite ([`push.test.ts`](../test/unit/push.test.ts)) on a real, throwaway PostgreSQL instead of PGlite |
| `BASE_URL` | Points the **contract** suites at a deployed server instead of an in-process one |
| `ADMIN_EMAIL`, `ADMIN_PASSWORD` | With `BASE_URL`: enables the admin checks (simulate). Also read by `scripts/smoke.mjs` |
| `CONTRACT_BALLS` | Shortens the WebSocket load checks against a deployed demo (it plays one ball per 2.5 s) |

The test config builds its own `Config` (`NODE_ENV=test`, no `.env` read), so a developer's `GEMINI_API_KEY`, `DATABASE_URL` or `REDIS_URL` never leaks into a run.

## Against a deployed URL

```bash
BASE_URL=https://<URL> ADMIN_EMAIL=admin@krikbuzz.live ADMIN_PASSWORD='...' npm run test:contract
node scripts/smoke.mjs https://<URL>                    # quick: 19 checks in a few seconds
npm run loadtest -- --url https://<URL> --clients 200 --duration 120 --churn 0.2
```

Contract tests sign up throwaway fans (deployed links limit sign-ups per IP, so they wait out `429`s), place predictions for the next open overs, post chat and ask questions. They never need the admin unless the admin variables are set; admin-only files skip themselves. A deployed demo plays an over in about 15 s, so the lifecycle checks take correspondingly longer than the in-process run (80 ms per ball).

## What the main suites cover

- **Simulator and scoreboard** ([`engine.test.ts`](../test/unit/engine.test.ts), [`scoreboard.test.ts`](../test/unit/scoreboard.test.ts)): 150 complete games stay internally consistent; scoreboard figures equal an independent brute-force recomputation on 40 full games, prefixes cut mid-over, 1- and 2-over games and forced games full of extras; legal-ball overs; byes not charged to bowlers.
- **Match service** ([`matchService.test.ts`](../test/unit/matchService.test.ts)): seq gap-free under concurrent writers, slot claiming, game rollover and pruning, migrations under concurrency.
- **Predictions** ([`predictions.test.ts`](../test/unit/predictions.test.ts), [`integration/predictionLifecycle.test.ts`](../test/integration/predictionLifecycle.test.ts)): lock semantics, duplicates, 10/3/0 scoring, voided overs, idempotent scoring, reconcile.
- **Hub** ([`hub.test.ts`](../test/unit/hub.test.ts)): replay then live, queueing during replay, gap repair, resync reasons, backpressure and slow consumers, watchdog, `LocalBus`, `RedisBus` (with Redis), and a randomised drop, reorder, reconnect and slow-reader run. [`hubPerf.test.ts`](../test/unit/hubPerf.test.ts): corked replay bursts, one database read for simultaneous replays from the same point, no client stranded behind a shared read that predates its attach, pings spread over the interval with dead clients reaped, a mass replay spread over many event-loop turns.
- **Chat and moderation** ([`chat.test.ts`](../test/unit/chat.test.ts), [`moderationRules.test.ts`](../test/unit/moderationRules.test.ts), [`moderationReDoS.test.ts`](../test/unit/moderationReDoS.test.ts), [`integration/moderation.test.ts`](../test/integration/moderation.test.ts)): sanitising, 5 per 10 s, the slot hand-back, rules, ReDoS budgets, the model adding blocks but never lifting them, outages.
- **AI** ([`llm.test.ts`](../test/unit/llm.test.ts), [`llmProviders.test.ts`](../test/unit/llmProviders.test.ts), [`commentary.test.ts`](../test/unit/commentary.test.ts), [`validators.test.ts`](../test/unit/validators.test.ts), [`summary.test.ts`](../test/unit/summary.test.ts), `ask*.test.ts`): bucket and breaker behaviour, per-provider request shape and error handling, fallbacks, grounding validators (including adversarial mutations of real deliveries), the Ask corpus, fuzzing and "never invents a number". See [AI.md](AI.md#testing-the-ai).
- **HTTP and auth** ([`integration/httpLayer.test.ts`](../test/integration/httpLayer.test.ts), [`auth.test.ts`](../test/unit/auth.test.ts), [`integration/security.test.ts`](../test/integration/security.test.ts)): security headers, CSP, SPA fallback, gzip, CORS, body limits; forged, expired and tampered tokens; roles re-read from the database.
- **WebSocket endpoint** ([`integration/wsLimits.test.ts`](../test/integration/wsLimits.test.ts), [`contract/websocket.test.ts`](../test/contract/websocket.test.ts)): upgrade validation, caps, resync rules, replay-to-live under a fast stream (40 clients joining at random moments while balls arrive every 15 ms), 50-client fan-out, reconnect storms.
- **Snapshot and shutdown** ([`integration/snapshot.test.ts`](../test/integration/snapshot.test.ts), [`integration/shutdown.test.ts`](../test/integration/shutdown.test.ts)): snapshot shape, freshness and viewer count; shutdown with 25 clients (each gets close code 1001), a peer that never answers the close frame, stopping mid-tick, in-flight requests finishing, a taken port, and the real process exiting 0 on SIGTERM and SIGINT.
- **Cluster** ([`cluster/cluster.test.ts`](../test/cluster/cluster.test.ts)): see [SCALING.md](SCALING.md#what-was-verified). Redis is reached through a TCP relay owned by the test, so "Redis goes away" needs no control over the Redis process.

## Fixtures and fakes

- [`test/helpers/db.ts`](../test/helpers/db.ts): `createTestDb`, `seedMatch`, `makeUser`, `testConfig`.
- [`test/helpers/fakeLlm.ts`](../test/helpers/fakeLlm.ts): an OpenAI-compatible server with `echo-valid`, `mixed`, `hallucinate`, `garbage`, `fenced`, `slow:<ms>`, `status:<code>` and `status:400-json` modes; [`aiFixtures.ts`](../test/helpers/aiFixtures.ts), [`askFixtures.ts`](../test/helpers/askFixtures.ts) for deliveries and the question corpus.
- [`test/helpers/server.ts`](../test/helpers/server.ts) and [`contract.ts`](../test/helpers/contract.ts): in-process server, API client, WebSocket helpers and brute-force score recomputation shared by integration and contract suites. [`ws.ts`](../test/helpers/ws.ts): `WsClient` (records every frame with its arrival time, waits for a seq or a frame type), `seqFault` (reports the first gap, repeat or reordering in a seq list) and `arrivalSpreads`.
- Determinism: the simulator is seeded (`newGame(matchId, game)`), and services take injectable clocks (`LlmRouter`, `CommentaryService`, `MemoryLimiter`, `AskService`), so timing tests do not sleep.

## Continuous integration

[`.github/workflows/ci.yml`](../.github/workflows/ci.yml) runs on every push and pull request:

| Job | Steps |
|---|---|
| `verify` | `npm ci`, `npm run typecheck`, `npx vitest run test/unit src/web test/security` (PGlite), `npm run build` |
| `integration` | Postgres 16 and Redis 7 service containers; `DATABASE_URL`, `REDIS_URL` and the three `TEST_*` variables set; `npx vitest run test/unit` again with the real-service variants, then `npx vitest run test/integration test/contract test/cluster` |
| `e2e` | `npm ci`, Playwright's Chromium, `npm run test:e2e` (`E2E_BROWSER=chromium`); uploads `playwright-report/` and `test-results/` as an artifact when it fails |
| `docker` | Builds the image, starts it with no `DATABASE_URL` (so the PGlite fallback under `/data` is exercised) and curls `/api/health` and `/` |

Run the live checks separately. CI uses fake providers, and browser push delivery needs a real device.
