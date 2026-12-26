# Deployment

The app is one process type: it serves the SPA, `/api` and `/ws` on one port. Pick the target; every target builds from the same [`Dockerfile`](../Dockerfile) except the bare VM.

| Target | Files | Good for | Watch out for |
|---|---|---|---|
| Hugging Face Spaces | the [`Dockerfile`](../Dockerfile) plus a front-matter README (see below) | Free, no card, 2 vCPU / 16 GB, WebSockets, no cold start while it gets traffic | The disk is ephemeral: users, predictions and chat reset when the Space restarts; a Space with no visitors for about two days is paused (the keepalive workflow prevents that) |
| Render | [`render.yaml`](../render.yaml) | Free, Git-driven, managed Postgres | Free web service sleeps after 15 min idle (cold start about a minute); free Postgres expires after 30 days |
| Vercel (website) + any backend above | [`vercel.json`](../vercel.json) | A fast static front end on a CDN | Vercel only serves the website: the live match, WebSocket and database run on the backend, whose address goes in `VITE_API_ORIGIN` |
| Fly.io | [`fly.toml`](../fly.toml) | Always-on machine in Mumbai, WebSockets, easy second instance | Bring your own Postgres (or demo-only PGlite on an ephemeral disk) |
| Docker or Compose | [`Dockerfile`](../Dockerfile), [`docker-compose.yml`](../docker-compose.yml), [`deploy/Caddyfile`](../deploy/Caddyfile) | Local 2-instance cluster (Caddy, Postgres, Redis); any container host | The compose file ships demo admin credentials: do not expose it as is |
| Bare VM | `npm run build`, systemd, a reverse proxy | Full control | You manage TLS, restarts and Postgres |

The image was built and run in production mode on the author's machine and `scripts/smoke.mjs` passed 19 of 19 against the container (admin check included); the CI `docker` job repeats the build and smoke test on every push.

## Environment variables

Authoritative list: [`.env.example`](../.env.example) (every variable is read in [`src/server/config.ts`](../src/server/config.ts); a malformed value stops the boot with a message naming the variable).

| Variable | Needed? | Notes |
|---|---|---|
| `NODE_ENV` | Set `production` | The image, `render.yaml` and `fly.toml` set it. In production there is **no default admin** and `TRUST_PROXY` defaults to false |
| `ADMIN_EMAIL`, `ADMIN_PASSWORD` | Both, to have an admin | Creates an admin only for an unused email address at start-up. Existing fans retain their role. In production the server refuses to start when only one of the two is set; with neither it starts without an admin and logs a warning. Outside production they default to `admin@krikbuzz.live` / `admin12345`. `render.yaml` and `fly.toml` already set `ADMIN_EMAIL`, so on Fly only the password is needed; Render generates it |
| `DATABASE_URL` | Yes for anything shared or durable | Without it: embedded PGlite in `PGLITE_DIR` (`/data/pg` in the image). `sslmode=require` in the URL turns TLS on |
| `PORT`, `HOST` | Platform-specific | Default 8080 on 0.0.0.0 |
| `JWT_SECRET` | Optional | Blank: generated once and stored in the database (shared by all instances) |
| `TRUST_PROXY` | Behind a proxy | Use the exact number of trusted hops. A single reverse proxy that appends the real peer address uses `1`. Direct servers use `false`. Restrict access to the app port to the proxy. |
| `REDIS_URL` | Only for 2 or more instances | Cross-instance WebSocket fan-out and shared rate limits |
| `GEMINI_API_KEY`, `GROQ_API_KEY`, `OPENROUTER_API_KEY`, `CLOUDFLARE_API_TOKEN` + `CLOUDFLARE_ACCOUNT_ID`, `OPENAI_COMPAT_BASE_URL` | Optional | Without any, commentary, Ask and summaries are deterministic and moderation is rule-only ([AI.md](AI.md)); where to get each key and its free-tier limits: [PROVIDERS.md](PROVIDERS.md) |
| `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT` | Optional | Blank: a key pair is generated once and stored in the database; `npm run vapid` prints a fresh pair |
| `CORS_ORIGINS`, `PUBLIC_URL`, `LOG_LEVEL`, `INSTANCE_ID` | Optional | `*`, none, `info`, pid plus a random suffix |

### Secrets

- Never commit them: `.env` and `.env.*` are git-ignored (only `.env.example` is tracked). Locally copy it to `.env`; the server and `docker compose` read it.
- Render: `render.yaml` lists the secrets with `sync: false`; the dashboard asks for them **when the blueprint is first created** and never stores them in Git. Change them later under the service's Environment tab. Fly: `fly secrets set ...`. Containers and VMs: the platform's secret store or a root-only `EnvironmentFile`.
- The admin password is only used when the admin account does not exist yet: an existing account's password is **never overwritten**, so changing `ADMIN_PASSWORD` later does nothing. To reset it, delete the row (`DELETE FROM users WHERE email = 'admin@krikbuzz.live'`) and restart, or use a new `ADMIN_EMAIL`.
- An LLM key is read from the environment only. `npm run ai:smoke` shows which providers are active without printing keys; `/api/ready` shows their health.

## Hugging Face Spaces (Docker)

Free, no card, an always-on container while it gets traffic and no 15-minute sleep, which makes it the most forgiving host for a live demo. The free disk is ephemeral: when the Space restarts, the embedded database starts again (the demo match simply begins a new game; fans sign up again). For durable data set `DATABASE_URL` to an external Postgres. Check its free plan against a simulator that writes every 2.5 s: Neon's free compute allowance (100 CU-hours a month, as of Dec 2026) is used up in about 17 days by a database that never idles, so it would be suspended until the next billing period; a Supabase free project stays active while it gets queries but is paused after a week without any.

1. huggingface.co, **New Space**, SDK **Docker** (blank), public. The URL is `https://<user>-<space>.hf.space`.
2. Space **Settings, Variables and secrets**: secrets `ADMIN_PASSWORD`, `JWT_SECRET` (`openssl rand -hex 32`, keeps logins valid across restarts) and your provider keys (rotate any key that was ever pasted into a chat); variables `ADMIN_EMAIL=admin@krikbuzz.live` and `TRUST_PROXY=1`. The image already sets `NODE_ENV=production` and `PORT=8080`.
3. Push the code from a throwaway branch that carries the Space front matter, so the GitHub README stays clean:

```bash
git checkout -b hf-space
{ printf -- '---\ntitle: Krikbuzz Live\nsdk: docker\napp_port: 8080\n---\n\n'; cat README.md; } > /tmp/README.hf.md && mv /tmp/README.hf.md README.md
git commit -am "Hugging Face Space front matter"
git remote add space https://huggingface.co/spaces/<user>/<space>
git push --force space hf-space:main    # user name: your HF user, password: a write token from huggingface.co/settings/tokens
git checkout main
```

4. The Space builds the Dockerfile (a few minutes). Open the URL, then run the verification below. Submit the direct `https://<user>-<space>.hf.space` address, not the huggingface.co page: that page embeds the app in an iframe, which the app's `X-Frame-Options` / `frame-ancestors` headers refuse.
5. Set the GitHub repository variable `LIVE_URL` to the Space URL so [`keepalive.yml`](../.github/workflows/keepalive.yml) pings it every 5 minutes (a Space with no visitors for about two days is paused).

## Render

1. Push this repository to GitHub.
2. Render dashboard, **New**, **Blueprint**, pick the repository. It reads `render.yaml`: a Docker web service `krikbuzz-live-2345` (free plan, region Singapore, health check `/api/health`, auto-deploy on commit) and a free Postgres `krikbuzz-db` on the private network (`ipAllowList: []`).
3. When prompted, enter `GROQ_API_KEY` (the only question). `JWT_SECRET` and `ADMIN_PASSWORD` are generated: read the password under the service's Environment tab. Other providers can be added there later, together with `LLM_PROVIDERS`.
4. Wait for the first deploy, open the service URL and run the verification below.
5. Free-tier care: set the GitHub repository variable `LIVE_URL` (Settings, Secrets and variables, Actions, Variables) to the service URL so [`keepalive.yml`](../.github/workflows/keepalive.yml) pings `/api/health` every 5 minutes. GitHub may delay scheduled runs and disables them in a public repository after 60 days of inactivity. Recreate or upgrade the free Postgres before it expires (30 days, then a 14-day grace period).
6. A second web instance needs Redis: uncomment the `REDIS_URL` entry and the `keyvalue` service in `render.yaml`.

## Vercel (website) with the backend on Render

Optional: the Render URL alone already serves the whole app. Vercel functions cannot run the simulator or hold the fans' WebSockets, so the browser calls the backend directly.

1. Deploy the backend first (Render, above) and copy its URL.
2. vercel.com, **Add New, Project**, import this repository. [`vercel.json`](../vercel.json) sets the build command, output folder, page fallback, cache and security headers: change nothing there.
3. Add the environment variable `VITE_API_ORIGIN` with the backend URL, for example `https://krikbuzz-live-2345.onrender.com`, and deploy. It is baked in at build time: redeploy after changing it. Without it the build stops with a message.
4. `CORS_ORIGINS` on the backend is `*` by default (sign-in uses a bearer token, not cookies). To restrict it, set it to the Vercel address.

## Fly.io

```bash
fly launch --copy-config --no-deploy      # app names are global: rename `app` in fly.toml if taken
fly secrets set ADMIN_PASSWORD='...' JWT_SECRET="$(openssl rand -base64 32)" \
    DATABASE_URL='postgres://...' GEMINI_API_KEY='...'
fly deploy
```

`fly.toml` keeps one machine always on (`auto_stop_machines = "off"`, because the simulator and every socket need it), health-checks `/api/health` with a 30 s grace period for migrations, sends SIGTERM with a 30 s timeout for a clean close, and sets WebSocket concurrency limits (`soft_limit` 500, `hard_limit` 4000: configured guards, not measured capacity). Any Postgres works (Fly Postgres, Neon, Supabase). Without `DATABASE_URL` the app falls back to PGlite on the machine's disk, which is reset on every deploy: demo only.
Two instances (G1): `fly redis create`, `fly secrets set REDIS_URL=<url>`, `fly scale count 2`.

## Docker and Compose

Single container:

```bash
docker build -t krikbuzz-live .
docker run -p 8080:8080 -v krikbuzz-data:/data -e ADMIN_EMAIL='admin@example.com' -e ADMIN_PASSWORD='change-me' krikbuzz-live
```

The image runs as the unprivileged `node` user with `NODE_ENV=production`, keeps PGlite in the `/data` volume and has a `HEALTHCHECK` on `/api/health`. In production an admin is created only when **both** `ADMIN_EMAIL` and `ADMIN_PASSWORD` are set.

Cluster (2 instances, Postgres 16, Redis 7, Caddy round-robin):

```bash
cp .env.example .env          # optional: LLM keys, ADMIN_PASSWORD
docker compose up --build     # http://localhost:8080   (PROXY_PORT=9090 to change)
docker compose down -v        # also deletes the Postgres volume
```

Set both `ADMIN_EMAIL` and `ADMIN_PASSWORD` to create an admin. The database password in Compose is for local use. Keep this stack private. Caddy routes requests to both instances.

## Bare VM

```bash
# Node 20.19 or newer (the Docker image uses Node 22), a Postgres reachable from the VM
git clone <repo> /opt/krikbuzz && cd /opt/krikbuzz
npm ci && npm run build               # dist/web and dist/server
```

`/etc/krikbuzz.env`: `NODE_ENV=production`, `PORT=8080`, `TRUST_PROXY=1`, `DATABASE_URL=...`, `ADMIN_EMAIL=...`, `ADMIN_PASSWORD=...` (plus optional keys). A minimal systemd unit:

```ini
[Service]
User=krikbuzz
WorkingDirectory=/opt/krikbuzz
EnvironmentFile=/etc/krikbuzz.env
ExecStart=/usr/bin/node dist/server/index.js
Restart=always
KillSignal=SIGTERM
TimeoutStopSec=15
[Install]
WantedBy=multi-user.target
```

Put TLS in front with Caddy (automatic HTTPS, WebSocket upgrades pass through): `krikbuzz.example.com { reverse_proxy 127.0.0.1:8080 }`. Any proxy must allow long-lived WebSockets (the server pings every 20 s) and set `X-Forwarded-For`.

## Verify a deployment

```bash
curl -s https://<URL>/api/health          # exactly {"status":"ok"}
curl -s https://<URL>/api/ready           # db, bus, sim, connections, ai, push
ADMIN_EMAIL=... ADMIN_PASSWORD=... node scripts/smoke.mjs https://<URL>
npm run loadtest -- --url https://<URL> --clients 100 --duration 60
```

`smoke.mjs` runs 19 contract checks (health, auth, matches, balls and a new ball within 4 s, WebSocket replay then live, predictions create, duplicate, locked and invalid, leaderboard, chat normal, abusive and burst, Ask answer and refusal, simulate as nobody, fan and admin; the admin check is skipped without the two variables) and exits 1 on any failure. `BASE_URL` can replace the argument. It signs up throwaway fans on the target. `loadtest-ws.ts` opens real clients and reports fan-out spread, order, completeness and reconnect replay (exit 1 when a check fails; `--help` lists the options).

## Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| Server log says `web client build not found: serving the API only` | `dist/web` is missing | `npm run build` (the Docker image does it) |
| Cannot sign in as admin in production | `ADMIN_EMAIL` and `ADMIN_PASSWORD` were not both set (no defaults in production; with only one the boot fails with a message), or the admin was created earlier with another password | Use a new, unclaimed admin email address and set both variables before startup |
| Everyone gets `429`, or per-IP limits trip at once | `TRUST_PROXY` is off behind a proxy, so all fans share the proxy's IP | `TRUST_PROXY=1` (for one proxy) |
| WebSocket drops every minute or so | Proxy idle timeout shorter than the 20 s ping allows for | Raise the timeout; check the proxy forwards upgrades |
| Site is slow to answer after a quiet period | Free tier slept | Enable the keepalive workflow; expect a cold start of about a minute |
| The demo restarts from game 1 and `seq` starts over after every deploy | PGlite on an ephemeral disk (clients get a `resync` frame and reload) | Use `DATABASE_URL`, or mount a volume at `PGLITE_DIR` |
| With 2 instances, chat or balls appear late or only on one | `REDIS_URL` missing or unreachable: `/api/ready` shows `bus.kind: "local"` or `healthy: false` | Fix Redis; balls still arrive within seconds via the database watchdog |
| Boot fails with `Environment variable X must be ...` | Config validation | Correct that value (`.env.example` shows the format) |
| Database SSL errors | TLS expected but not enabled, or the reverse | Set `DATABASE_SSL=true` or `false`; `sslmode=require` in the URL enables it |
| `EADDRINUSE` | Port taken | Change `PORT` (compose: `PROXY_PORT`) |
| No AI lines | No key, `LLM_PROVIDERS` excludes it, or the budget is spent | `npm run ai:smoke`; read `ai` in `/api/ready` |
| No push notifications | Needs HTTPS (or localhost), a service worker and notification permission | Enable the bell in the app; `GET /api/push/key` should say `enabled: true` |
