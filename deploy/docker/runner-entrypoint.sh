#!/bin/sh
# cgroup v2 delegation for nsjail: processes cannot live in a cgroup whose controllers are delegated
# to children, so move everything into a leaf ("init"), then enable memory, pids and cpu for the
# per-run cgroups nsjail creates. Fails closed: without the limits the runner does not start.
set -eu
CG=/sys/fs/cgroup
if [ ! -f "$CG/cgroup.controllers" ]; then echo "runner: cgroup v2 is required" >&2; exit 1; fi
mkdir -p "$CG/init"
for pid in $(cat "$CG/cgroup.procs"); do echo "$pid" > "$CG/init/cgroup.procs" 2>/dev/null || true; done
for c in memory pids cpu; do
  grep -qw "$c" "$CG/cgroup.controllers" || { echo "runner: cgroup controller $c is not available" >&2; exit 1; }
done
echo "+memory +pids +cpu" > "$CG/cgroup.subtree_control"
mkdir -p "${RUNNER_WORK:-/run/runner}"
chmod 0711 "${RUNNER_WORK:-/run/runner}"
exec "$@"
