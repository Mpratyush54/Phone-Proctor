#!/usr/bin/env bash
# Rehearse a deployment of a locally built control-plane image on this machine (CI runner):
# a throwaway PostgreSQL 16, the real docker-compose.prod.yml and remote-deploy.sh, NODE_ENV=production
# with generated secrets. Checks, in order:
#   1. deploy <version>          -> migrations applied, /health/ready 200, console served, version matches
#   2. deploy <version>-rehearsal-b (same code, new label)  -> previous version recorded
#   3. rollback                  -> <version> runs again
#   4. deploy <version>-rehearsal-broken (exits at start)   -> deploy fails, <version> restored and ready
#
#   deploy/scripts/rehearse-deploy.sh <local image> <version>
# Needs docker with the compose plugin, curl, and free ports 18080/18081/55432. Cleans up after itself.
set -Eeuo pipefail

IMAGE="${1:?usage: rehearse-deploy.sh <local image> <version>}"
VERSION="${2:?usage: rehearse-deploy.sh <local image> <version>}"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
REPO="local/phone-proctor-control-plane"
WORK="$(mktemp -d)"
PG="pp-rehearsal-pg-$$"
PG_PORT=55432
export PP_IMAGE_REPO="$REPO" PP_SKIP_PULL=1 PP_API_PORT=18080 PP_GATEWAY_PORT=18081 PP_HEALTH_TIMEOUT=150

step() { printf '\n=== %s\n' "$*"; }
fail() { printf '\nREHEARSAL FAILED: %s\n' "$*" >&2; exit 1; }
cleanup() {
  (cd "$WORK" && docker compose -f docker-compose.prod.yml down -v --remove-orphans >/dev/null 2>&1) || true
  docker rm -f "$PG" >/dev/null 2>&1 || true
  docker image rm -f "$REPO:$VERSION" "$REPO:$VERSION-rehearsal-b" "$REPO:$VERSION-rehearsal-broken" >/dev/null 2>&1 || true
  rm -rf "$WORK"
}
trap cleanup EXIT
rand() { head -c 48 /dev/urandom | base64 | tr -dc 'A-Za-z0-9' | head -c "${1:-48}"; }
ready_code() { curl -s -o /dev/null -m 5 -w '%{http_code}' "http://127.0.0.1:${PP_API_PORT}/health/ready" || true; }
current() { cat "$WORK/state/current"; }
running_version() { (cd "$WORK" && docker compose -f docker-compose.prod.yml exec -T control-plane printenv PHONE_PROCTOR_VERSION | tr -d '\r'); }

derive() {  # derive <tag> <version label> [CMD json]: same code, new version label (and optionally a broken start)
  local tag="$1" label="$2" cmd="${3:-}"
  { printf 'FROM %s\n' "$REPO:$VERSION"
    printf 'LABEL org.opencontainers.image.version="%s"\n' "$label"
    printf 'ENV PHONE_PROCTOR_VERSION="%s"\n' "$label"
    if [[ -n "$cmd" ]]; then printf 'CMD %s\n' "$cmd"; fi; } | docker build -q -t "$REPO:$tag" - >/dev/null
}

step "start PostgreSQL 16"
docker run -d --name "$PG" -p "${PG_PORT}:5432" -e POSTGRES_USER=proctor -e POSTGRES_PASSWORD=rehearsal \
  -e POSTGRES_DB=proctor postgres:16 >/dev/null
for _ in $(seq 1 60); do docker exec "$PG" pg_isready -U proctor -d proctor >/dev/null 2>&1 && break; sleep 1; done
docker exec "$PG" pg_isready -U proctor -d proctor >/dev/null || fail "PostgreSQL did not start"
# The control-plane container reaches the host's published port through the docker bridge gateway.
HOST_IP="$(docker network inspect bridge --format '{{ (index .IPAM.Config 0).Gateway }}')"
DB_URL="postgres://proctor:rehearsal@${HOST_IP}:${PG_PORT}/proctor"
# Ready only when PostgreSQL also accepts connections through the published port (pg_dump uses it).
for _ in $(seq 1 30); do docker run --rm --network host postgres:16 pg_isready -d "$DB_URL" >/dev/null 2>&1 && break; sleep 1; done

step "prepare $WORK"
cp "$ROOT/deploy/compose/docker-compose.prod.yml" "$ROOT/deploy/scripts/remote-deploy.sh" "$WORK/"
umask 077
cat > "$WORK/control-plane.env" <<EOF
NODE_ENV=production
DATABASE_URL=${DB_URL}
SESSION_SECRET=$(rand)
TOKEN_PEPPER=$(rand)
DESKTOP_GATEWAY_KEY=$(rand)
METRICS_TOKEN=$(rand)
WORKER_SERVICE_TOKEN=$(rand)
OIDC_ISSUER=https://idp.rehearsal.invalid
OIDC_CLIENT_ID=phone-proctor
OIDC_CLIENT_SECRET=$(rand 24)
OIDC_REDIRECT_URL=https://exam.rehearsal.invalid/api/v1/auth/callback
OIDC_STEP_UP_ACR=urn:rehearsal:mfa
ORIGIN_ALLOWLIST=https://exam.rehearsal.invalid
TRUST_PROXY=loopback
EOF
umask 022
docker tag "$IMAGE" "$REPO:$VERSION"
derive "$VERSION-rehearsal-b" "$VERSION-rehearsal-b"
derive "$VERSION-rehearsal-broken" "$VERSION-rehearsal-broken" '["node","-e","console.error(\"rehearsal: broken release\");process.exit(1)"]'

step "1. deploy $VERSION"
bash "$WORK/remote-deploy.sh" deploy "$VERSION" || fail "deploy of $VERSION failed"
[[ "$(ready_code)" == 200 ]] || fail "/health/ready is not 200 after deploy"
[[ "$(running_version)" == "$VERSION" ]] || fail "running version is not $VERSION"
migrations="$(ls "$ROOT"/server/migrations/*.sql | wc -l)"
applied="$(docker exec "$PG" psql -U proctor -d proctor -Atc 'SELECT count(*) FROM schema_migration')"
[[ "$applied" == "$migrations" ]] || fail "schema_migration has $applied rows, expected $migrations"
ls "$WORK"/backups/pre-"$VERSION"-*.dump >/dev/null || fail "no pre-migration backup was written"
curl -fsS -m 5 -H 'Accept: text/html' "http://127.0.0.1:${PP_API_PORT}/" | grep -qi '<div id="root"' || fail "admin console index.html is not served"
curl -fsS -m 5 "http://127.0.0.1:${PP_API_PORT}/health/live" | grep -q '"live"' || fail "/health/live is not live"
code="$(curl -s -o /dev/null -m 5 -w '%{http_code}' "http://127.0.0.1:${PP_GATEWAY_PORT}/health/ready")"
[[ "$code" == 200 ]] || fail "gateway /health/ready is $code"
uid="$(cd "$WORK" && docker compose -f docker-compose.prod.yml exec -T control-plane id -u | tr -d '\r')"
[[ "$uid" != 0 ]] || fail "the control plane runs as root"
echo "ok: $VERSION ready, $applied migrations, console served, gateway ready, uid $uid"

step "2. deploy $VERSION-rehearsal-b"
bash "$WORK/remote-deploy.sh" deploy "$VERSION-rehearsal-b" || fail "deploy of $VERSION-rehearsal-b failed"
[[ "$(cat "$WORK/state/previous")" == "$REPO:$VERSION" ]] || fail "previous version not recorded"
[[ "$(running_version)" == "$VERSION-rehearsal-b" ]] || fail "running version is not $VERSION-rehearsal-b"

step "3. rollback"
bash "$WORK/remote-deploy.sh" rollback || fail "rollback failed"
[[ "$(current)" == "$REPO:$VERSION" && "$(running_version)" == "$VERSION" ]] || fail "rollback did not restore $VERSION"
[[ "$(ready_code)" == 200 ]] || fail "/health/ready is not 200 after rollback"

step "4. deploy a broken release: must fail and restore $VERSION"
if PP_HEALTH_TIMEOUT=45 bash "$WORK/remote-deploy.sh" deploy "$VERSION-rehearsal-broken"; then
  fail "the broken release was reported as deployed"
fi
[[ "$(current)" == "$REPO:$VERSION" ]] || fail "state/current changed after a failed deploy"
[[ "$(running_version)" == "$VERSION" ]] || fail "$VERSION is not running after the automatic rollback"
[[ "$(ready_code)" == 200 ]] || fail "/health/ready is not 200 after the automatic rollback"
bash "$WORK/remote-deploy.sh" status

step "rehearsal passed"
