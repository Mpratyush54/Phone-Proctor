"""#134: the finding details the worker sends match the shared fixture contracts/v1/fixtures/worker-finding-details.json,
which the server's tests (server/tests/findings-contract-134.test.ts) run through its finding schema. One details value
the server refused (a ':' in a stream name) used to cost a whole batch of findings.

Two checks: the details the stream detectors really emit (driven through their episodes here) each match a fixture
row of the same type, key for key, with string values the fixture knows; and every details literal in ai_worker/*.py
(the same scan as the server's test) only uses keys and string values the fixture lists."""
from __future__ import annotations

import json
import re
from pathlib import Path

import numpy as np

from ai_worker.desk_view import MISSING_MS, DeskViewWatch, TrackPresenceWatch
from ai_worker.placement import PlacementMonitor
from ai_worker.stall import DARK_MS, MUTE_GRACE_MS, SILENT_MS, ContentMonitor, SilenceMonitor, StallMonitor

ROOT = Path(__file__).resolve().parents[1]
FIXTURE = json.loads((ROOT / "contracts" / "v1" / "fixtures" / "worker-finding-details.json").read_text(encoding="utf-8"))["details"]
S = "11111111-1111-1111-1111-111111111111"
T0 = 1_700_000_000_000
H, W = 480, 640


def _matches(type_: str, details: dict) -> bool:
    values: dict[str, set] = {}
    for row in FIXTURE:
        for key, value in row["details"].items():
            values.setdefault(key, set()).add(value)
    for row in FIXTURE:
        if row["type"] != type_ or set(row["details"]) != set(details):
            continue
        ok = True
        for key, value in details.items():
            shape = row["details"][key]
            if isinstance(value, str):
                ok &= isinstance(shape, str) and value in values[key]
            else:
                ok &= isinstance(value, (int, float)) and not isinstance(value, bool) and isinstance(shape, (int, float))
        if ok:
            return True
    return False


def _emitted() -> list[tuple[str, dict]]:
    out = []
    # StallMonitor: muted, muted_often, no_frames, low_rate.
    monitor = StallMonitor(S, "TR", "phone:camera")
    monitor.tick(T0, True, False)
    out += monitor.tick(T0 + 1_000, True, True) + monitor.tick(T0 + 1_000 + MUTE_GRACE_MS, True, True)
    monitor = StallMonitor(S, "TR", "laptop:screen_share")
    for second in range(120):
        if second % 2:
            monitor.frame(T0 + second * 1000)
        out += monitor.tick(T0 + second * 1000, True, second % 2 == 0)
    monitor = StallMonitor(S, "TR", "laptop:camera")
    monitor.tick(T0, True, False)
    monitor.frame(T0)
    out += monitor.tick(T0 + 10_000, True, False)
    monitor = StallMonitor(S, "TR", "laptop:camera")
    for second in range(0, 60):
        if second % 2 == 0:
            monitor.frame(T0 + second * 1000)
        out += monitor.tick(T0 + second * 1000, True, False)
    # SilenceMonitor: silent.
    silence = SilenceMonitor(S, "TR")
    for ms in range(0, SILENT_MS + 1_000, 1_000):
        out += silence.feed(T0 + ms, np.zeros(160, np.int16), True)
    # ContentMonitor: dark, frozen (also on sparse samples), looped is covered by test_ai_worker_133.
    dark = np.zeros((H, W, 3), np.uint8)
    content = ContentMonitor(S, "TR", "phone:camera")
    for i in range(DARK_MS // 1000 + 1):
        out += content.observe(T0 + i * 1000, dark, True)
    content = ContentMonitor(S, "TR", "laptop:camera")
    for i in range(DARK_MS // 3375 + 2):
        out += content.observe(T0 + i * 3375, dark, True)
    still = np.random.default_rng(1).integers(60, 200, size=(H, W, 3)).astype(np.uint8)
    for step in (1_000, 5_100):
        content = ContentMonitor(S, "TR", "laptop:camera")
        for i in range(30):
            out += content.observe(T0 + i * step, still, True)
    # #136: a still central area with an animated corner (also on sparse samples).
    rng = np.random.default_rng(2)
    for step in (1_000, 5_100):
        content = ContentMonitor(S, "TR", "laptop:camera")
        for i in range(30):
            frame = still.copy()
            frame[10:70, 10:70] = rng.integers(0, 255, (60, 60, 3), dtype=np.uint8)
            out += content.observe(T0 + i * step, frame, True)
    # Missing streams.
    for stream in ("laptop:camera", "laptop:screen_share", "laptop:microphone"):
        watch = TrackPresenceWatch(S, stream)
        out += watch.tick(T0, True, False, False) + watch.tick(T0 + MISSING_MS, True, False, False)
    desk = DeskViewWatch(S)
    out += desk.tick(T0, True, False, False) + desk.tick(T0 + MISSING_MS, True, False, False)
    # #151: the phone's desk view turned away 9 s of every 12 s.
    placement = PlacementMonitor(S, "TR")
    for second in range(120):
        out += placement.observe(T0 + second * 1000, second % 12 < 9)
    return [(f.type, f.details) for f in out if f.phase == "start" and f.details]


def test_the_details_the_stream_detectors_send_are_in_the_fixture():
    emitted = _emitted()
    reasons = {details.get("reason") for _, details in emitted}
    assert {"muted", "muted_often", "no_frames", "low_rate", "silent", "dark", "frozen", "missing", "changed_often"} <= reasons, reasons
    assert any("sample_gap_ms" in details for _, details in emitted)
    assert {"reason": "frozen", "region": "centre"} in [details for _, details in emitted]
    assert {"reason": "frozen", "region": "centre", "sample_gap_ms": 5_100} in [details for _, details in emitted]
    for type_, details in emitted:
        assert _matches(type_, details), f"{type_} {details} is not in contracts/v1/fixtures/worker-finding-details.json"


def test_every_details_literal_in_the_worker_uses_fixture_keys_and_values():
    # The same scan as server/tests/findings-contract-134.test.ts.
    keys = {key for row in FIXTURE for key in row["details"]}
    values = {value for row in FIXTURE for value in row["details"].values() if isinstance(value, str)}
    found = []
    for path in sorted((ROOT / "ai_worker").glob("*.py")):
        text = path.read_text(encoding="utf-8")
        for match in re.finditer(r"details\s*=\s*(\{[^{}]*\})(?:\s*if[^{}\n]*else\s*(\{[^{}]*\}))?", text):
            found += [(path.name, d) for d in match.groups() if d]
        found += [(path.name, m.group(1)) for m in re.finditer(r"def _details\(self\)[^:]*:\s*return\s*(\{[^{}]*\})", text)]
    assert len(found) >= 10
    for name, literal in found:
        for key, value in re.findall(r'"([A-Za-z0-9_]+)"\s*:\s*(?:"([^"]*)")?', literal):
            assert key in keys, f"{name}: details key {key!r} is missing from the fixture"
            assert re.fullmatch(r"[a-z_]{1,32}", key), key
            if value:
                assert value in values, f"{name}: details value {value!r} is missing from the fixture"
