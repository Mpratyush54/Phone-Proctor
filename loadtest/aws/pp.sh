#!/usr/bin/env bash
# AWS load-test runner (ap-south-1). Every resource is tagged Project=phone-proctor-test, every
# instance stops itself after 3 hours (user data) and terminates on shutdown; the security group
# admits only this machine's public IP (and traffic between the test hosts). Synthetic data only.
#
#   loadtest/aws/pp.sh up            # security group, key pair, instances (ROLES below)
#   loadtest/aws/pp.sh deploy        # ship code, models and clips; npm ci
#   loadtest/aws/pp.sh services LBL  # fresh database; control plane, LiveKit, AI worker shards, monitors
#   loadtest/aws/pp.sh run LBL N DURATION [IMPAIRED]   # provision N candidates, run generators, collect
#   loadtest/aws/pp.sh fault KIND    # runtime | livekit | worker | postgres (during a run)
#   loadtest/aws/pp.sh netem on|off  # 3G-like uplink on gen2 (the impaired-candidate host)
#   loadtest/aws/pp.sh collect LBL   # copy results to loadtest/out/aws-LBL
#   loadtest/aws/pp.sh down          # terminate everything, delete SG and key, verify nothing is left
set -euo pipefail
export MSYS_NO_PATHCONV=1
HERE=$(cd "$(dirname "$0")" && pwd)
ROOT=$(cd "$HERE/../.." && pwd)
R=ap-south-1
PROJECT=phone-proctor-test
ST="$HERE/state"
mkdir -p "$ST"
AZ=${AZ:-ap-south-1b}
AMI=${AMI:-ami-032eca770b5d15e72}   # ubuntu-noble-24.04-amd64-server-20261120
# role:type:market  (default fits an 8 spot + 8 on-demand vCPU quota)
ROLES=${ROLES:-"cp:c7i.large:od lk:c7i.xlarge:spot wk:c7i.xlarge:od gen1:c7i.xlarge:spot gen2:c7i.large:od"}
MODELS=${MODELS:-/d/Phone-Proctor/.local/models}
WK_SHARDS_TOTAL=${WK_SHARDS_TOTAL:-8}
WK_SHARDS_RUN=${WK_SHARDS_RUN:-4}
SAMPLE_FPS=${SAMPLE_FPS:-1}
MIX=${MIX:-camera=1,screen=1,mic=0.2,phone=1}
LIVE_PHONE=${LIVE_PHONE:-4}
MEDIA_N=${MEDIA_N:-}
awsr() { aws --region "$R" "$@"; }
spec() { echo "ResourceType=$1,Tags=[{Key=Project,Value=$PROJECT},{Key=Name,Value=pptest-$2}]"; }
host() { awk -v r="$1" '$1==r{print $2}' "$ST/hosts"; }
priv() { awk -v r="$1" '$1==r{print $3}' "$ST/hosts"; }
SSHO=(-i "$ST/key.pem" -o StrictHostKeyChecking=no -o UserKnownHostsFile="$ST/known_hosts" -o ConnectTimeout=10 -o ServerAliveInterval=30)
on() { local r=$1; shift; ssh "${SSHO[@]}" "ubuntu@$(host "$r")" "$@"; }
roles() { awk '{print $1}' "$ST/hosts"; }

cmd_up() {
  local myip vpc sg
  myip=$(curl -s https://checkip.amazonaws.com)/32
  vpc=$(awsr ec2 describe-vpcs --filters Name=isDefault,Values=true --query 'Vpcs[0].VpcId' --output text)
  local subnet
  subnet=$(awsr ec2 describe-subnets --filters Name=default-for-az,Values=true Name=availability-zone,Values="$AZ" --query 'Subnets[0].SubnetId' --output text)
  if [ ! -s "$ST/sg" ]; then
    sg=$(awsr ec2 create-security-group --group-name pptest-sg --description "phone-proctor load test (temporary)" --vpc-id "$vpc" \
      --tag-specifications "$(spec security-group sg)" --query GroupId --output text)
    echo "$sg" > "$ST/sg"
    awsr ec2 authorize-security-group-ingress --group-id "$sg" --ip-permissions \
      "IpProtocol=-1,IpRanges=[{CidrIp=$myip,Description=operator}]" "IpProtocol=-1,UserIdGroupPairs=[{GroupId=$sg,Description=test-hosts}]" >/dev/null
  fi
  sg=$(cat "$ST/sg")
  if [ ! -s "$ST/key.pem" ]; then
    awsr ec2 create-key-pair --key-name pptest-key --key-type ed25519 --tag-specifications "$(spec key-pair key)" --query KeyMaterial --output text | tr -d '\r' > "$ST/key.pem"
    chmod 600 "$ST/key.pem"
  fi
  [ "${APPEND:-0}" = 1 ] || : > "$ST/instances"
  local new=()
  for item in $ROLES; do
    IFS=: read -r role type market <<<"$item"
    local extra=()
    [ "$market" = spot ] && extra=(--instance-market-options 'MarketType=spot,SpotOptions={SpotInstanceType=one-time,InstanceInterruptionBehavior=terminate}')
    id=$(awsr ec2 run-instances --image-id "$AMI" --instance-type "$type" --key-name pptest-key --security-group-ids "$sg" --subnet-id "$subnet" \
      --associate-public-ip-address --instance-initiated-shutdown-behavior terminate --user-data "file://$(cygpath -m "$HERE" 2>/dev/null || echo "$HERE")/bootstrap.sh" \
      --block-device-mappings 'DeviceName=/dev/sda1,Ebs={VolumeSize=16,VolumeType=gp3,DeleteOnTermination=true}' \
      --tag-specifications "$(spec instance "$role")" "$(spec volume "$role")" "$(spec network-interface "$role")" "${extra[@]}" \
      --query 'Instances[0].InstanceId' --output text)
    if [ "${APPEND:-0}" = 1 ]; then awk -v r="$role" '$1!=r' "$ST/instances" > "$ST/instances.tmp"; mv "$ST/instances.tmp" "$ST/instances"; fi
    echo "$role $id $type $market" | tee -a "$ST/instances"
    echo "$role $id $type $market" >> "$ST/all-instances"
    new+=("$id")
  done
  awsr ec2 wait instance-running --instance-ids "${new[@]}"
  : > "$ST/hosts"
  while read -r role id type market; do
    read -r pub prv < <(awsr ec2 describe-instances --instance-ids "$id" --query 'Reservations[0].Instances[0].[PublicIpAddress,PrivateIpAddress]' --output text)
    echo "$role $pub $prv $type $market $id" >> "$ST/hosts"
  done < "$ST/instances"
  cat "$ST/hosts"
  date +%s > "$ST/started_at"
}

cmd_deploy() {
  local tarball="$ST/pp.tgz"
  (cd "$ROOT" && tar --exclude=node_modules --exclude='loadtest/out' --exclude='loadtest/aws/state' --exclude='__pycache__' -czf "$tarball" \
    server/src server/migrations server/consent server/package.json server/package-lock.json server/tsconfig.json contracts ai_worker \
    tests/synthetic_face.py loadtest)
  mkdir -p "$ST/models"
  cp "$MODELS"/face_detection_yunet_2023mar.onnx "$MODELS"/face_recognition_sface_2021dec.onnx "$MODELS"/object_detection_nanodet_2022nov_int8.onnx "$ST/models/"
  for r in $(roles); do
    (
      until on "$r" test -f /var/tmp/bootstrap-done; do sleep 10; done
      scp "${SSHO[@]}" -q "$tarball" "ubuntu@$(host "$r"):/opt/pp/pp.tgz"
      on "$r" "mkdir -p /opt/pp/.local/models" && scp "${SSHO[@]}" -q "$ST"/models/*.onnx "ubuntu@$(host "$r"):/opt/pp/.local/models/"
      on "$r" "cd /opt/pp && tar -xzf pp.tgz && cd server && npm ci --no-audit --no-fund --loglevel=error >/dev/null && ln -sfn /opt/pp/server/node_modules /opt/pp/loadtest/node_modules && bash /opt/pp/loadtest/aws/hostsetup.sh && echo deployed-$r"
    ) &
  done
  wait
}

secrets() {
  [ -s "$ST/secrets" ] || { echo "WORKER_SERVICE_TOKEN=$(openssl rand -hex 24)"; echo "LK_SECRET=$(openssl rand -hex 24)"; } > "$ST/secrets"
  # shellcheck disable=SC1091
  . "$ST/secrets"
}

cmd_stopgen() {
  for r in gen1 gen2; do on "$r" "pkill -f '^node --import tsx (agents|latency)' ; pkill -f '[l]oadtest/media[.]py'; pkill -f '^lk load-test'; true"; done
  # media.py children run as "/opt/venv/bin/python /opt/pp/loadtest/media.py"; the [l] keeps pkill off its own shell.
  on wk "for u in \$(systemctl list-units 'pp-worker-*' --plain --no-legend | awk '{print \$1}'); do sudo systemctl stop \$u; done; true"
}

cmd_services() {
  local label=$1
  secrets
  local cp lk
  cp=$(priv cp); lk=$(priv lk)
  # LiveKit
  on lk "sudo systemctl stop pp-livekit 2>/dev/null; sudo systemctl reset-failed pp-livekit 2>/dev/null; cat > /opt/pp/livekit.yaml <<EOF
port: 7880
prometheus:
  port: 6789
rtc:
  tcp_port: 7881
  port_range_start: 50000
  port_range_end: 60000
  use_external_ip: false
  node_ip: $lk
keys:
  loadkey: $LK_SECRET
webhook:
  api_key: loadkey
  urls: [\"http://$cp:8080/api/v1/media/livekit-webhook\"]
logging:
  level: warn
EOF
sudo systemd-run --unit pp-livekit -p Restart=always -p RestartSec=1 -p LimitNOFILE=1000000 /usr/local/bin/livekit-server --config /opt/pp/livekit.yaml"
  # PostgreSQL + control plane
  on cp "sudo systemctl stop pp-runtime 2>/dev/null; sudo systemctl reset-failed pp-runtime 2>/dev/null;
    sudo sed -i \"s/^#*shared_buffers.*/shared_buffers = 512MB/; s/^#*max_wal_size.*/max_wal_size = 2GB/\" /etc/postgresql/16/main/postgresql.conf
    sudo systemctl start postgresql && sudo -u postgres psql -qc \"ALTER USER postgres PASSWORD 'pp'\" &&
    sudo -u postgres psql -qc 'DROP DATABASE IF EXISTS proctor WITH (FORCE)' && sudo -u postgres psql -qc 'CREATE DATABASE proctor' &&
    mkdir -p /opt/pp/out/$label /opt/pp/evidence &&
    sudo systemd-run --unit pp-runtime -p Restart=always -p RestartSec=1 -p LimitNOFILE=1000000 -p WorkingDirectory=/opt/pp/server -p User=ubuntu \
      --setenv=DATABASE_URL=postgres://postgres:pp@127.0.0.1:5432/proctor --setenv=NODE_ENV=development --setenv=ALLOW_INSECURE_DEV=1 \
      --setenv=API_HOST=0.0.0.0 --setenv=GATEWAY_HOST=0.0.0.0 --setenv=WORKER_HOST=127.0.0.1 --setenv=LOG_LEVEL=warn \
      --setenv=LIVEKIT_URL=ws://$lk:7880 --setenv=LIVEKIT_API_KEY=loadkey --setenv=LIVEKIT_API_SECRET=$LK_SECRET \
      --setenv=WORKER_SERVICE_TOKEN=$WORKER_SERVICE_TOKEN --setenv=DEV_LOGIN_ENABLED=true --setenv=DEV_LOGIN_SECRET=loadtest-dev-login-secret \
      --setenv=GATEWAY_MAX_CONNECTIONS=2000 --setenv=ORIGIN_ALLOWLIST=http://$cp:8080 --setenv=EVIDENCE_DIR=/opt/pp/evidence \
      --setenv=PROBE_OUT=/opt/pp/out/$label/probe.jsonl \
      /usr/local/bin/node --import ../loadtest/probe.mjs --import tsx src/runtime.ts &&
    until curl -sf http://127.0.0.1:8080/health/live >/dev/null; do sleep 1; done; echo runtime-up"
  if [ "${PG_TUNE:-1}" = 1 ]; then
    # Mitigation under test for the checkpoint row churn (every write rewrites the whole sealed state,
    # which TOAST stores as new chunks): vacuum the checkpoint table and its TOAST table aggressively.
    on cp "sudo -u postgres psql -q -d proctor -c \"ALTER TABLE control_checkpoint SET (autovacuum_vacuum_threshold=1, autovacuum_vacuum_scale_factor=0, autovacuum_vacuum_cost_delay=0, toast.autovacuum_vacuum_threshold=1000, toast.autovacuum_vacuum_scale_factor=0, toast.autovacuum_vacuum_cost_delay=0)\" &&
      sudo -u postgres psql -q -c \"ALTER SYSTEM SET autovacuum_naptime='5s'\" -c 'SELECT pg_reload_conf()' >/dev/null && echo pg-tuned"
  fi
  for r in $(roles); do
    on "$r" "mkdir -p /opt/pp/out/$label; pkill -f '^/opt/venv/bin/python loadtest/sysmon'; cd /opt/pp && setsid -f /opt/venv/bin/python loadtest/sysmon.py --out out/$label/sys-$r.jsonl --every 5 \
      --proc 'runtime=src/runtime\.ts' --proc livekit=livekit-server --proc worker=worker_shard --proc 'postgres=postgres:' --proc 'agents=agents\.ts' --proc 'media=media\.py' \
      $( [ "$r" = lk ] && echo --prom http://127.0.0.1:6789/metrics ) > out/$label/sysmon-$r.log 2>&1 < /dev/null"
  done
  on cp "cd /opt/pp/loadtest && pkill -f '^node --import tsx pgstat'; DATABASE_URL=postgres://postgres:pp@127.0.0.1:5432/proctor setsid -f node --import tsx pgstat.ts --out ../out/$label/pg.jsonl --every 10 > ../out/$label/pgstat.log 2>&1 < /dev/null"
}

start_workers() {
  local label=$1 exam=$2
  secrets
  for k in $(seq 0 $((WK_SHARDS_RUN - 1))); do
    on wk "sudo systemctl stop pp-worker-$k 2>/dev/null; sudo systemctl reset-failed pp-worker-$k 2>/dev/null;
      sudo systemd-run --unit pp-worker-$k -p Restart=always -p RestartSec=2 -p WorkingDirectory=/opt/pp -p User=ubuntu \
        --setenv=WORKER_SERVICE_TOKEN=$WORKER_SERVICE_TOKEN --setenv=OMP_NUM_THREADS=1 \
        /opt/venv/bin/python loadtest/worker_shard.py --api http://$(priv cp):8080 --exam $exam --shard $k/$WK_SHARDS_TOTAL \
        --sample-fps $SAMPLE_FPS --stats /opt/pp/out/$label/worker-$k.jsonl"
  done
}

cmd_run() {
  local label=$1 n=$2 duration=$3 impaired=${4:-0}
  local cp api gw ramp
  cp=$(priv cp); api=http://$cp:8080; gw=ws://$cp:8081
  ramp=$(( n / 4 > 30 ? n / 4 : 30 ))
  on cp "cd /opt/pp/loadtest && DEV_LOGIN_SECRET=loadtest-dev-login-secret node --import tsx provision.ts --api http://127.0.0.1:8080 --gateway $gw \
    --n $n --consoles 6 --out /opt/pp/out/$label/fixture.json --concurrency 16 && sed -i 's#http://127.0.0.1:8080#$api#' /opt/pp/out/$label/fixture.json"
  scp "${SSHO[@]}" -q "ubuntu@$(host cp):/opt/pp/out/$label/fixture.json" "$ST/fixture-$label.json"
  local exam
  local FX
  FX=$(cygpath -m "$ST/fixture-$label.json" 2>/dev/null || echo "$ST/fixture-$label.json")
  exam=$(node -e "console.log(JSON.parse(require('fs').readFileSync(process.argv[1],'utf8')).exam_id)" "$FX")
  local main=$(( n - impaired ))
  local start=$(( $(date +%s) * 1000 ))
  # injection plan: face_absent / two_faces on the live-phone candidates, every 60 s after the ramp
  (cd "$ROOT/loadtest" && node --import tsx latency.ts --plan --fixture "$FX" --start "$start" --first $((ramp + 90)) --every 60 \
    --count $(( (duration - ramp - 150) / 60 )) --indices "$(seq -s, 0 $((LIVE_PHONE - 1)))" --kind face_absent,two_faces --duration-s 25) > "$ST/inject-$label.json"
  for r in $(roles); do
    case $r in gen1|gen2|wk) on "$r" "mkdir -p /opt/pp/out/$label"; scp "${SSHO[@]}" -q "$ST/fixture-$label.json" "ubuntu@$(host "$r"):/opt/pp/out/$label/fixture.json"; scp "${SSHO[@]}" -q "$ST/inject-$label.json" "ubuntu@$(host "$r"):/opt/pp/out/$label/";; esac
  done
  start_workers "$label" "$exam"
  local procs1 procs2
  procs1=$(on gen1 nproc); procs2=$(on gen2 nproc)
  on gen1 "cd /opt/pp/loadtest && LOADTEST_QUIET=1 setsid -f node --import tsx agents.ts --fixture ../out/$label/fixture.json --count $main --duration $duration \
      --ramp $ramp --consoles 4 --out ../out/$label/agents-gen1 --label $label > ../out/$label/agents-gen1.log 2>&1 < /dev/null
    cd /opt/pp && setsid -f /opt/venv/bin/python loadtest/media.py --fixture out/$label/fixture.json --count ${MEDIA_N:-$main} --procs $procs1 --duration $duration \
      --ramp $ramp --mix $MIX --live-phone $LIVE_PHONE --viewers 4 --tiles 25 --inject out/$label/inject-$label.json --out out/$label/media-gen1 > out/$label/media-gen1.log 2>&1 < /dev/null
    cd /opt/pp/loadtest && setsid -f node --import tsx latency.ts --fixture ../out/$label/fixture.json --inject ../out/$label/inject-$label.json \
      --out ../out/$label/latency.jsonl --duration $duration > ../out/$label/latency.log 2>&1 < /dev/null"
  if [ "$impaired" -gt 0 ]; then
    on gen2 "cd /opt/pp/loadtest && LOADTEST_QUIET=1 setsid -f node --import tsx agents.ts --fixture ../out/$label/fixture.json --offset $main --count $impaired \
        --duration $duration --ramp $ramp --consoles 1 --out ../out/$label/agents-gen2 --label $label-impaired > ../out/$label/agents-gen2.log 2>&1 < /dev/null
      cd /opt/pp && setsid -f /opt/venv/bin/python loadtest/media.py --fixture out/$label/fixture.json --offset $main --count $impaired --procs $procs2 \
        --duration $duration --ramp $ramp --mix $MIX --out out/$label/media-gen2 > out/$label/media-gen2.log 2>&1 < /dev/null"
  fi
  echo "{\"label\":\"$label\",\"n\":$n,\"duration\":$duration,\"ramp\":$ramp,\"impaired\":$impaired,\"started\":$((start / 1000)),\"mix\":\"$MIX\",\"live_phone\":$LIVE_PHONE,\"shards_total\":$WK_SHARDS_TOTAL,\"shards_run\":$WK_SHARDS_RUN,\"sample_fps\":$SAMPLE_FPS,\"media_n\":\"${MEDIA_N:-$main}\"}" > "$ST/run-$label.json"
  echo "started $label (exam $exam); generators finish after ${duration}s plus audit/submit"
}

cmd_wait() {
  local label=$1
  until on gen1 "test -f /opt/pp/out/$label/agents-gen1.summary.json"; do sleep 20; done
  sleep 20
}

cmd_collect() {
  local label=$1
  local dest="$ROOT/loadtest/out/aws-$label"
  mkdir -p "$dest"
  for r in $(roles); do
    mkdir -p "$dest/$r"
    scp "${SSHO[@]}" -q -r "ubuntu@$(host "$r"):/opt/pp/out/$label/*" "$dest/$r/" 2>/dev/null || true
    on "$r" "journalctl -u 'pp-*' --since '-4h' --no-pager -o short-iso 2>/dev/null | tail -n 3000" > "$dest/$r/journal.log" 2>/dev/null || true
  done
  cp "$ST/run-$label.json" "$dest/run.json" 2>/dev/null || true
  echo "collected into $dest"
}

cmd_fault() {
  local kind=$1 t
  t=$(date +%s%3N)
  case $kind in
    runtime) on cp "sudo systemctl kill -s SIGKILL pp-runtime";;          # Restart=always brings it back
    livekit) on lk "sudo systemctl restart pp-livekit";;
    worker) on wk "sudo systemctl kill -s SIGKILL pp-worker-0";;
    postgres) on cp "sudo systemctl restart postgresql";;
    runtime-restart) on cp "sudo systemctl restart pp-runtime";;
  esac
  echo "{\"fault\":\"$kind\",\"t\":$t}" | tee -a "$ST/faults.jsonl"
}

cmd_netem() {
  local dev
  dev=$(on gen2 "ip route show default | awk '{print \$5}'")
  if [ "$1" = on ]; then
    # Uplink of the impaired candidates: 300 ms added RTT (+-30 ms), 5% loss, ~1 Mbit/s per candidate (aggregate cap).
    local rate=${NETEM_RATE:-10mbit}
    on gen2 "sudo tc qdisc replace dev $dev root netem delay 300ms 30ms loss 5% rate $rate limit 2000 && tc -s qdisc show dev $dev | head -3"
  else
    on gen2 "sudo tc qdisc del dev $dev root 2>/dev/null; tc qdisc show dev $dev"
  fi
  echo "{\"netem\":\"$1\",\"t\":$(date +%s%3N)}" | tee -a "$ST/faults.jsonl"
}

cmd_down() {
  if [ -s "$ST/instances" ]; then
    awsr ec2 terminate-instances --instance-ids $(awk '{print $2}' "$ST/instances") --query 'TerminatingInstances[].[InstanceId,CurrentState.Name]' --output text || true
    awsr ec2 wait instance-terminated --instance-ids $(awk '{print $2}' "$ST/instances") || true
  fi
  # Anything else carrying the tag (e.g. from an interrupted 'up').
  local left
  left=$(awsr ec2 describe-instances --filters "Name=tag:Project,Values=$PROJECT" "Name=instance-state-name,Values=pending,running,stopping,stopped,shutting-down" --query 'Reservations[].Instances[].InstanceId' --output text)
  if [ -n "$left" ]; then awsr ec2 terminate-instances --instance-ids $left >/dev/null; awsr ec2 wait instance-terminated --instance-ids $left; fi
  for req in $(awsr ec2 describe-spot-instance-requests --filters "Name=state,Values=open,active" --query 'SpotInstanceRequests[?Tags[?Key==`Project`&&Value==`'$PROJECT'`]||LaunchSpecification.KeyName==`pptest-key`].SpotInstanceRequestId' --output text); do
    awsr ec2 cancel-spot-instance-requests --spot-instance-request-ids "$req" >/dev/null || true
  done
  [ -s "$ST/sg" ] && { for i in 1 2 3 4 5 6; do awsr ec2 delete-security-group --group-id "$(cat "$ST/sg")" && break; sleep 10; done; }
  awsr ec2 delete-key-pair --key-name pptest-key || true
  cmd_verify
}

cmd_verify() {
  echo "--- instances tagged Project=$PROJECT (any state):"
  awsr ec2 describe-instances --filters "Name=tag:Project,Values=$PROJECT" --query 'Reservations[].Instances[].[InstanceId,State.Name,InstanceType]' --output text
  echo "--- volumes:"; awsr ec2 describe-volumes --filters "Name=tag:Project,Values=$PROJECT" --query 'Volumes[].[VolumeId,State]' --output text
  echo "--- elastic IPs:"; awsr ec2 describe-addresses --filters "Name=tag:Project,Values=$PROJECT" --query 'Addresses[].PublicIp' --output text
  echo "--- snapshots:"; awsr ec2 describe-snapshots --owner-ids self --filters "Name=tag:Project,Values=$PROJECT" --query 'Snapshots[].SnapshotId' --output text
  echo "--- security groups:"; awsr ec2 describe-security-groups --filters "Name=tag:Project,Values=$PROJECT" --query 'SecurityGroups[].GroupId' --output text
  echo "--- key pairs:"; awsr ec2 describe-key-pairs --filters "Name=tag:Project,Values=$PROJECT" --query 'KeyPairs[].KeyName' --output text
  echo "--- network interfaces:"; awsr ec2 describe-network-interfaces --filters "Name=tag:Project,Values=$PROJECT" --query 'NetworkInterfaces[].NetworkInterfaceId' --output text
}

cmd_sync() {
  # Push only the harness (loadtest/) after local changes.
  (cd "$ROOT" && tar --exclude=node_modules --exclude='loadtest/out' --exclude='loadtest/aws/state' --exclude='__pycache__' -czf "$ST/lt.tgz" loadtest ai_worker)
  for r in $(roles); do
    ( scp "${SSHO[@]}" -q "$ST/lt.tgz" "ubuntu@$(host "$r"):/opt/pp/lt.tgz" && on "$r" "cd /opt/pp && tar -xzf lt.tgz && ln -sfn /opt/pp/server/node_modules /opt/pp/loadtest/node_modules && echo synced-$r" ) &
  done
  wait
}

cmd_bulk() {
  # Extra SFU load with simulcast (lk load-test, pre-encoded): PUBLISHERS video publishers in the exam room.
  local label=$1 publishers=$2 duration=$3 res=${4:-medium}
  secrets
  local exam
  exam=$(node -e "console.log(JSON.parse(require('fs').readFileSync(process.argv[1],'utf8')).exam_id)" "$(cygpath -m "$ST/fixture-$label.json" 2>/dev/null || echo "$ST/fixture-$label.json")")
  on gen2 "mkdir -p /opt/pp/out/$label; setsid -f lk load-test --url ws://$(priv lk):7880 --api-key loadkey --api-secret $LK_SECRET --room exam-$exam     --video-publishers $publishers --video-resolution $res --num-per-second 10 --identity-prefix bulk --duration ${duration}s > /opt/pp/out/$label/lk-load.log 2>&1 < /dev/null"
  echo "{\"bulk\":$publishers,\"res\":\"$res\",\"t\":$(date +%s%3N)}" | tee -a "$ST/faults.jsonl"
}

cmd=$1; shift
"cmd_$cmd" "$@"
