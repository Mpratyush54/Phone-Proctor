#!/usr/bin/env bash
# One status line for a running AWS load test: loadtest/aws/status.sh LABEL
LBL=$1
cd "$(dirname "$0")/state"
S=(ssh -i key.pem -o UserKnownHostsFile=known_hosts -o ConnectTimeout=10)
h() { awk -v r="$1" '$1==r{print $2}' hosts; }
cp=$("${S[@]}" "ubuntu@$(h cp)" "df --output=pcent / | tail -1 | tr -d ' '; curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:8080/health/ready" 2>&1 | tr '\n' ' ')
lk=$("${S[@]}" "ubuntu@$(h lk)" "tail -n1 /opt/pp/out/$LBL/sys-lk.jsonl | python3 -c 'import sys,json;r=json.loads(sys.stdin.read());print(r[\"host_cpu_pct\"],r.get(\"sfu_mbps\"))'" 2>&1)
g1=$("${S[@]}" "ubuntu@$(h gen1)" "tail -n1 /opt/pp/out/$LBL/agents-gen1.metrics.jsonl | python3 -c 'import sys,json;r=json.loads(sys.stdin.read());print(r[\"elapsed_s\"],r[\"states\"],(r.get(\"ack\") or {}).get(\"p50\"),(r.get(\"save\") or {}).get(\"p50\"))'" 2>&1)
wk=$("${S[@]}" "ubuntu@$(h wk)" "free -m | awk '/Mem/{print \$3}'; uptime | sed 's/.*average: //'" 2>&1 | tr '\n' ' ')
echo "$(date +%H:%M:%S) cp[$cp] lk[$lk] gen1[$g1] wk[$wk]"
