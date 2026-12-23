#!/usr/bin/env bash
# Deploy, roll back or inspect the Phone-Proctor control plane on one Docker host.
# Run on the host, in the directory that holds docker-compose.prod.yml and control-plane.env
# (DEPLOY_PATH, default /opt/phone-proctor). .github/workflows/deploy.yml runs it over SSH;
# operators can run it by hand too. See docs/releasing.md.
#
#   remote-deploy.sh deploy <version>   pull, back up the database, stop, migrate, start, health-check;
#                                       on any failure after the stop, start the previous version again
#   remote-deploy.sh rollback           start the previous version again (no migration is undone)
#   remote-deploy.sh status             current / previous version and readiness
#
# Environment:
#   PP_IMAGE_REPO      image repository, e.g. ghcr.io/mpratyush54/phone-proctor-control-plane (deploy)
#   PP_HEALTH_TIMEOUT  seconds to wait for /health/ready after a start (default 180)
#   PP_API_PORT        loopback API port published by the compose file (default 8080)
#   PP_BACKUP          1 (default): pg_dump before migrating; a failed backup stops the deploy. 0: skip
#   PP_PG_DUMP_IMAGE   image providing pg_dump, at least the server's major version (default postgres:16)
#   PP_BACKUP_KEEP     backups kept in backups/ (default 10)
#   PP_SKIP_PULL       1: use an image already present locally (CI rehearsal)
set -Eeuo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$DIR"
COMPOSE_FILE_NAME="docker-compose.prod.yml"
ENV_FILE="control-plane.env"
STATE_DIR="$DIR/state"
HEALTH_TIMEOUT="${PP_HEALTH_TIMEOUT:-180}"
API_PORT="${PP_API_PORT:-8080}"
SERVICE="control-plane"

log() { printf '%s [deploy] %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*"; }
die() { printf '%s [deploy] ERROR: %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*" >&2; exit 1; }
compose() { docker compose -f "$COMPOSE_FILE_NAME" "$@"; }

preflight() {
  command -v docker >/dev/null || die "docker is not installed on this host"
  docker compose version >/dev/null 2>&1 || die "the docker compose v2 plugin is not installed on this host"
  command -v curl >/dev/null || die "curl is not installed on this host"
  [[ -f "$COMPOSE_FILE_NAME" ]] || die "$DIR/$COMPOSE_FILE_NAME is missing"
  [[ -s "$ENV_FILE" ]] || die "$DIR/$ENV_FILE is missing or empty (the CONTROL_PLANE_ENV secret)"
  grep -qE '^[[:space:]]*DATABASE_URL=.+' "$ENV_FILE" || die "$ENV_FILE has no DATABASE_URL"
  mkdir -p "$STATE_DIR" "$DIR/backups"
}

state_get() { [[ -f "$STATE_DIR/$1" ]] && cat "$STATE_DIR/$1" || true; }
state_set() { printf '%s\n' "$2" > "$STATE_DIR/$1.tmp" && mv "$STATE_DIR/$1.tmp" "$STATE_DIR/$1"; }

use_image() {
  # .env is read by docker compose for ${PP_CONTROL_PLANE_IMAGE} and the published ports.
  { printf 'PP_CONTROL_PLANE_IMAGE=%s\n' "$1"; printf 'PP_API_PORT=%s\n' "$API_PORT"
    if [[ -n "${PP_GATEWAY_PORT:-}" ]]; then printf 'PP_GATEWAY_PORT=%s\n' "$PP_GATEWAY_PORT"; fi; } > .env.tmp
  mv .env.tmp .env
}

image_version() { docker image inspect --format '{{ index .Config.Labels "org.opencontainers.image.version" }}' "$1" 2>/dev/null || true; }

wait_ready() {
  local deadline=$(( SECONDS + HEALTH_TIMEOUT )) code
  log "waiting up to ${HEALTH_TIMEOUT}s for http://127.0.0.1:${API_PORT}/health/ready"
  while (( SECONDS < deadline )); do
    code="$(curl -s -o /dev/null -m 5 -w '%{http_code}' "http://127.0.0.1:${API_PORT}/health/ready" || true)"
    if [[ "$code" == "200" ]]; then log "ready (HTTP 200)"; return 0; fi
    sleep 3
  done
  log "not ready after ${HEALTH_TIMEOUT}s (last HTTP status: ${code:-none}); last log lines:"
  compose logs --no-color --tail 80 "$SERVICE" >&2 || true
  return 1
}

start_image() {
  use_image "$1"
  compose up -d --no-build --remove-orphans "$SERVICE"
}

restore_previous() {
  local previous="$1" reason="$2"
  if [[ -z "$previous" ]]; then
    compose stop "$SERVICE" >/dev/null 2>&1 || true
    die "$reason; there is no previous version to roll back to (first deploy). The control plane is stopped."
  fi
  log "$reason; rolling back to $previous"
  start_image "$previous"
  if wait_ready; then
    die "$reason. Rolled back: $previous is running and ready."
  fi
  die "$reason, and the rollback to $previous is not ready either. Investigate now (docs/releasing.md, 'Rollback')."
}

backup_database() {
  local version="$1" url file
  [[ "${PP_BACKUP:-1}" == "1" ]] || { log "PP_BACKUP=0: skipping the pre-migration backup"; return 0; }
  url="$(grep -E '^[[:space:]]*DATABASE_URL=' "$ENV_FILE" | tail -n1 | sed -E 's/^[[:space:]]*DATABASE_URL=//; s/^"(.*)"$/\1/; s/^'"'"'(.*)'"'"'$/\1/')"
  file="backups/pre-${version}-$(date -u +%Y%m%dT%H%M%SZ).dump"
  log "backing up the database to $DIR/$file (pg_dump, custom format)"
  umask 077
  if ! docker run --rm --network host -e PGCONNECT_TIMEOUT=10 "${PP_PG_DUMP_IMAGE:-postgres:16}" \
        pg_dump --format=custom --no-owner --no-privileges "$url" > "$file"; then
    rm -f "$file"
    die "the pre-migration backup failed, nothing was changed. Fix database access from this host, or set PP_BACKUP=0 to skip it."
  fi
  log "backup written ($(du -h "$file" | cut -f1))"
  # Keep the newest PP_BACKUP_KEEP backups.
  ls -1t backups/pre-*.dump 2>/dev/null | tail -n +"$(( ${PP_BACKUP_KEEP:-10} + 1 ))" | xargs -r rm -f
}

cmd_deploy() {
  local version="${1:-}" repo="${PP_IMAGE_REPO:-}" image previous label running
  [[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$ ]] || die "usage: remote-deploy.sh deploy <X.Y.Z[-pre]> (got '${version}')"
  [[ -n "$repo" ]] || die "PP_IMAGE_REPO is not set (e.g. ghcr.io/<owner>/phone-proctor-control-plane)"
  preflight
  image="${repo}:${version}"
  previous="$(state_get current)"
  log "deploying $image (current: ${previous:-none})"

  if [[ "${PP_SKIP_PULL:-0}" != "1" ]]; then
    docker pull --quiet "$image" >/dev/null || die "could not pull $image (does the release exist, and is the host logged in to the registry?)"
  fi
  docker image inspect "$image" >/dev/null 2>&1 || die "image $image is not available on this host"
  label="$(image_version "$image")"
  [[ "$label" == "$version" ]] || die "$image is labelled version '${label}', expected '${version}'"

  # Nothing has changed yet: a failed backup leaves the running version alone.
  backup_database "$version"

  # Migrations need the writer lock, so the running control plane stops first (agents keep
  # their events in their WAL and resend; deploy between exams, docs/releasing.md).
  log "stopping the running control plane"
  compose stop "$SERVICE" >/dev/null 2>&1 || true

  use_image "$image"
  log "applying database migrations with $image"
  if ! compose run --rm --no-deps -T "$SERVICE" node dist/db/migrate.js; then
    # Migrations run in one transaction: a failure leaves the schema as it was.
    restore_previous "$previous" "database migration failed (rolled back by PostgreSQL)"
  fi

  log "starting $image"
  if ! compose up -d --no-build --remove-orphans "$SERVICE"; then
    restore_previous "$previous" "the new version did not start"
  fi
  if ! wait_ready; then
    restore_previous "$previous" "the new version did not become ready"
  fi
  running="$(compose exec -T "$SERVICE" printenv PHONE_PROCTOR_VERSION 2>/dev/null | tr -d '\r' || true)"
  [[ "$running" == "$version" ]] || restore_previous "$previous" "the running container reports version '${running}', expected '${version}'"

  if [[ -n "$previous" && "$previous" != "$image" ]]; then state_set previous "$previous"; fi
  state_set current "$image"
  docker image prune -f >/dev/null 2>&1 || true
  log "deployed $image (previous: ${previous:-none})"
}

cmd_rollback() {
  local current previous
  preflight
  current="$(state_get current)"
  previous="$(state_get previous)"
  [[ -n "$previous" ]] || die "no previous version recorded in $STATE_DIR/previous"
  log "rolling back from ${current:-none} to $previous (migrations are not undone; docs/releasing.md)"
  if [[ "${PP_SKIP_PULL:-0}" != "1" ]]; then docker pull --quiet "$previous" >/dev/null || true; fi
  start_image "$previous"
  wait_ready || die "$previous did not become ready after the rollback"
  state_set current "$previous"
  if [[ -n "$current" ]]; then state_set previous "$current"; fi
  log "rolled back: $previous is running"
}

cmd_status() {
  local code
  code="$(curl -s -o /dev/null -m 5 -w '%{http_code}' "http://127.0.0.1:${API_PORT}/health/ready" || true)"
  printf 'current:  %s\nprevious: %s\nready:    HTTP %s\n' "$(state_get current)" "$(state_get previous)" "${code:-none}"
}

main() {
  local command="${1:-}"
  shift || true
  # One deploy at a time on this host.
  exec 9>"$DIR/.deploy.lock"
  if command -v flock >/dev/null; then flock -n 9 || die "another deploy is running on this host"; fi
  case "$command" in
    deploy) cmd_deploy "$@" ;;
    rollback) cmd_rollback ;;
    status) cmd_status ;;
    *) die "usage: remote-deploy.sh deploy <version> | rollback | status" ;;
  esac
}

main "$@"
