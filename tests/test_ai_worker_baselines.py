"""Worker baselines kept by the control plane (#113): encoding, the upload queue, and a worker
restart that recovers the identity template, the head-pose baseline and the phone placement
reference instead of losing them (or re-baselining on whatever the cameras show)."""

from __future__ import annotations

import asyncio
import base64
from collections import Counter

import numpy as np
import pytest

cv2 = pytest.importorskip("cv2")

from ai_worker.baselines import (BaselineSync, PlacementReference, decode_pose, decode_reference, decode_template, encode_pose,
                                 encode_reference, encode_template)
from ai_worker.control import ControlError, ExamClosed, WorkerConfig
from ai_worker.findings import PHONE_VIEW_CHANGED
from ai_worker.headpose import Baseline, Pose
from ai_worker.identity import IdVerdict
from ai_worker.placement import SUSTAIN_MS, PlacementMonitor, ViewComparator
from ai_worker.screen_code import ScreenCodeMonitor
from ai_worker.service import AiWorker, PhoneView

SESSION = "11111111-2222-4333-8444-555555555555"
OTHER = "22222222-2222-4333-8444-555555555555"
T0 = 1_700_000_000_000


def textured(seed=1, size=(240, 320)):
    rng = np.random.default_rng(seed)
    image = cv2.resize(rng.integers(0, 255, (size[0] // 8, size[1] // 8), dtype=np.uint8), (size[1], size[0]), interpolation=cv2.INTER_NEAREST)
    for _ in range(12):
        cv2.circle(image, (int(rng.integers(20, size[1] - 20)), int(rng.integers(20, size[0] - 20))), int(rng.integers(5, 25)), int(rng.integers(0, 255)), -1)
    return cv2.cvtColor(image, cv2.COLOR_GRAY2BGR)


def unit(seed):
    v = np.random.default_rng(seed).normal(size=128).astype(np.float32)
    return v / np.linalg.norm(v)


# ---------------------------------------------------------------- encoding


def test_template_round_trip_is_exact_and_bad_payloads_are_refused():
    v = unit(4)
    data = encode_template(v)
    assert len(base64.b64decode(data)) == 512
    assert np.allclose(decode_template(data), v, atol=1e-6)
    assert np.allclose(decode_template(encode_template(v * 3.0)), v, atol=1e-6), "always sent normalised"
    nan = np.frombuffer(base64.b64decode(data), "<f4").copy()
    nan[0] = np.nan
    for bad in [base64.b64encode(b"\0" * 508).decode(), base64.b64encode(nan.tobytes()).decode(), base64.b64encode(b"\0" * 512).decode(),
                "not base64!", None]:
        assert decode_template(bad) is None
    with pytest.raises(ValueError):
        encode_template(np.ones(64))


def test_pose_and_reference_round_trips():
    baseline = Baseline(1.5, -3.25, 4.0, 5.5, 9)
    assert decode_pose(encode_pose(baseline)) == baseline
    assert decode_pose({"yaw": 1}) is None and decode_pose({**encode_pose(baseline), "yaw_std": 0}) is None
    image = cv2.cvtColor(cv2.resize(textured(), (160, 120)), cv2.COLOR_BGR2GRAY)
    reference = PlacementReference(image, (250, 10, 315, 60), 320, 1234)
    back = decode_reference(encode_reference(reference), 1234)
    assert back is not None and np.array_equal(back.image, image), "PNG is lossless"
    assert back.ignore_box == (250, 10, 315, 60) and back.frame_width == 320 and back.accepted_at == 1234
    assert decode_reference({"png_base64": base64.b64encode(b"junk").decode(), "frame_width": 320, "ignore_box": None}, 0) is None
    assert decode_reference({"frame_width": 320}, 0) is None


def test_an_exported_placement_reference_behaves_like_the_original():
    scene, moved = textured(1), textured(2)
    original = ViewComparator()
    original.set_reference(scene, (250, 10, 315, 60))
    image, box, width = original.export_reference()
    restored = ViewComparator()
    restored.load_reference(image, box, width)
    for frame in (scene, moved):
        assert restored.changed(frame, (250, 10, 315, 60))[0] == original.changed(frame, (250, 10, 315, 60))[0]
    assert restored.changed(scene)[0] is False and restored.changed(moved)[0] is True
    with pytest.raises(ValueError):
        restored.load_reference(np.zeros((10, 10), np.uint8), None, 320)
    assert ViewComparator().export_reference() is None


# ---------------------------------------------------------------- upload queue


class Refusing:
    def __init__(self, error=None):
        self.error = error
        self.bodies = []

    def put_baseline(self, body):
        self.bodies.append(body)
        if self.error:
            raise self.error
        return {}


def test_flush_keeps_what_can_be_retried_and_drops_what_cannot():
    ok = Refusing()
    sync = BaselineSync(ok, Counter())
    sync.queue(SESSION, "head_pose", {"yaw": 1})
    sync.queue(SESSION, "head_pose", {"yaw": 2})  # replaces the queued one
    sync.flush()
    assert [b["data"] for b in ok.bodies] == [{"yaw": 2}] and sync.pending == 0
    for status, kept in [(409, 0), (404, 0), (400, 0), (500, 1), (503, 1)]:
        control = Refusing(ControlError(status))
        sync = BaselineSync(control, Counter())
        sync.queue(SESSION, "placement_reference", {"png_base64": "x"}, accepted_at=7)
        sync.flush()
        assert sync.pending == kept, status
        assert control.bodies[0]["accepted_at"] == 7
    network = BaselineSync(Refusing(OSError("down")), Counter())
    network.queue(SESSION, "head_pose", {})
    network.flush()
    assert network.pending == 1 and network.counters["baseline.store_failures"] == 1
    closed = BaselineSync(Refusing(ExamClosed()), Counter())
    closed.queue(SESSION, "head_pose", {})
    with pytest.raises(ExamClosed):
        closed.flush()


def test_missing_lists_only_sessions_with_kinds_this_worker_lacks_and_forget_drops_ended_sessions():
    class Fetching:
        def get_baselines(self, session_id):
            return {"baselines": [{"kind": "head_pose", "data": {}}, {"kind": "bogus"}], "unreadable": ["identity_template"]}

    sync = BaselineSync(Fetching(), Counter())
    rows = [{"session_id": SESSION, "baselines": ["identity_template", "head_pose"]}, {"session_id": OTHER, "baselines": []},
            {"session_id": "x", "baselines": "nope"}]
    assert sync.missing(rows) == [SESSION]
    assert [r["kind"] for r in sync.fetch(SESSION)] == ["head_pose"]
    assert sync.missing(rows) == [], "fetched (even an unreadable row) is not fetched again"
    sync.queue(OTHER, "placement_reference", {})
    assert sync.missing([{"session_id": OTHER, "baselines": ["placement_reference"]}]) == [], "derived here: nothing to fetch"
    sync.forget({SESSION})
    assert sync.pending == 0 and not sync.held(OTHER, "placement_reference") and sync.held(SESSION, "head_pose")


# ---------------------------------------------------------------- restart


class FakeControlPlane:
    """The control plane's side of /worker/state and /worker/baselines, shared by worker processes."""

    def __init__(self):
        self.stored: dict[str, dict[str, dict]] = {}
        self.checks: list[dict] = []
        self.in_exam = False
        self.accepted_at = 0
        self.server_time = T0
        self.verdicts = []
        self.fetches = 0

    def state(self):
        return {"status": "OPEN", "server_time": self.server_time, "sessions": [{
            "session_id": SESSION, "in_exam": self.in_exam, "placement_accepted_at": self.accepted_at or None,
            "checks": self.checks, "baselines": sorted(self.stored.get(SESSION, {}))}]}

    def put_baseline(self, body):
        rows = self.stored.setdefault(body["session_id"], {})
        # One slot per kind, and one placement reference per phone camera (#115).
        slot = body["kind"] + (":front" if body.get("camera") == "front" else "")
        if body["kind"] == "placement_reference":
            if body["accepted_at"] != self.accepted_at:
                raise ControlError(409, "STALE")
            if rows.get(slot, {}).get("accepted_at") == body["accepted_at"]:
                raise ControlError(409, "CONFLICT")
        rows[slot] = dict(body)
        return {}

    def get_baselines(self, session_id):
        self.fetches += 1
        rows = [{**row, "camera": row.get("camera", "back")} if row["kind"] == "placement_reference" else row
                for row in self.stored.get(session_id, {}).values()]
        return {"session_id": session_id, "baselines": rows, "unreadable": []}

    def post_findings(self, findings):
        return {"results": []}

    def check_still(self, session_id, step):
        return b"jpeg"

    def post_check_result(self, session_id, step, verdict, reasons, detector_version, *, attempt, started_at):
        self.verdicts.append((step, verdict))
        return {}

    def check_code(self, session_id, code, observed_at):
        return {"valid": True, "stale": False}


def make_worker(control, monkeypatch, now):
    monkeypatch.setattr("ai_worker.service.now_ms", lambda: now["t"])
    return AiWorker(WorkerConfig(api="http://cp", token="t", exam_id="e"), control=control)


def phone_view():
    return PhoneView(SESSION, "TR_phone", ScreenCodeMonitor(SESSION, "TR_phone"), PlacementMonitor(SESSION, "TR_phone"))


def watch(worker, view, frame, start, seconds):
    out = []
    for i in range(seconds):
        out += worker.phone_sample(view, frame, start + i * 1000)
    return [(f.type, f.phase) for f in out]


def run_first_worker(control, monkeypatch, now):
    """Pre-exam checks and the first exam minutes on worker A: it derives and uploads all three baselines."""
    a = make_worker(control, monkeypatch, now)
    template = unit(9)

    def id_face(session_id, started_at, ended_at, still):
        a.tier1.templates.enroll(session_id, template)
        return IdVerdict("pass", ["id_match_ok"], 0.8)

    monkeypatch.setattr(a.tier1, "id_face", id_face)
    control.checks = [{"step": "id_face", "state": "in_progress", "attempt": 1, "started_at": T0, "ended_at": None},
                      {"step": "gaze_calibration", "state": "in_progress", "attempt": 1, "started_at": T0, "ended_at": None}]
    asyncio.run(a.refresh_state())
    from ai_worker.prechecks import Observation
    for i in range(6):
        a.prechecks.record(SESSION, "laptop:camera", Observation(T0 + 100 + i * 250, 1))
    for i, (yaw, pitch) in enumerate([(-6, -3), (0, -3), (6, -3), (-6, 0), (0, 0), (6, 0), (-6, 3), (0, 3), (6, 3)]):
        a.tier1.record_pose(SESSION, T0 + 100 + i * 300, Pose(yaw + 1.0, pitch - 2.0))
    now["t"] = control.server_time = T0 + 10_000
    control.checks = [{"step": "id_face", "state": "submitted", "attempt": 1, "started_at": T0, "ended_at": T0 + 5_000},
                      {"step": "gaze_calibration", "state": "passed", "attempt": 1, "started_at": T0, "ended_at": T0 + 5_000}]
    asyncio.run(a.refresh_state())
    assert control.verdicts == [("id_face", "pass")]
    assert set(control.stored[SESSION]) == {"identity_template", "head_pose"}, "derived baselines reach the control plane"
    # The exam starts: the first phone frame is the placement reference.
    control.in_exam, control.checks = True, []
    asyncio.run(a.refresh_state())
    view = phone_view()
    assert watch(a, view, textured(1), T0 + 20_000, 3) == []
    asyncio.run(a.refresh_state())
    assert set(control.stored[SESSION]) == {"identity_template", "head_pose", "placement_reference"}
    return a, template


def test_a_restarted_worker_recovers_template_pose_baseline_and_placement_reference(monkeypatch):
    control = FakeControlPlane()
    now = {"t": T0}
    a, template = run_first_worker(control, monkeypatch, now)
    pose = a.tier1.baselines[SESSION]
    # Worker A dies. Meanwhile the phone was moved. Worker B starts from nothing.
    b = make_worker(control, monkeypatch, now)
    assert SESSION not in b.tier1.templates and SESSION not in b.tier1.baselines
    asyncio.run(b.refresh_state())
    assert control.fetches == 1
    assert np.allclose(b.tier1.templates.get(SESSION), template, atol=1e-6), "identity re-checks continue against the enrolled template"
    assert b.tier1.baselines[SESSION] == pytest.approx(pose), "looking-away keeps the calibration baseline"
    assert b.placement_refs[(SESSION, "back")].accepted_at == 0
    assert b.counters["baseline.restored.placement_reference"] == 1
    asyncio.run(b.refresh_state())
    assert control.fetches == 1, "fetched once, not on every poll"
    view = phone_view()
    assert (PHONE_VIEW_CHANGED, "start") in watch(b, view, textured(2), T0 + 60_000, SUSTAIN_MS // 1000 + 3), \
        "the moved phone is flagged against the stored reference"
    assert b.counters["placement.reference_reused"] == 1
    # The same view after a phone reconnect on the same worker: still the stored reference.
    assert (PHONE_VIEW_CHANGED, "start") in watch(b, phone_view(), textured(2), T0 + 90_000, SUSTAIN_MS // 1000 + 3)


def test_without_the_stored_reference_a_restart_would_rebaseline_on_the_moved_phone(monkeypatch):
    control = FakeControlPlane()
    now = {"t": T0}
    run_first_worker(control, monkeypatch, now)
    control.stored[SESSION].pop("placement_reference")
    b = make_worker(control, monkeypatch, now)
    asyncio.run(b.refresh_state())
    assert watch(b, phone_view(), textured(2), T0 + 60_000, SUSTAIN_MS // 1000 + 3) == []


def test_an_accepted_new_placement_replaces_the_reference_and_is_stored(monkeypatch):
    control = FakeControlPlane()
    now = {"t": T0}
    run_first_worker(control, monkeypatch, now)
    control.accepted_at = T0 + 50_000
    b = make_worker(control, monkeypatch, now)
    asyncio.run(b.refresh_state())
    view = phone_view()
    view.placement.baseline_at = b.placements.get(SESSION, 0)
    assert watch(b, view, textured(2), T0 + 60_000, SUSTAIN_MS // 1000 + 3) == [], "the accepted view is the new reference"
    asyncio.run(b.refresh_state())
    stored = control.stored[SESSION]["placement_reference"]
    assert stored["accepted_at"] == T0 + 50_000
    assert b.baselines.pending == 0
    # Worker C after another restart uses that newer reference.
    c = make_worker(control, monkeypatch, now)
    asyncio.run(c.refresh_state())
    assert c.placement_refs[(SESSION, "back")].accepted_at == T0 + 50_000
    assert watch(c, phone_view(), textured(2), T0 + 90_000, SUSTAIN_MS // 1000 + 3) == []


def test_ended_sessions_and_closed_exams_leave_nothing_behind(monkeypatch):
    control = FakeControlPlane()
    now = {"t": T0}
    b_control = control
    run_first_worker(control, monkeypatch, now)
    b = make_worker(b_control, monkeypatch, now)
    asyncio.run(b.refresh_state())
    assert (SESSION, "back") in b.placement_refs
    b.apply_state({"status": "OPEN", "server_time": now["t"], "sessions": []})
    assert (SESSION, "back") not in b.placement_refs and SESSION not in b.tier1.templates and not b.baselines.held(SESSION, "head_pose")
    asyncio.run(b.refresh_state())
    b.apply_state({"status": "CLOSED", "sessions": []})
    assert b.placement_refs == {} and len(b.tier1.templates) == 0 and b.baselines.pending == 0


def test_tier1_off_still_restores_the_placement_reference(monkeypatch):
    control = FakeControlPlane()
    now = {"t": T0}
    run_first_worker(control, monkeypatch, now)
    monkeypatch.setattr("ai_worker.service.now_ms", lambda: now["t"])
    plain = AiWorker(WorkerConfig(api="http://cp", token="t", exam_id="e", tier1=False), control=control)
    asyncio.run(plain.refresh_state())
    assert plain.tier1 is None and (SESSION, "back") in plain.placement_refs
