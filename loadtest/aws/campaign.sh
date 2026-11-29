#!/usr/bin/env bash
# The AWS campaign, unattended, after `pp.sh up` and `pp.sh deploy`: each step starts a run on a
# fresh database, waits for its generators to finish (or a deadline), checks the written answers
# (verify.ts) and reads the exam's own record (outcomes.ts: clock credits, alarms, findings) while
# the database still holds it, collects, and starts the next.
#   loadtest/aws/campaign.sh [STEP ...]      (default: c250 c500 c1000 cf60 cs50)
# Worker shards per step: WK_SHARDS_RUN of WK_SHARDS_TOTAL processes run on the 4-vCPU worker host,
# so the worker watches about MEDIA_N * RUN / TOTAL candidates (one process per core).
set -u
HERE=$(cd "$(dirname "$0")" && pwd)
PP="bash $HERE/pp.sh"
# One campaign at a time: two would reset each other's database and double the generators.
mkdir "$HERE/state/campaign.lock" 2>/dev/null || { echo "another campaign is running (remove $HERE/state/campaign.lock if not)"; exit 1; }
trap 'rmdir "$HERE/state/campaign.lock"' EXIT
S=(ssh -i "$HERE/state/key.pem" -o UserKnownHostsFile="$HERE/state/known_hosts" -o ConnectTimeout=10)
hostof() { awk -v r="$1" '$1==r{print $2}' "$HERE/state/hosts"; }
finish() { # label max_seconds_from_now
  local deadline=$(( $(date +%s) + $2 ))
  until "${S[@]}" "ubuntu@$(hostof gen1)" "test -f /opt/pp/out/$1/agents-gen1.summary.json" 2>/dev/null || [ "$(date +%s)" -gt "$deadline" ]; do sleep 15; done
  # gen2's impaired agents (if any) finish at the same time; give them a moment.
  sleep 30
  $PP stopgen >/dev/null 2>&1
  # After-the-fact loss check of written answers while the database still holds this exam.
  local ledgers="--ledger ../out/$1/agents-gen1.ledger.jsonl"
  if "${S[@]}" "ubuntu@$(hostof gen2)" "test -f /opt/pp/out/$1/agents-gen2.ledger.jsonl" 2>/dev/null; then
    scp -i "$HERE/state/key.pem" -o UserKnownHostsFile="$HERE/state/known_hosts" -q "ubuntu@$(hostof gen2):/opt/pp/out/$1/agents-gen2.ledger.jsonl" "$HERE/state/ledger-gen2-$1.jsonl" &&
      scp -i "$HERE/state/key.pem" -o UserKnownHostsFile="$HERE/state/known_hosts" -q "$HERE/state/ledger-gen2-$1.jsonl" "ubuntu@$(hostof gen1):/opt/pp/out/$1/agents-gen2.ledger.jsonl" &&
      ledgers="$ledgers --ledger ../out/$1/agents-gen2.ledger.jsonl"
  fi
  "${S[@]}" "ubuntu@$(hostof gen1)" "cd /opt/pp/loadtest && timeout 900 node --import tsx verify.ts --fixture ../out/$1/fixture.json $ledgers > ../out/$1/verify.json 2>&1"
  local exam
  exam=$(node -e "console.log(JSON.parse(require('fs').readFileSync(process.argv[1],'utf8')).exam_id)" "$(cygpath -m "$HERE/state/fixture-$1.json" 2>/dev/null || echo "$HERE/state/fixture-$1.json")")
  "${S[@]}" "ubuntu@$(hostof cp)" "cd /opt/pp/loadtest && DATABASE_URL=postgres://postgres:pp@127.0.0.1:5432/proctor timeout 300 node --import tsx outcomes.ts --exam $exam --out ../out/$1/outcomes.json > ../out/$1/outcomes.txt 2>&1;
    cd /opt/pp/server && DATABASE_URL=postgres://postgres:pp@127.0.0.1:5432/proctor timeout 120 node --import tsx ../loadtest/checkpoint_breakdown.ts > ../out/$1/state_breakdown.json 2>&1"
  $PP collect "$1"
  cp "$HERE/state/faults.jsonl" "$HERE/../out/aws-$1/faults.jsonl" 2>/dev/null
  echo "$(date -u +%T) finished $1"
}
start() { # label n duration impaired media_n shards_total shards_run
  # A rerun of a label must not find the previous run's files (finish() waits for the summary file).
  for r in $(awk '{print $1}' "$HERE/state/hosts"); do "${S[@]}" "ubuntu@$(hostof "$r")" "rm -rf /opt/pp/out/$1"; done
  $PP services "$1" 2>&1 | grep -E "runtime-up|pg-tuned"
  MEDIA_N=$5 LIVE_PHONE=4 WK_SHARDS_TOTAL=$6 WK_SHARDS_RUN=$7 $PP run "$1" "$2" "$3" "$4" 2>&1 | tail -1
  echo "$(date -u +%T) started $1"
}
step() {
  : > "$HERE/state/faults.jsonl"
  case $1 in
    fin:*) finish "${1#fin:}" 1500;;   # only collect a run already going (after an interrupted campaign)
    c250) start c250 250 600 0 100 10 4; $PP bulk c250 200 560 medium; finish c250 1500;;
    c500) start c500 500 600 0 100 20 4; $PP bulk c500 600 560 medium; finish c500 1500;;
    c1000) start c1000 1000 720 0 100 20 4; finish c1000 1800;;
    cf60) start cf60 60 960 10 50 4 4; bash "$HERE/faults.sh" cf60 "$(date +%s)" > "$HERE/state/faults-cf60.log" 2>&1; finish cf60 900;;
    cs50) start cs50 50 "${SOAK_S:-2700}" 0 50 8 4; finish cs50 $(( ${SOAK_S:-2700} + 900 ));;
  esac
}
steps=("$@"); [ ${#steps[@]} -gt 0 ] || steps=(c250 c500 c1000 cf60 cs50)
for s in "${steps[@]}"; do step "$s"; done
echo "$(date -u +%T) campaign done"
