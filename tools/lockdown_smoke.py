"""Smoke test of the real Windows keyboard hook in LOG-ONLY mode: nothing is blocked, no window moves.

    python tools/lockdown_smoke.py [seconds]   (at most 10)

Installs the exam lockdown's WH_KEYBOARD_LL hook for a few seconds with `log_only=True`: every key
passes through to Windows unchanged, no window is made topmost or brought to the front. It prints
which shortcuts the lock *would* have blocked (the reason only, never which ordinary keys were
typed), checks the hook's liveness probe (an unassigned virtual key the hook itself swallows), times
the hook procedure, and unhooks unconditionally: in a finally block, from a 10 s timer thread, and
by exiting the process (Windows removes a low-level hook with its thread) as a last resort.
Safe to run on a machine someone is using.
"""
from __future__ import annotations

import json
import os
import sys
import threading
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from agent import lockdown_windows as lw  # noqa: E402

HARD_LIMIT_S = 10.0


def main() -> int:
    if sys.platform != "win32":
        print("Not Windows: nothing to test.")
        return 0
    seconds = min(HARD_LIMIT_S - 2, float(sys.argv[1]) if len(sys.argv) > 1 else 6.0)
    api = lw.RealWin32()
    reports: list[dict] = []
    timings: list[float] = []
    seen = {"events": 0, "probes": 0}
    lockdown = lw.Lockdown(api, reports.append, log_only=True)
    original = lockdown._on_key

    def timed(vk, down, alt, extra):
        started = time.perf_counter()
        try:
            swallow = original(vk, down, alt, extra)
        finally:
            timings.append(time.perf_counter() - started)
        seen["events"] += 1
        if vk == lw.VK_PROBE and extra == lw.OWN_INPUT:
            seen["probes"] += 1
        elif swallow:
            raise AssertionError("log-only mode swallowed a real key")
        return swallow

    lockdown._on_key = timed
    # Last resort: whatever happens below, the process (and with it the hook) ends after 12 s.
    killer = threading.Timer(HARD_LIMIT_S + 2, lambda: os._exit(3))
    killer.daemon = True
    killer.start()
    guard = threading.Timer(HARD_LIMIT_S, lambda: lockdown.release("smoke_hard_limit"))
    guard.daemon = True
    guard.start()
    hwnd = api.foreground_window()  # only compared with, never moved: log-only
    started = time.monotonic()
    try:
        lockdown.update(True, hwnd)
        print(f"hook state after engage: {lockdown.state}")
        if lockdown.state != lw.ENGAGED:
            return 1
        thread = lockdown._thread
        while time.monotonic() - started < seconds:
            lockdown.update(True, hwnd)  # heartbeat, as the app's 250 ms timer does
            time.sleep(0.25)
    finally:
        lockdown.release("smoke_test_done")
        guard.cancel()
    thread.join(2)
    print(f"hook thread alive after release: {thread.is_alive()}")
    print(f"ran {time.monotonic() - started:.1f} s; hook events seen: {seen['events']}; own probes seen and swallowed: {seen['probes']}")
    if timings:
        ordered = sorted(timings)
        print(f"hook procedure time: median {ordered[len(ordered) // 2] * 1e6:.0f} us, max {ordered[-1] * 1e6:.0f} us")
    for report in reports:
        print("report:", json.dumps(report))
    killer.cancel()
    return 0 if not thread.is_alive() and seen["probes"] > 0 else 2


if __name__ == "__main__":
    raise SystemExit(main())
