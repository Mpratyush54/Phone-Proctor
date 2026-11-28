#!/usr/bin/env bash
# The rest of the AWS campaign, unattended: each step waits for the previous run's generators to
# finish (or a deadline), collects it, resets the database and starts the next.
#   loadtest/aws/campaign.sh PREVIOUS_LABEL
set -u
HERE=$(cd "$(dirname "$0")" && pwd)
PP="bash $HERE/pp.sh"
S=(ssh -i "$HERE/state/key.pem" -o UserKnownHostsFile="$HERE/state/known_hosts" -o ConnectTimeout=10)
gen1() { awk '$1=="gen1"{print $2}' "$HERE/state/hosts"; }
finish() { # label max_seconds_from_now
  local deadline=$(( $(date +%s) + $2 ))
  until "${S[@]}" "ubuntu@$(gen1)" "test -f /opt/pp/out/$1/agents-gen1.summary.json" 2>/dev/null || [ "$(date +%s)" -gt "$deadline" ]; do sleep 15; done
  $PP stopgen >/dev/null 2>&1
  # After-the-fact loss check of written answers while the database still holds this exam.
  "${S[@]}" "ubuntu@$(gen1)" "cd /opt/pp/loadtest && timeout 600 node --import tsx verify.ts --fixture ../out/$1/fixture.json --ledger ../out/$1/agents-gen1.ledger.jsonl > ../out/$1/verify.json 2>&1"
  $PP collect "$1"
  cp "$HERE/state/faults.jsonl" "$HERE/../out/aws-$1/faults.jsonl" 2>/dev/null
  echo "$(date -u +%T) finished $1"
}
start() { # label n duration impaired media_n
  $PP services "$1" 2>&1 | grep -E "runtime-up|pg-tuned"
  MEDIA_N=$5 LIVE_PHONE=4 $PP run "$1" "$2" "$3" "$4" 2>&1 | tail -1
  echo "$(date -u +%T) started $1"
}
finish "$1" 1500
start c250 250 600 0 100;  $PP bulk c250 200 560 medium
finish c250 1200
start c500 500 600 0 100;  $PP bulk c500 600 560 medium
finish c500 1200
start cf60 60 960 10 50;   bash "$HERE/faults.sh" cf60 "$(date +%s)" > "$HERE/state/faults-cf60.log" 2>&1
finish cf60 900
start cs50 50 3600 0 50
finish cs50 4500
echo "$(date -u +%T) campaign done"
