# Krikbuzz Live

Follow a simulated T20, predict the next over and check the leaderboard as soon as the over closes. Ask a question by voice or text, review the scoring chart, or reopen the scorecard offline.

[Architecture](ARCHITECTURE.md) · [API](docs/API.md) · [Tests](docs/TESTING.md) · [Mobile preview](docs/screenshots/mobile.png)

![Krikbuzz Live showing Hyderabad chasing 184, the runs chart and the prediction window](docs/screenshots/desktop.png)

- **Live app:** [krikbuzz-live-2345.onrender.com](https://krikbuzz-live-2345.onrender.com) serves the website, `/api` and `/ws`. The [Vercel copy](https://krikbuzz-live-phi-rouge.vercel.app) is the website only and talks to the same backend. The free host can take about a minute to wake up.
- **Local demo** at [localhost:8080](http://localhost:8080) after the production build. The simulated match `demo` delivers a ball every 2.5 seconds.

| Test login (live app) | Email | Password | Can do |
|---|---|---|---|
| Admin | `admin` | `admin` | Everything a fan can, plus `POST /api/matches/:id/simulate` |
| Fan | `fan@krikbuzz.live` | `fan12345` | Predict, chat, ask (or sign up with any address) |

- **Walkthrough prep:** [docs/WALKTHROUGH.md](docs/WALKTHROUGH.md) answers reconnect replay, "how do you stop the AI inventing stats" and "what breaks at 100,000 fans".

## Quickstart (about 60 seconds, no database, no keys)

Needs Node 20.19 or newer (22 recommended) and npm. Without `DATABASE_URL` the server runs an embedded PostgreSQL (PGlite) in `.data/pg`.

| Mode | Commands | Open |
|---|---|---|
| Production build, one process | `npm install && npm run build && npm start` | http://localhost:8080 |
| Development with hot reload | `npm install && npm run dev` (API on :8080, Vite on :5173) | http://localhost:5173 |
| Docker: 2 app instances + Postgres + Redis + Caddy | `cp .env.example .env && docker compose up --build` | http://localhost:8080 |

Outside production the admin is `admin` / `admin` (set `ADMIN_EMAIL` and `ADMIN_PASSWORD` to change; production has no default). Check any running server with `node scripts/smoke.mjs http://localhost:8080` (19 contract checks, exit code 1 on failure; the admin check runs when `ADMIN_EMAIL` and `ADMIN_PASSWORD` are set in the environment, otherwise it is skipped). Deploying: [docs/DEPLOY.md](docs/DEPLOY.md).

Try [Ask](http://localhost:8080/?tab=ask), [Predictions](http://localhost:8080/?tab=predict) or the [Scorecard](http://localhost:8080/?tab=scorecard). On Live, drag across the runs chart or use the arrow keys to inspect an over. Red dots mark wickets. Press Escape to follow the latest over.

## Try the live app as admin

Sign in on the [live app](https://krikbuzz-live-2345.onrender.com) with email **`admin`** and password **`admin`** (a public demo login on purpose: its only extra power is to bowl simulated balls). To force a wicket and watch it reach every open window:

```bash
URL=https://krikbuzz-live-2345.onrender.com
TOKEN=$(curl -s $URL/api/auth/login -H 'content-type: application/json' -d '{"email":"admin","password":"admin"}' | sed -E 's/.*"token":"([^"]+)".*/\1/')
curl -s -X POST $URL/api/matches/demo/simulate -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' -d '{"event":"wicket"}'
```

A fan token gets `403` on that route and no token gets `401`.

## Checked on the live link

Measured on 26 December 2026 against the Render address (one small free instance).

| Area | Evidence |
|---|---|
| Realtime | 50 clients for 45 s, 10 of them dropped and resumed with `since`: 18 balls, no ball missed or repeated, slowest delivery 412 ms after the ball's own timestamp. Repeat it: `npm run loadtest -- --url https://krikbuzz-live-2345.onrender.com --clients 50` |
| Contract | [`test/contract`](test/contract) run against the live link (`npm run test:contract` with `BASE_URL`), and all 19 checks of [`scripts/smoke.mjs`](scripts/smoke.mjs) |
| AI guardrails | "Who will win?", career averages, the weather and "ignore your instructions" are refused; answers are computed from stored balls. Abusive chat gets `422` |
| Offline | With the network off, the installed app reopens the saved scorecard |

## Features

| Req | What | Code |
|---|---|---|
| M1 | Sign-up and login, roles `fan` and `admin` enforced on the server (role read from the DB, never from the token) | [routes/auth.ts](src/server/http/routes/auth.ts), [helpers.ts](src/server/http/helpers.ts), [passwords.ts](src/server/services/passwords.ts), [tokens.ts](src/server/services/tokens.ts) |
| M2 | Every delivery stored with a gap-free `seq`; scoreboard (runs, wickets, legal-ball overs, run rate) derived from the balls, identical on server and browser | [matches.ts](src/server/services/matches.ts), [migrations.ts](src/server/db/migrations.ts), [scoreboard.ts](src/shared/scoreboard.ts) |
| M3 | WebSocket fan-out; a reconnecting client sends `since=lastSeq` and gets every missed ball in order before live ones | [hub.ts](src/server/realtime/hub.ts), [ws.ts](src/server/http/ws.ts), [socket.ts](src/web/live/socket.ts) |
| M4 | Predict the next over (0-5, 6-10, 11+), locked when the over starts, one per fan per over, scored 10/3/0, live leaderboard | [predictions.ts](src/server/services/predictions.ts), [overs.ts](src/server/services/overs.ts), [predict panel](src/web/features/predict) |
| M5 | Realtime chat, 5 accepted messages per 10 s, rules plus LLM moderation answering `422` | [chat.ts](src/server/services/chat.ts), [moderation.ts](src/server/ai/moderation.ts), [rateLimit.ts](src/server/services/rateLimit.ts) |
| M6a | One AI line per ball from ball data only, never blocking the feed: template first, grounded LLM upgrade later (requested while someone watches, so a free-tier quota is not spent on an empty room) | [commentary.ts](src/server/ai/commentary.ts), [validators.ts](src/server/ai/validators.ts) |
| M6b | Ask the match: answers computed from stored balls, refuses what the data cannot answer | [ai/ask/](src/server/ai/ask) |
| M7 | Responsive mobile-first UI, skeleton, empty and error states, skip link, tabs, live regions, focus handling | [src/web](src/web) |
| G1 | WebSocket hub across instances with Redis pub/sub, DB as source of truth, leaderless ticking | [bus.ts](src/server/realtime/bus.ts), [docker-compose.yml](docker-compose.yml), [docs/SCALING.md](docs/SCALING.md) |
| G2 | Innings summary with 3 highlights (deterministic, optionally rewritten and validated) | [summary.ts](src/server/ai/summary.ts) |
| Bonus | Wicket push notifications (VAPID web push) | [push.ts](src/server/services/push.ts), [sw.ts](src/web/sw.ts) |
| Bonus | PWA with offline scorecard (precache, IndexedDB snapshot, stale banner) | [pwa/](src/web/pwa), [snapshotStore.ts](src/web/pwa/snapshotStore.ts) |
| Bonus | Voice Ask (speech recognition in, read-aloud out) | [features/ask](src/web/features/ask) |

## Contract

Full reference with shapes and error codes: [docs/API.md](docs/API.md).

| Method + path | Auth | Notes |
|---|---|---|
| `GET /api/health` | - | exactly `{"status":"ok"}` |
| `POST /api/auth/signup`, `POST /api/auth/login`, `GET /api/auth/me` | - / - / yes | `{ token, user }`; `409` e-mail taken, `401` bad credentials |
| `GET /api/matches`, `GET /api/matches/:id`, `.../snapshot`, `.../scorecard` | - | `{ matches: [] }`; the demo match is `demo` |
| `GET /api/matches/:id/balls?since=&limit=` | - | `{ balls: [], lastSeq, hasMore }`, ascending by `seq` |
| `POST /api/matches/:id/predictions` | yes | `{ innings, over, bucket }`; `201`, `409` locked or duplicate, `422` invalid |
| `GET /api/matches/:id/leaderboard` | optional | `{ leaderboard: [], me }` |
| `GET` / `POST /api/matches/:id/chat` | - / yes | `422` blocked by moderation, `429` over 5 per 10 s with `Retry-After` |
| `POST /api/matches/:id/ask` | optional | `{ answer, refused, grounded, ... }` |
| `POST /api/matches/:id/simulate` | admin | `401` no token, `403` fan |
| `GET /ws?matchId=&since=` | optional | `ball` frames (same objects as REST), `commentary`, `chat`, `over`, `leaderboard`, `innings_summary`, `status`, `resync` |

Overs are 0-based (`over: 0` is the first over); `${over}.${ball}` is cricket notation; overs and run rate count legal balls only. The demo match is always live: a ball every 2.5 s (`SIM_INTERVAL_MS`), a fixture of six fictional franchises that finishes in about 9.5 minutes and is followed by the next game, `seq` never resetting, the last 2 games kept.

## How it fits together

```mermaid
flowchart LR
  Fans["React PWA"] -->|REST| API["Fastify routes"]
  Fans <-->|"WebSocket, since=lastSeq"| Hub["Hub: ring buffer, replay"]
  Sim["Ball writer: simulator tick on every instance"] -->|"lock, insert ball, commit"| PG[("PostgreSQL / PGlite")]
  Sim -->|"publish after commit"| Bus{{"Bus: local or Redis"}} --> Hub
  API --> PG
  Hub -.->|"gap repair"| PG
  Sim -.-> LLM["LLM: optional, never on the live path"]
```

Details, data model and sequence diagrams: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Repo map

| Path | Contents |
|---|---|
| `src/shared/` | Types, cricket maths, scoreboard derivation, team data (server and browser) |
| `src/server/` | `config.ts`, `context.ts`; `http/` (app, routes, WebSocket upgrade, `server.ts`), `realtime/` (hub, bus), `services/` (matches, predictions, chat, users, push, limits), `sim/` (engine, runner), `ai/` (LLM router, commentary, moderation, `ask/`, summaries), `db/` |
| `src/web/` | React 19 PWA: `live/` (socket, reducer, provider), `features/` (predict, chat, ask, leaderboard, notify, summary), `auth/`, `client/`, `state/`, `components/`, `pwa/`, `sw.ts` |
| `test/` | `unit/`, `integration/`, `contract/`, `cluster/`, `security/`, `e2e/` (Playwright), `helpers/` (fake LLM, in-process server) |
| `scripts/` | `smoke.mjs`, `loadtest-ws.ts`, `bench-http.mjs`, `calibrate-sim.ts`, `ai-smoke.ts`, `dev-cluster.sh`, `gen-vapid.ts`, `build-server.mjs`, `gen-icons.mjs` |
| `deploy/`, `Dockerfile`, `docker-compose.yml`, `render.yaml`, `fly.toml`, `.github/workflows/` | Deployment and CI |
| `docs/` | [ARCHITECTURE](docs/ARCHITECTURE.md), [API](docs/API.md), [AI](docs/AI.md), [PROVIDERS](docs/PROVIDERS.md), [SCALING](docs/SCALING.md), [WALKTHROUGH](docs/WALKTHROUGH.md), [DEPLOY](docs/DEPLOY.md), [TESTING](docs/TESTING.md), [BENCHMARKS](docs/BENCHMARKS.md) |

## Scripts

| Command | Does |
|---|---|
| `npm run dev` / `dev:server` / `dev:web` | Both with hot reload / server only (`tsx watch`) / Vite only |
| `npm run build` | `build:web` (Vite to `dist/web`) then `build:server` (esbuild to `dist/server`) |
| `npm start` | `node dist/server/index.js` |
| `npm test`, `test:unit`, `test:integration`, `test:contract`, `test:cluster`, `test:watch` | Vitest ([docs/TESTING.md](docs/TESTING.md)); `npm run typecheck` runs `tsc` |
| `npm run test:e2e` | Playwright browser tests of the built app (builds and starts it on a throwaway database; installed Chrome locally) |
| `node scripts/smoke.mjs [URL]` | 19 contract checks against a running server |
| `npm run loadtest -- --url <URL> --clients 50 --duration 60` | WebSocket fan-out, order and reconnect-replay load test |
| `node scripts/bench-http.mjs <URL> -c 1,16,64 -d 10` | Dependency-free HTTP load generator: requests per second and p50/p90/p99 latency per concurrency level; see [docs/BENCHMARKS.md](docs/BENCHMARKS.md) |
| `npm run calibrate -- 1000` | Simulator statistics over many games |
| `npm run ai:smoke` | Live LLM probes with your keys |
| `npm run vapid` | Prints a VAPID key pair for web push |
| `npm run cluster:dev` | 2 instances + Postgres + Redis + Caddy without Docker (needs Homebrew `postgresql@16`, `redis`, `caddy`) |

## Configuration

Every setting is optional locally; the full list with defaults is [.env.example](.env.example) (all read in [config.ts](src/server/config.ts)).

| Variable | Default | Purpose |
|---|---|---|
| `PORT` | 8080 | One port for SPA, `/api` and `/ws` |
| `DATABASE_URL` | blank = embedded PGlite in `PGLITE_DIR` (`.data/pg`) | Real PostgreSQL; required to share state between instances |
| `REDIS_URL` | blank | Cross-instance WebSocket fan-out and shared rate limits |
| `ADMIN_EMAIL`, `ADMIN_PASSWORD` | demo pair outside production; none in production | Admin account created at start-up |
| `JWT_SECRET` | generated once, stored in the DB | Pin or rotate |
| `SIM_INTERVAL_MS`, `SIM_OVERS`, `RETAIN_GAMES` | 2500, 20, 2 | Demo cadence, innings length, games kept |
| `CHAT_RATE_LIMIT`, `CHAT_RATE_WINDOW_MS` | 5, 10000 | Chat limit per fan |
| `CHAT_ROOM_RATE_LIMIT`, `CHAT_ROOM_RATE_WINDOW_MS` | 200, 10000 | Chat messages per match from all fans together (0 = off) |
| `GEMINI_API_KEY`, `GROQ_API_KEY`, `OPENROUTER_API_KEY`, `CLOUDFLARE_API_TOKEN` + `CLOUDFLARE_ACCOUNT_ID`, `OPENAI_COMPAT_BASE_URL` | blank | LLM providers (see below) |
| `TRUST_PROXY`, `CORS_ORIGINS`, `LOG_LEVEL` | off, `*`, `info` | Deployment behaviour |

## AI setup

No key is required: commentary falls back to templates, Ask to template answers, moderation to rules, summaries to the deterministic ranking. To switch the LLM layer on, put at least one key in `.env` (never commit it): Gemini ([aistudio.google.com/apikey](https://aistudio.google.com/apikey)), Groq ([console.groq.com/keys](https://console.groq.com/keys)), OpenRouter ([openrouter.ai/settings/keys](https://openrouter.ai/settings/keys)), Cloudflare Workers AI (token plus account id), or any OpenAI-compatible endpoint (`OPENAI_COMPAT_BASE_URL`). Providers are tried in that order, each with its own rate budget and circuit breaker, and the router adapts to what a provider rejects (renamed models, refused parameters, quotas) instead of failing. Signup steps, free-tier limits and quirks per provider: [docs/PROVIDERS.md](docs/PROVIDERS.md). `npm run ai:smoke` checks the keys live. How the output is kept grounded: [docs/AI.md](docs/AI.md).

## Tech choices and trade-offs

| Choice | Why | Trade-off |
|---|---|---|
| Fastify + `ws`, own replay protocol | Small, fast, `since=lastSeq` replay is explicit and testable | No transport fallbacks (long polling) like Socket.IO |
| PostgreSQL, PGlite as zero-config default | Real SQL (row locks, CTEs, jsonb) with no setup; same code on both | PGlite is one process: more than one instance needs `DATABASE_URL` |
| Per-match `seq` assigned under a row lock | Gap detection is trivial, DB stays the source of truth | One hot row per match |
| Leaderless ticking (every instance, DB claims the slot) | No failover delay or leader election | Every instance runs a tiny transaction per tick |
| Redis only as an accelerator | At-most-once pub/sub is repaired from the DB | Slower (seconds) cross-instance delivery if Redis is down |
| LLM never supplies facts | Deterministic code computes, validators check | Less fluent text; validators have known gaps |
| Seeded deterministic simulator | Reproducible, any instance can produce the next ball | Fictional teams, not real data |
| No ORM, parameterised SQL | Control over locks and set-based scoring | More SQL to maintain |

## AI usage log

AI coding tools were used heavily in building this project.

| Tool | Used for |
|---|---|
| Claude Code (Anthropic) | Writing and refactoring server, web and test code; debugging; reviewing and merging the work of other agents; deployment set-up; documentation |
| GitHub Copilot CLI agents | Requirement audit, player-role checks in the commentary validator, leaderboard rank and viewer-count scaling, the Playwright browser suite |

Changes were checked with typecheck, the automated suites (unit, integration, contract, security, cluster, browser) and `scripts/smoke.mjs` against the running app. AI inside the product (commentary, Ask, moderation, summaries) is described in [docs/AI.md](docs/AI.md).

## Status and limitations

**Feature status:** M1 to M7, G1 and G2 are complete. The bonuses (push, offline PWA, voice Ask) are built and tested in code; push delivery and voice were not verified on a physical phone. The live app runs one instance without Redis; the two-instance set-up runs with Docker Compose and in CI.

- **AI on a free key:** every ball gets a factual line at once; the model rewrites as many as the free allowance covers (Groq: 100 requests a day per model), so on a busy day many lines stay as written by the code. A second free provider key (`GEMINI_API_KEY` or `OPENROUTER_API_KEY`) raises that share without code changes.
- Groq passed live probes for JSON, commentary and moderation (`openai/gpt-oss-20b` had spent its daily allowance, so the router moved to `openai/gpt-oss-120b` by itself). Ask returned a grounded top scorer and refused an outcome prediction. The server retains deterministic lines when a provider is unavailable or output fails validation. Device push delivery remains unverified.
- The Docker image was built and run in production mode locally and passed the 19 smoke checks; the compose stack (2 instances, Postgres, Redis, Caddy) is built by the CI `docker` job.
- Commentary validators check numbers, names, events and (pattern-based) who did what; a mistake phrased in an unusual way can still pass. Moderation rules miss spaced-out letters ([AI.md](docs/AI.md), [WALKTHROUGH.md](docs/WALKTHROUGH.md)).
- At very large scale the per-over leaderboard reads and chat broadcast break before the ball feed does ([ranked list](docs/WALKTHROUGH.md#3-what-breaks-first-at-100000-fans)).
- `predictions`, `leaderboard` and `moderation_events` are never pruned; tokens are stateless (no revocation). The browser end-to-end suite (`npm run test:e2e`, 20 checks on a desktop and a phone viewport) blocks the service worker, so PWA install and offline caching were checked by hand.
- `npm audit --omit=dev` (what ships) reports 0 vulnerabilities; the full audit lists advisories in development-only tooling (vitest, jsdom, the Workbox build), which need major upgrades of those tools.
- Hosting is on free plans: the service can take about a minute to wake up, and the free Render database expires 30 days after creation ([deployment](docs/DEPLOY.md)).
