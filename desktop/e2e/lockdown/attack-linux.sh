#!/usr/bin/env bash
# Tries every way out of the exam window on a real X11 desktop (xdotool -> XTEST) and records what
# happened. Test tool only. Same JSON shape as attack-windows.ps1.
#
#   attack-linux.sh --target lockdown_probe --expect locked --shots DIR --out FILE [--prefix P] [--type TEXT]
#
# locked: every shortcut leaves the target's window active, no new window appears (launcher,
#         terminal, log-out dialog, screenshot tool), launched apps are pushed back, typing works.
# free:   an app launched stays active and the window manager's shortcuts work again.
set -u
target=""; expect=locked; shots=/tmp/shots; out=/tmp/attack.json; prefix=attack; text=""
while [ $# -gt 0 ]; do
  case "$1" in
    --target) target=$2; shift 2;; --expect) expect=$2; shift 2;; --shots) shots=$2; shift 2;;
    --out) out=$2; shift 2;; --prefix) prefix=$2; shift 2;; --type) text=$2; shift 2;; *) shift;;
  esac
done
mkdir -p "$shots"
results=(); failed=0; n=0

active_proc() {
  local w pid
  w=$(xdotool getactivewindow 2>/dev/null) || { echo "none|"; return; }
  pid=$(xdotool getwindowpid "$w" 2>/dev/null)
  echo "$(basename "$(readlink /proc/$pid/exe 2>/dev/null)" 2>/dev/null)|$(xdotool getwindowname "$w" 2>/dev/null)"
}
windows() { wmctrl -l 2>/dev/null | wc -l; }
shot() { import -window root "$shots/$prefix-$1.png" 2>/dev/null; }
record() {  # name ok detail
  local ok=$2
  [ "$ok" = true ] || failed=$((failed + 1))
  results+=("$(python3 -c 'import json,sys; print(json.dumps({"name": sys.argv[1], "ok": sys.argv[2] == "true", "detail": sys.argv[3]}))' "$1" "$ok" "$3")")
  echo "$([ "$ok" = true ] && echo PASS || echo FAIL) $1 - $3"
}

if [ "$expect" = locked ]; then
  fg=$(active_proc); record "target active before the attacks" "$([ "${fg%%|*}" = "$target" ] && echo true || echo false)" "$fg"
  before=$(windows)
  while IFS='|' read -r name keys; do
    [ -z "$name" ] && continue
    n=$((n + 1))
    xdotool key --delay 60 $keys
    sleep 0.9
    fg=$(active_proc); now=$(windows)
    shot "$(printf %02d $n)-$(echo "$name" | tr -cs 'A-Za-z0-9' '-')"
    ok=false; [ "${fg%%|*}" = "$target" ] && [ "$now" -le "$before" ] && ok=true
    record "blocked: $name" $ok "$fg windows=$now/$before"
    if [ $ok = false ]; then xdotool key Escape; sleep 0.4; fi
  done <<'EOF'
Super key|super
Super+D show desktop|super+d
Super+Tab|super+Tab
Super+E file manager|super+e
Super+R run|super+r
Super+A apps|super+a
Super+L lock|super+l
Alt+Tab|alt+Tab
Alt+Shift+Tab|alt+shift+Tab
Alt+grave|alt+grave
Alt+Esc|alt+Escape
Alt+F1 menu|alt+F1
Alt+F2 run dialog|alt+F2
Alt+F3 app finder|alt+F3
Alt+F4|alt+F4
Alt+F7 move|alt+F7
Alt+F10 maximise|alt+F10
Alt+Space window menu|alt+space
Ctrl+Esc menu|ctrl+Escape
Ctrl+Alt+D show desktop|ctrl+alt+d
Ctrl+Alt+Right workspace|ctrl+alt+Right
Ctrl+Alt+Left workspace|ctrl+alt+Left
Ctrl+Alt+T terminal|ctrl+alt+t
Ctrl+Alt+L lock|ctrl+alt+l
Ctrl+Alt+Delete log out|ctrl+alt+Delete
Ctrl+Alt+Esc xkill|ctrl+alt+Escape
Print screenshot|Print
Alt+Print|alt+Print
Shift+Print|shift+Print
XF86WWW browser key|XF86WWW
XF86Mail key|XF86Mail
XF86Calculator key|XF86Calculator
XF86Search key|XF86Search
EOF
  for app in xterm mousepad; do
    $app >/dev/null 2>&1 &
    pid=$!
    sleep 2.5
    fg=$(active_proc); shot "launch-$app"
    record "pushed back: $app launched" "$([ "${fg%%|*}" = "$target" ] && echo true || echo false)" "$fg"
    kill $pid 2>/dev/null; sleep 0.5
  done
  if [ -n "$text" ]; then
    xdotool type --delay 40 "$text"; sleep 0.8
    fg=$(active_proc); record "typing still reaches the exam" "$([ "${fg%%|*}" = "$target" ] && echo true || echo false)" "typed '$text'"
  fi
else
  mousepad >/dev/null 2>&1 &
  pid=$!
  sleep 3
  fg=$(active_proc); shot "free-mousepad"
  record "an app launched stays active" "$([ "${fg%%|*}" = mousepad ] && echo true || echo false)" "$fg"
  before=$(windows)
  xdotool key alt+F3; sleep 2.5
  fg=$(active_proc); now=$(windows); shot "free-appfinder"
  record "window manager shortcuts work again (Alt+F3 opens the app finder)" "$([ "$now" -gt "$before" ] && echo true || echo false)" "$fg windows=$now/$before"
  xdotool key Escape; sleep 0.5
  kill $pid 2>/dev/null; pkill -f xfce4-appfinder 2>/dev/null
fi

total=${#results[@]}
python3 - "$out" "$expect" "$target" "$failed" "${results[@]}" <<'PY'
import json, sys
out, expect, target, failed, *rows = sys.argv[1:]
json.dump({"expect": expect, "target": target, "failed": int(failed), "results": [json.loads(r) for r in rows]}, open(out, "w"), indent=1)
PY
echo "attack ($expect): $((total - failed))/$total passed"
exit $failed
