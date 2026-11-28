#!/usr/bin/env bash
# Fault schedule during a running AWS load test (times in seconds after the generators start).
#   loadtest/aws/faults.sh LABEL START_EPOCH_S
# netem on the impaired host from the start; control plane SIGKILL at +240 (systemd restarts it);
# LiveKit restart at +420; AI worker shard SIGKILL at +540; PostgreSQL restart at +660; if the
# control plane has not recovered 90 s later, an operator restart of the control plane.
set -u
HERE=$(cd "$(dirname "$0")" && pwd)
LBL=$1 T0=$2
at() { local wait=$(( T0 + $1 - $(date +%s) )); [ "$wait" -gt 0 ] && sleep "$wait"; }
probe() {
  ssh -i "$HERE/state/key.pem" -o UserKnownHostsFile="$HERE/state/known_hosts" -o ConnectTimeout=10 \
    "ubuntu@$(awk '$1=="cp"{print $2}' "$HERE/state/hosts")" "curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:8080/health/ready"
}
bash "$HERE/pp.sh" netem on
at 240; bash "$HERE/pp.sh" fault runtime
for i in $(seq 1 60); do c=$(probe); echo "{\"probe\":\"after_runtime_kill\",\"i\":$i,\"code\":\"$c\",\"t\":$(date +%s%3N)}" >> "$HERE/state/faults.jsonl"; [ "$c" = 200 ] && break; sleep 2; done
at 420; bash "$HERE/pp.sh" fault livekit
at 540; bash "$HERE/pp.sh" fault worker
at 660; bash "$HERE/pp.sh" fault postgres
for i in $(seq 1 45); do c=$(probe); echo "{\"probe\":\"after_postgres_restart\",\"i\":$i,\"code\":\"$c\",\"t\":$(date +%s%3N)}" >> "$HERE/state/faults.jsonl"; [ "$c" = 200 ] && break; sleep 2; done
if [ "$(probe)" != 200 ]; then
  bash "$HERE/pp.sh" fault runtime-restart
  for i in $(seq 1 60); do c=$(probe); echo "{\"probe\":\"after_operator_restart\",\"i\":$i,\"code\":\"$c\",\"t\":$(date +%s%3N)}" >> "$HERE/state/faults.jsonl"; [ "$c" = 200 ] && break; sleep 2; done
fi
at 840; bash "$HERE/pp.sh" netem off
echo faults-done
