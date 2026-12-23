#!/usr/bin/env bash
# Runs the desktop e2e on a Linux X11 test machine (DISPLAY must be a running X11 desktop).
# Expects under $ROOT: node-v22*-linux-x64/, bundle/server, bundle/contracts, app/phone-proctor-exam
# (the `e2e` feature build), tools/tauri-driver, and this repo's desktop/e2e. PostgreSQL binaries
# from the distribution (/usr/lib/postgresql/*/bin). WebKitWebDriver is the native driver.
#   linux-run.sh [--lockdown]
set -u
ROOT=${ROOT:-/opt/e2e}; API_PORT=18180; GATEWAY_PORT=18181; WORKER_PORT=18182; PG_PORT=55494; DB=pp_tauri_a
lockdown=""; [ "${1:-}" = "--lockdown" ] && lockdown="--lockdown-attack $ROOT/desktop/e2e/lockdown/attack-linux.sh"
log() { echo "$(date -Is) $*" | tee -a "$ROOT/e2e.log"; }
node_dir=$(ls -d "$ROOT"/node-v22*-linux-x64 | head -1)
pg_bin=$(ls -d /usr/lib/postgresql/*/bin | sort -V | tail -1)
export PATH="$node_dir/bin:$pg_bin:$PATH"

data="$ROOT/pgdata"
[ -d "$data" ] || { log initdb; initdb -D "$data" -U postgres -A trust -E UTF8 > /dev/null; }
log "starting postgres on $PG_PORT"
pg_ctl -D "$data" -o "-p $PG_PORT -c listen_addresses=127.0.0.1 -k /tmp" -l "$ROOT/pg.log" -w start > /dev/null
psql -h 127.0.0.1 -p $PG_PORT -U postgres -c "DROP DATABASE IF EXISTS $DB" > /dev/null
psql -h 127.0.0.1 -p $PG_PORT -U postgres -c "CREATE DATABASE $DB" > /dev/null

server="$ROOT/bundle/server"
[ -d "$server/node_modules" ] || { log "npm ci (server)"; (cd "$server" && npm ci --no-audit --no-fund > "$ROOT/npm.log" 2>&1); }
secret="e2e-dev-login-secret-$(cat /proc/sys/kernel/random/uuid | tr -d -)"
export DATABASE_URL="postgres://postgres@127.0.0.1:$PG_PORT/$DB" API_PORT GATEWAY_PORT WORKER_PORT NODE_ENV=development DEV_LOGIN_ENABLED=true DEV_LOGIN_SECRET="$secret"
export ORIGIN_ALLOWLIST="http://127.0.0.1:$API_PORT" TOKEN_PEPPER="e2e-pepper-$RANDOM$RANDOM" SESSION_SECRET="e2e-session-$RANDOM$RANDOM"
log "starting server"
(cd "$server" && node --import tsx src/runtime.ts > "$ROOT/server.out.log" 2> "$ROOT/server.err.log") &
server_pid=$!
ready=false
for _ in $(seq 1 90); do sleep 2; curl -sf "http://127.0.0.1:$API_PORT/health/ready" > /dev/null && { ready=true; break; }; done
log "server ready: $ready"

log "running e2e"
# No Secret Service daemon on a bare test desktop: the development deployment's memory keystore.
export PHONE_PROCTOR_MEMORY_KEYSTORE=1
# shellcheck disable=SC2086
node "$ROOT/desktop/e2e/run-e2e.mjs" --app "$ROOT/app/phone-proctor-exam" --driver "$ROOT/tools/tauri-driver" --native-driver "$(command -v WebKitWebDriver)" \
  --api "http://127.0.0.1:$API_PORT" --gateway "ws://127.0.0.1:$GATEWAY_PORT/agent" --dev-secret "$secret" --shots "$ROOT/shots" $lockdown 2>&1 | tee "$ROOT/e2e-run.log"
code=${PIPESTATUS[0]}
log "e2e exit $code"
kill $server_pid 2>/dev/null; pkill -f "src/runtime.ts" 2>/dev/null
pg_ctl -D "$data" -m fast stop > /dev/null
echo $code > "$ROOT/e2e-exit.txt"
exit $code
