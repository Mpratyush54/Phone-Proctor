#!/usr/bin/env bash
# Real-OS check of the Linux (X11) lock with the lockdown_probe example (no server needed).
# Needs DISPLAY set to a running X11 desktop with a window manager (e.g. Xvfb + xfce4).
#   A. locked: shortcuts never reach the window manager, launched apps pushed back, typing works;
#      after release (app_exit) the desktop is free.
#   B. hung heartbeat: the GTK tick drops the grab within ~3 s (not_responding), then engages again.
#   C. crash while locked: the X server drops the grab with the process; the desktop is free.
#   D. Wayland session: the lock says unavailable / unsupported_platform instead of pretending.
set -u
probe=${1:-/opt/e2e/lockdown_probe}; dir=${2:-/opt/e2e/lockdown}
here=$(cd "$(dirname "$0")" && pwd); attack="$here/attack-linux.sh"; shots="$dir/shots"
mkdir -p "$dir" "$shots"
checks=(); failed=0
check() { [ "$2" = true ] || failed=$((failed + 1)); checks+=("$(python3 -c 'import json,sys; print(json.dumps({"name": sys.argv[1], "ok": sys.argv[2] == "true", "detail": sys.argv[3]}))' "$1" "$2" "$3")"); echo "$([ "$2" = true ] && echo PASS || echo FAIL) $1 - $3"; }
has() { grep -q "$2" "$dir/$1.jsonl" 2>/dev/null && echo true || echo false; }
wait_for() { for _ in $(seq 1 $(( $3 * 4 ))); do grep -q "$2" "$dir/$1.jsonl" 2>/dev/null && return 0; sleep 0.25; done; return 1; }
json_ok() { python3 -c 'import json,sys; r=json.load(open(sys.argv[1])); print("true" if r["failed"]==0 else "false")' "$1"; }
json_fails() { python3 -c 'import json,sys; r=json.load(open(sys.argv[1])); print("; ".join(x["name"]+" => "+x["detail"] for x in r["results"] if not x["ok"]) or "%d checks" % len(r["results"]))' "$1"; }

# A. locked
"$probe" --seconds 90 > "$dir/A-locked.jsonl" 2> "$dir/A-locked.err" &
pa=$!
wait_for A-locked '"action":"engaged"' 15 && check "A: engaged" true "" || check "A: engaged" false "$(tail -3 "$dir/A-locked.jsonl")"
sleep 1
bash "$attack" --target lockdown_probe --expect locked --shots "$shots" --out "$dir/A-locked.json" --prefix A-locked --type "hello lock" > "$dir/A-locked.log" 2>&1
check "A: attacks while locked" "$(json_ok "$dir/A-locked.json")" "$(json_fails "$dir/A-locked.json")"
wait $pa
summary=$(python3 - "$dir/A-locked.jsonl" <<'PY'
import json, sys
ev = [json.loads(l) for l in open(sys.argv[1]) if l.strip().startswith("{")]
blocked = [e["event"] for e in ev if e.get("event", {}).get("action") == "blocked"]
keys = sorted({k for b in blocked for k in b["keys"]})
returned = sum(e["event"]["count"] for e in ev if e.get("event", {}).get("action") == "returned")
released = [e["event"]["reason"] for e in ev if e.get("event", {}).get("action") == "released"]
text = next((e["value"] for e in ev if e.get("probe") == "text"), "")
print(json.dumps({"attempts": sum(b["attempts"] for b in blocked), "keys": keys, "returned": returned, "released": released, "text": text}))
PY
)
echo "A summary: $summary"
check "A: blocked attempts reported" "$(python3 -c 'import json,sys; s=json.loads(sys.argv[1]); print("true" if s["attempts"]>=20 and len(s["keys"])>=10 else "false")' "$summary")" "$summary"
check "A: released app_exit" "$(python3 -c 'import json,sys; print("true" if json.loads(sys.argv[1])["released"]==["app_exit"] else "false")' "$summary")" ""
check "A: typing reached the window while locked" "$(python3 -c 'import json,sys; print("true" if "hello lock" in json.loads(sys.argv[1])["text"] else "false")' "$summary")" ""
bash "$attack" --target lockdown_probe --expect free --shots "$shots" --out "$dir/A-free.json" --prefix A-free > "$dir/A-free.log" 2>&1
check "A: desktop free after release" "$(json_ok "$dir/A-free.json")" "$(json_fails "$dir/A-free.json")"

# B. hung heartbeat
"$probe" --seconds 45 --hang-at 8 --hang-for 18 > "$dir/B-hang.jsonl" 2> "$dir/B-hang.err" &
pb=$!
wait_for B-hang '"probe":"hang"' 20 && check "B: heartbeat stopped" true "" || check "B: heartbeat stopped" false ""
sleep 5
bash "$attack" --target lockdown_probe --expect free --shots "$shots" --out "$dir/B-during-hang.json" --prefix B-hang > "$dir/B-hang.log" 2>&1
check "B: desktop usable while the GUI is hung" "$(json_ok "$dir/B-during-hang.json")" "$(json_fails "$dir/B-during-hang.json")"
wait $pb
check "B: released not_responding, then engaged again" "$(python3 - "$dir/B-hang.jsonl" <<'PY'
import json, sys
seq = [(e["event"]["action"], e["event"].get("reason")) for e in map(json.loads, open(sys.argv[1])) if "event" in e]
i = seq.index(("released", "not_responding")) if ("released", "not_responding") in seq else -1
print("true" if i >= 0 and any(a == "engaged" for a, _ in seq[i:]) else "false")
PY
)" "$(grep -o '"action":"[a-z_]*"[^}]*' "$dir/B-hang.jsonl" | tr '\n' ' ' | cut -c1-300)"

# C. crash while locked
"$probe" --seconds 60 --crash-at 10 > "$dir/C-crash.jsonl" 2> "$dir/C-crash.err" &
pc=$!
wait $pc; code=$?
check "C: process aborted while locked" "$([ "$(has C-crash '"probe":"crash"')" = true ] && [ $code -ne 0 ] && echo true || echo false)" "exit=$code"
sleep 1
bash "$attack" --target lockdown_probe --expect free --shots "$shots" --out "$dir/C-after-crash.json" --prefix C-crash > "$dir/C-crash.log" 2>&1
check "C: desktop free after the crash" "$(json_ok "$dir/C-after-crash.json")" "$(json_fails "$dir/C-after-crash.json")"

# D. Wayland: honest unavailable
WAYLAND_DISPLAY=wayland-0 XDG_SESSION_TYPE=wayland "$probe" --seconds 4 > "$dir/D-wayland.jsonl" 2>&1
check "D: Wayland reports unavailable/unsupported_platform" "$(grep -q '"reason":"unsupported_platform"' "$dir/D-wayland.jsonl" && ! grep -q '"action":"engaged"' "$dir/D-wayland.jsonl" && echo true || echo false)" "$(grep -o '"action":"[a-z_]*","[^}]*' "$dir/D-wayland.jsonl" | head -2 | tr '\n' ' ')"

python3 - "$dir/probe-summary.json" "$failed" "${checks[@]}" <<'PY'
import json, sys
out, failed, *rows = sys.argv[1:]
json.dump({"failed": int(failed), "checks": [json.loads(r) for r in rows]}, open(out, "w"), indent=1)
PY
echo "probe: $(( ${#checks[@]} - failed ))/${#checks[@]} passed"
echo $failed > "$dir/probe-exit.txt"
exit $failed
