#!/usr/bin/env bash
# Local 2-instance cluster without Docker (G1: WebSocket fan-out across instances through Redis pub/sub).
# Starts a throwaway PostgreSQL 16, Redis and two instances of the built server behind a round-robin Caddy proxy.
# Ctrl-C stops only what this script started and deletes its own temp dir.
#
#   bash scripts/dev-cluster.sh            (or: npm run cluster:dev; runs `npm run build` if dist/server/index.js is missing)
#
# Needs Homebrew postgresql@16, redis and caddy. Overridable via environment:
#   PROXY_PORT=8080 APP_A_PORT=8081 APP_B_PORT=8082 PG_PORT=54391 REDIS_PORT=6391 SIM_INTERVAL_MS=2500
#   PROXY_BIND=127.0.0.1 (0.0.0.0 exposes the proxy on the LAN)  ADMIN_EMAIL / ADMIN_PASSWORD (demo defaults)
#   PGBIN, CADDY_BIN, REDIS_BIN, SERVER_ENTRY, KB_TMP_BASE
set -euo pipefail
# A closed output pipe must not kill the script before it has torn the cluster down.
trap '' PIPE

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PROXY_PORT="${PROXY_PORT:-8080}"
APP_A_PORT="${APP_A_PORT:-8081}"
APP_B_PORT="${APP_B_PORT:-8082}"
PG_PORT="${PG_PORT:-54391}"
REDIS_PORT="${REDIS_PORT:-6391}"
SIM_INTERVAL_MS="${SIM_INTERVAL_MS:-2500}"
PROXY_BIND="${PROXY_BIND:-127.0.0.1}"
ADMIN_EMAIL="${ADMIN_EMAIL:-admin@krikbuzz.live}"
ADMIN_PASSWORD="${ADMIN_PASSWORD:-admin12345}"
SERVER_ENTRY="${SERVER_ENTRY:-$ROOT/dist/server/index.js}"
TMP_BASE="${KB_TMP_BASE:-/private/tmp}"

RUN_DIR=""
PIDS=""
PG_STARTED=0

die() {
  echo "dev-cluster: $*" >&2
  exit 1
}

# True when something already accepts TCP connections on the port.
port_busy() {
  (exec 3<>"/dev/tcp/127.0.0.1/$1") 2>/dev/null
}

redis_ready() {
  local reply
  (exec 3<>"/dev/tcp/127.0.0.1/$1" && printf 'PING\r\n' >&3 && read -r -t 2 reply <&3 && [ "${reply%$'\r'}" = "+PONG" ]) 2>/dev/null
}

cleanup() {
  local code=$?
  trap - EXIT INT TERM HUP
  set +e
  local pid rev="" n alive
  if [ -n "$PIDS" ]; then echo "dev-cluster: stopping..." >&2; fi
  for pid in $PIDS; do rev="$pid $rev"; done
  for pid in $rev; do kill "$pid" 2>/dev/null; done
  n=0
  while [ "$n" -lt 50 ]; do
    alive=0
    for pid in $rev; do kill -0 "$pid" 2>/dev/null && alive=1; done
    [ "$alive" = 0 ] && break
    sleep 0.1
    n=$((n + 1))
  done
  for pid in $rev; do kill -0 "$pid" 2>/dev/null && kill -9 "$pid" 2>/dev/null; done
  wait 2>/dev/null
  if [ "$PG_STARTED" = 1 ]; then "$PGBIN/pg_ctl" -D "$RUN_DIR/pg" -m fast -w stop >/dev/null 2>&1; fi
  case "$RUN_DIR" in
    */kb-cluster-*) rm -rf "$RUN_DIR" ;;
  esac
  exit "$code"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM HUP

# Waits until a URL answers 2xx; fails early (with the log tail) if the process dies.
wait_for_http() {
  local url="$1" pid="$2" name="$3" log="$4" i=0
  while [ "$i" -lt 90 ]; do
    if curl -fs -o /dev/null --max-time 2 "$url"; then return 0; fi
    if ! kill -0 "$pid" 2>/dev/null; then
      tail -n 25 "$log" >&2
      die "$name exited during start-up (log above)"
    fi
    sleep 1
    i=$((i + 1))
  done
  tail -n 25 "$log" >&2
  die "$name did not answer $url within 90s"
}

# ---- tools ----
if [ -z "${PGBIN:-}" ]; then
  for d in /opt/homebrew/opt/postgresql@16/bin /usr/local/opt/postgresql@16/bin /usr/lib/postgresql/16/bin; do
    if [ -x "$d/initdb" ]; then PGBIN="$d"; break; fi
  done
fi
if [ -z "${PGBIN:-}" ] && command -v initdb >/dev/null; then PGBIN="$(dirname "$(command -v initdb)")"; fi
PGBIN="${PGBIN:-}"
[ -x "$PGBIN/initdb" ] || die "PostgreSQL 16 binaries not found: brew install postgresql@16 or set PGBIN"
CADDY_BIN="${CADDY_BIN:-$(command -v caddy || true)}"
[ -x "$CADDY_BIN" ] || die "caddy not found: brew install caddy or set CADDY_BIN"
REDIS_BIN="${REDIS_BIN:-$(command -v redis-server || true)}"
[ -x "$REDIS_BIN" ] || die "redis-server not found: brew install redis or set REDIS_BIN"
command -v node >/dev/null || die "node not found (Node 22 recommended)"
command -v curl >/dev/null || die "curl not found"

if [ ! -f "$SERVER_ENTRY" ]; then
  echo "dev-cluster: $SERVER_ENTRY is missing, running npm run build"
  (cd "$ROOT" && npm run build)
  [ -f "$SERVER_ENTRY" ] || die "npm run build did not produce $SERVER_ENTRY"
fi

for p in "$PROXY_PORT" "$APP_A_PORT" "$APP_B_PORT" "$PG_PORT" "$REDIS_PORT"; do
  if port_busy "$p"; then die "port $p is already in use (override PROXY_PORT, APP_A_PORT, APP_B_PORT, PG_PORT or REDIS_PORT)"; fi
done

[ -d "$TMP_BASE" ] || TMP_BASE=/tmp
RUN_DIR="$TMP_BASE/kb-cluster-$$"
mkdir "$RUN_DIR" "$RUN_DIR/pgsock"

# ---- PostgreSQL (throwaway, trust auth, no fsync) ----
"$PGBIN/initdb" -D "$RUN_DIR/pg" -A trust -U krikbuzz -E UTF8 --no-locale >"$RUN_DIR/initdb.log" 2>&1 \
  || { tail -n 20 "$RUN_DIR/initdb.log" >&2; die "initdb failed"; }
PG_STARTED=1
"$PGBIN/pg_ctl" -D "$RUN_DIR/pg" -l "$RUN_DIR/postgres.log" -w \
  -o "-p $PG_PORT -k $RUN_DIR/pgsock -c listen_addresses=127.0.0.1 -c fsync=off -c synchronous_commit=off -c full_page_writes=off" \
  start >/dev/null || { tail -n 20 "$RUN_DIR/postgres.log" >&2; die "postgres failed to start"; }
"$PGBIN/createdb" -h 127.0.0.1 -p "$PG_PORT" -U krikbuzz krikbuzz
DATABASE_URL="postgres://krikbuzz@127.0.0.1:$PG_PORT/krikbuzz?sslmode=disable"

# ---- Redis (no persistence) ----
REDIS_URL="redis://127.0.0.1:$REDIS_PORT"
"$REDIS_BIN" --port "$REDIS_PORT" --bind 127.0.0.1 --save "" --appendonly no --dir "$RUN_DIR" --logfile "$RUN_DIR/redis.log" >/dev/null 2>&1 &
REDIS_PID=$!
PIDS="$PIDS $REDIS_PID"
i=0
until redis_ready "$REDIS_PORT"; do
  kill -0 "$REDIS_PID" 2>/dev/null || { tail -n 20 "$RUN_DIR/redis.log" >&2; die "redis exited during start-up"; }
  i=$((i + 1))
  [ "$i" -lt 50 ] || die "redis did not answer PING"
  sleep 0.2
done

# ---- two server instances (started together, which also exercises the concurrent-start migration lock) ----
start_app() {
  local name="$1" port="$2"
  (
    cd "$ROOT"
    exec env NODE_ENV=production HOST=127.0.0.1 PORT="$port" INSTANCE_ID="$name" \
      DATABASE_URL="$DATABASE_URL" REDIS_URL="$REDIS_URL" TRUST_PROXY=true SIM_INTERVAL_MS="$SIM_INTERVAL_MS" \
      ADMIN_EMAIL="$ADMIN_EMAIL" ADMIN_PASSWORD="$ADMIN_PASSWORD" \
      node "$SERVER_ENTRY"
  ) >"$RUN_DIR/app-$name.log" 2>&1 &
  APP_PID=$!
  PIDS="$PIDS $APP_PID"
}
start_app a "$APP_A_PORT"
APP_A_PID=$APP_PID
start_app b "$APP_B_PORT"
APP_B_PID=$APP_PID
wait_for_http "http://127.0.0.1:$APP_A_PORT/api/health" "$APP_A_PID" "instance a" "$RUN_DIR/app-a.log"
wait_for_http "http://127.0.0.1:$APP_B_PORT/api/health" "$APP_B_PID" "instance b" "$RUN_DIR/app-b.log"

# ---- Caddy: round-robin proxy, WebSocket upgrades are proxied natively ----
cat >"$RUN_DIR/Caddyfile" <<EOF
{
	admin off
	auto_https off
}

http://:$PROXY_PORT {
	bind $PROXY_BIND
	@rest path /api/*
	encode @rest zstd gzip
	reverse_proxy 127.0.0.1:$APP_A_PORT 127.0.0.1:$APP_B_PORT {
		lb_policy round_robin
		lb_try_duration 5s
		lb_try_interval 250ms
		health_uri /api/health
		health_interval 3s
		health_timeout 2s
		health_status 200
		fail_duration 10s
		header_down X-Served-By {http.reverse_proxy.upstream.hostport}
		transport http {
			dial_timeout 3s
			response_header_timeout 60s
		}
	}
}
EOF
# Caddy's data and config directories stay inside the temp dir.
XDG_DATA_HOME="$RUN_DIR/caddy-data" XDG_CONFIG_HOME="$RUN_DIR/caddy-config" \
  "$CADDY_BIN" run --config "$RUN_DIR/Caddyfile" --adapter caddyfile >"$RUN_DIR/caddy.log" 2>&1 &
CADDY_PID=$!
PIDS="$PIDS $CADDY_PID"
wait_for_http "http://127.0.0.1:$PROXY_PORT/api/health" "$CADDY_PID" "caddy" "$RUN_DIR/caddy.log"

cat <<EOF

Krikbuzz cluster is up. Press Ctrl-C to stop it and delete $RUN_DIR

  app via proxy (round robin)  http://localhost:$PROXY_PORT
  instance a                   http://127.0.0.1:$APP_A_PORT
  instance b                   http://127.0.0.1:$APP_B_PORT
  postgres                     $DATABASE_URL
  redis                        $REDIS_URL
  admin login                  $ADMIN_EMAIL (password from ADMIN_PASSWORD, demo default admin12345)
  logs                         $RUN_DIR/*.log

Verify fan-out: \`curl -s localhost:$PROXY_PORT/api/ready\` alternates instance a/b; with Node 22+ watch both instances directly,
the same ball seq must arrive on both:
  node -e 'new WebSocket(process.argv[1]).onmessage=e=>{const m=JSON.parse(e.data);if(m.type==="ball")console.log(process.argv[1],"seq",m.seq)}' 'ws://127.0.0.1:$APP_A_PORT/ws?matchId=demo'
EOF

while :; do
  for pid in $PIDS; do
    if ! kill -0 "$pid" 2>/dev/null; then
      echo "dev-cluster: process $pid exited unexpectedly, last log lines:" >&2
      tail -n 15 "$RUN_DIR"/*.log >&2 || true
      exit 1
    fi
  done
  sleep 1
done
