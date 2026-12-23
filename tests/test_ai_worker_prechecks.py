"""Pre-exam check verification in the AI worker (#101): synthetic frames, fake control plane."""

from __future__ import annotations

import asyncio

import cv2
import numpy as np
import pytest

from ai_worker.control import ControlError, WorkerConfig
from ai_worker.prechecks import (
    CheckTracker, Observation, PanEstimator, ROOM_SCAN_MIN_DEG, coverage_deg, evaluate,
)
from ai_worker.service import AiWorker, PhoneView
from ai_worker.placement import PlacementMonitor
from ai_worker.screen_code import ScreenCodeMonitor

SESSION = "11111111-2222-4333-8444-555555555555"
T0 = 1_700_000_000_000


def panorama(width: int = 2400, height: int = 240, seed: int = 7) -> np.ndarray:
    """A 360-degree textured scene: smoothed noise plus random rectangles, horizontally periodic."""
    rng = np.random.default_rng(seed)
    noise = rng.integers(0, 255, (height // 4, width // 4), dtype=np.uint8)
    image = cv2.resize(noise, (width, height), interpolation=cv2.INTER_CUBIC)
    image = cv2.cvtColor(image, cv2.COLOR_GRAY2BGR)
    for _ in range(160):
        x, y = int(rng.integers(0, width)), int(rng.integers(0, height - 20))
        w, h = int(rng.integers(10, 60)), int(rng.integers(10, 60))
        color = tuple(int(c) for c in rng.integers(0, 255, 3))
        cv2.rectangle(image, (x, y), (min(width - 1, x + w), min(height - 1, y + h)), color, -1)
    return image


def pan_frames(degrees: float, step_deg: float = 6.0, hfov: float = 66.0, width: int = 2400):
    """Frames of a phone turning `degrees` across the panorama (the crop wraps around)."""
    scene = panorama(width)
    view = int(width * hfov / 360)
    step = width * step_deg / 360
    frames = []
    for i in range(int(degrees / step_deg) + 1):
        start = int(round(i * step))
        columns = np.arange(start, start + view) % width
        frames.append(np.ascontiguousarray(scene[:, columns]))
    return frames


def coverage_of(frames, interval_ms: int = 250) -> float:
    estimator = PanEstimator()
    observations = [Observation(T0 + i * interval_ms, 0, estimator.update(frame, T0 + i * interval_ms)) for i, frame in enumerate(frames)]
    return coverage_deg(observations)


def test_pan_estimator_measures_a_full_turn_from_a_synthetic_panorama():
    covered = coverage_of(pan_frames(360))
    assert covered >= ROOM_SCAN_MIN_DEG, covered
    assert covered <= 360
    assert coverage_of(pan_frames(360, step_deg=12)) >= ROOM_SCAN_MIN_DEG, "a fast turn still counts"
    still = pan_frames(0) * 30
    assert coverage_of(still) < 5, "a phone held still covers nothing"


def test_half_a_turn_is_insufficient_coverage():
    covered = coverage_of(pan_frames(180))
    assert 140 <= covered < ROOM_SCAN_MIN_DEG, covered


def test_back_and_forth_is_not_counted_twice_and_gaps_are_not_integrated():
    frames = pan_frames(120)
    covered = coverage_of(frames + frames[::-1] + frames)
    assert covered < 200, covered
    estimator = PanEstimator()
    assert estimator.update(frames[0], T0) is None
    assert estimator.update(frames[1], T0 + 5_000) is None, "frames seconds apart are not integrated"


def obs(faces, n=6, **kw):
    return [Observation(T0 + i * 250, faces, **kw) for i in range(n)]


def test_id_face_verdicts():
    assert evaluate("id_face", obs(1)) == ("pass", ["one_face"])
    assert evaluate("id_face", obs(2))[0] == "fail"
    assert evaluate("id_face", obs(0)) == ("fail", ["no_face"])
    assert evaluate("id_face", obs(1, n=2)) == ("review", ["too_few_frames"])
    assert evaluate("id_face", []) == ("review", ["no_frames"])
    assert evaluate("id_face", obs(1, n=3) + obs(0, n=4))[0] == "review"


def test_room_scan_verdicts():
    full = [Observation(T0 + i, 0, None if i == 0 else 6.0) for i in range(61)]
    assert evaluate("room_scan", full) == ("pass", ["coverage_deg:360"])
    half = full[:31]
    verdict, reasons = evaluate("room_scan", half)
    assert verdict == "fail" and "coverage_low" in reasons and "coverage_deg:180" in reasons
    crowded = [o._replace(faces=2) for o in full]
    assert "multiple_people" in evaluate("room_scan", crowded)[1]
    one_false_positive = [full[0]._replace(faces=2)] + full[1:]
    assert evaluate("room_scan", one_false_positive)[0] == "pass"


def test_room_scan_with_sparse_frames_is_reviewed_not_failed():
    """#131: low coverage from frames too sparse for a reliable pan estimate is 'review' (sparse_frames)."""
    dense = [Observation(T0 + i * 250, 0, None if i == 0 else 6.0) for i in range(31)]  # 7.5 s, 180 degrees
    assert evaluate("room_scan", dense)[0] == "fail"
    # The same window with the stream stalling: frames 2 s apart, so the pan between them is unmeasured.
    gaps = [Observation(T0 + i * 2000, 0, None) for i in range(5)] + [Observation(T0 + 8000 + i * 250, 0, 6.0) for i in range(1, 8)]
    verdict, reasons = evaluate("room_scan", gaps)
    assert verdict == "review" and "sparse_frames" in reasons and "coverage_low" not in reasons, reasons
    # Too few measured pans at all.
    few = [Observation(T0 + i * 250, 0, None if i % 3 else 6.0) for i in range(12)]
    assert evaluate("room_scan", few) == ("review", ["coverage_deg:24", "sparse_frames"])
    # A full turn passes however sparse: missed frames only ever hide panning.
    turn = [Observation(T0 + i * 1400, 0, None if i == 0 else 60.0) for i in range(7)] + [Observation(T0 + 30_000, 0, None)]
    assert evaluate("room_scan", turn)[0] == "pass"


def test_placement_needs_the_code_and_a_face_in_the_same_frame():
    assert evaluate("placement", [Observation(T0, 1, None, True)])[0] == "pass"
    assert evaluate("placement", [Observation(T0, 0, None, True), Observation(T0 + 1, 1, None, None)]) == ("review", ["not_in_same_frame"])
    assert evaluate("placement", [Observation(T0, 1, None, False)]) == ("fail", ["screen_code_mismatch"])
    assert evaluate("placement", [Observation(T0, 1, None, None)]) == ("fail", ["screen_code_not_seen"])


def test_tracker_converts_server_windows_and_evaluates_only_inside_them():
    tracker = CheckTracker()
    offset = 5_000  # the server clock is 5 s ahead of the worker's
    state = [{"session_id": SESSION, "checks": [{"step": "id_face", "state": "in_progress", "attempt": 1, "started_at": T0 + offset, "ended_at": None}]}]
    tracker.apply(state, server_time=T0 + 10_000 + offset, local_now=T0 + 10_000)
    assert tracker.watching(SESSION, "laptop:camera")
    assert not tracker.watching(SESSION, "phone:camera")
    tracker.record(SESSION, "laptop:camera", Observation(T0 - 1_000, 2))  # before the window
    for i in range(4):
        tracker.record(SESSION, "laptop:camera", Observation(T0 + 500 + i * 250, 1))
    assert tracker.due(T0 + 20_000) == [], "still open"
    state[0]["checks"][0].update(state="submitted", ended_at=T0 + 2_000 + offset)
    tracker.apply(state, server_time=T0 + 10_000 + offset, local_now=T0 + 10_000)
    assert tracker.due(T0 + 2_500) == [], "frames in flight may still arrive"
    [(window, inside)] = tracker.due(T0 + 4_000)
    assert window.step == "id_face" and len(inside) == 4
    assert evaluate(window.step, inside)[0] == "pass"
    tracker.mark_posted(window)
    assert tracker.due(T0 + 4_000) == []
    assert not tracker.watching(SESSION, "laptop:camera"), "evaluated windows stop the fast sampling"
    tracker.apply([], server_time=None, local_now=T0)
    assert tracker.posted == set()


# ---------------------------------------------------------------- service integration


class FakeControl:
    def __init__(self, valid_code="ABC234"):
        self.valid_code = valid_code
        self.verdicts = []
        self.bound = []
        self.refuse = None

    def post_findings(self, findings):
        return {"results": []}

    def check_code(self, session_id, code, at):
        return {"valid": code == self.valid_code, "stale": False}

    def post_check_result(self, session_id, step, verdict, reasons, detector_version, *, attempt, started_at):
        if self.refuse:
            raise ControlError(self.refuse, "CONFLICT")
        self.verdicts.append((session_id, step, verdict, reasons, detector_version))
        self.bound.append((attempt, started_at))
        return {"state": "passed"}


class FakeCounter:
    backend = "fake"

    def __init__(self, faces):
        self.faces = faces

    def count(self, frame):
        return self.faces, 0.9


def test_worker_samples_a_pre_exam_phone_track_only_inside_a_window_and_posts_a_verdict(monkeypatch):
    control = FakeControl()
    worker = AiWorker(WorkerConfig(api="http://cp", token="t", exam_id="e"), control=control)
    view = PhoneView(SESSION, "TR_phone", ScreenCodeMonitor(SESSION), PlacementMonitor(SESSION))
    view.faces = FakeCounter(1)
    frames = pan_frames(360)
    now = {"t": T0}
    monkeypatch.setattr("ai_worker.service.now_ms", lambda: now["t"])

    # No window: a pre-exam frame is ignored entirely.
    assert worker.phone_frame(view, frames[0], T0) == []
    assert worker.prechecks.observations == {}

    def state(check_state, ended=None):
        return {"status": "OPEN", "server_time": now["t"], "sessions": [{"session_id": SESSION, "in_exam": False,
                "checks": [{"step": "room_scan", "state": check_state, "attempt": 1, "started_at": T0, "ended_at": ended}]}]}
    worker.apply_state(state("in_progress"))
    assert worker.pre_exam
    for i, frame in enumerate(frames):
        assert worker.phone_frame(view, frame, T0 + 100 + i * 250) == [], "no findings before the exam"
    now["t"] = T0 + 100 + len(frames) * 250
    worker.apply_state(state("submitted", ended=now["t"]))
    now["t"] += 2_000
    asyncio.run(worker.post_checks())
    [(session, step, verdict, reasons, version)] = control.verdicts
    assert (session, step, verdict) == (SESSION, "room_scan", "pass"), reasons
    assert version.startswith("prechecks@")
    asyncio.run(worker.post_checks())
    assert len(control.verdicts) == 1, "posted once"


def test_insufficient_scan_fails_and_refused_verdicts_are_not_retried(monkeypatch):
    control = FakeControl()
    worker = AiWorker(WorkerConfig(api="http://cp", token="t", exam_id="e"), control=control)
    view = PhoneView(SESSION, "TR_phone", ScreenCodeMonitor(SESSION), PlacementMonitor(SESSION))
    view.faces = FakeCounter(0)
    now = {"t": T0}
    monkeypatch.setattr("ai_worker.service.now_ms", lambda: now["t"])
    state = {"status": "OPEN", "server_time": T0, "sessions": [{"session_id": SESSION, "in_exam": False,
             "checks": [{"step": "room_scan", "state": "in_progress", "attempt": 2, "started_at": T0, "ended_at": None}]}]}
    worker.apply_state(state)
    for i, frame in enumerate(pan_frames(150)):
        worker.phone_frame(view, frame, T0 + 100 + i * 250)
    now["t"] = T0 + 20_000
    state["server_time"] = now["t"]
    state["sessions"][0]["checks"][0].update(state="submitted", ended_at=T0 + 10_000)
    worker.apply_state(state)
    control.refuse = 409
    asyncio.run(worker.post_checks())
    assert worker.prechecks.due(now["t"]) == [], "a 409 is final"
    control.refuse = None
    worker.prechecks.posted.clear()
    asyncio.run(worker.post_checks())
    [(_, _, verdict, reasons, _)] = control.verdicts
    assert verdict == "fail" and "coverage_low" in reasons


def test_control_plane_sends_attempt_and_started_at_with_a_verdict():
    from ai_worker.control import ControlPlane

    class Reply:
        def __init__(self, status, body):
            self.status_code, self._body = status, body

        def json(self):
            return self._body

    class Http:
        headers: dict = {}
        sent: list = []

        def request(self, method, url, json=None, timeout=None, headers=None):
            if url.endswith("/worker/credential"):
                return Reply(201, {"credential": "c", "expires_in_s": 1800})
            self.sent.append((url, json))
            return Reply(200, {"state": "passed"})

    http = Http()
    control = ControlPlane(WorkerConfig(api="http://cp", token="boot", exam_id="e"), session=http)
    control.post_check_result(SESSION, "room_scan", "pass", ["coverage_deg:330"], "prechecks@1", attempt=2, started_at=T0)
    [(url, body)] = http.sent
    assert url.endswith("/worker/check-results")
    assert body["attempt"] == 2 and body["started_at"] == T0


def test_verdicts_name_the_attempt_and_the_server_window_start(monkeypatch):
    """#114: the control plane refuses (409) a verdict for another attempt; the worker sends the
    attempt and the window start exactly as the server reported it (server clock, not local)."""
    control = FakeControl()
    worker = AiWorker(WorkerConfig(api="http://cp", token="t", exam_id="e"), control=control)
    view = PhoneView(SESSION, "TR_phone", ScreenCodeMonitor(SESSION), PlacementMonitor(SESSION))
    view.faces = FakeCounter(0)
    offset = 7_321  # the server clock runs ahead of the worker's
    server_start = T0 + offset
    now = {"t": T0}
    monkeypatch.setattr("ai_worker.service.now_ms", lambda: now["t"])
    state = {"status": "OPEN", "server_time": T0 + offset, "sessions": [{"session_id": SESSION, "in_exam": False,
             "checks": [{"step": "room_scan", "state": "in_progress", "attempt": 2, "started_at": server_start, "ended_at": None}]}]}
    worker.apply_state(state)
    for i, frame in enumerate(pan_frames(90)):
        worker.phone_frame(view, frame, T0 + 100 + i * 250)
    now["t"] = T0 + 20_000
    state["server_time"] = now["t"] + offset
    state["sessions"][0]["checks"][0].update(state="submitted", ended_at=server_start + 10_000)
    worker.apply_state(state)
    asyncio.run(worker.post_checks())
    assert control.bound == [(2, server_start)]
    # A stale-attempt refusal is final: the verdict is not retried against the next attempt.
    state["sessions"][0]["checks"][0].update(attempt=3, started_at=server_start + 30_000, ended_at=server_start + 40_000)
    now["t"] = T0 + 60_000
    state["server_time"] = now["t"] + offset
    worker.apply_state(state)
    control.refuse = 409
    asyncio.run(worker.post_checks())
    assert worker.prechecks.due(now["t"]) == []


def test_placement_uses_the_screen_code_and_a_face_in_one_frame(monkeypatch):
    control = FakeControl()
    worker = AiWorker(WorkerConfig(api="http://cp", token="t", exam_id="e"), control=control)
    view = PhoneView(SESSION, "TR_phone", ScreenCodeMonitor(SESSION), PlacementMonitor(SESSION))
    view.faces = FakeCounter(1)
    monkeypatch.setattr(view.reader, "read", lambda frame: "ABC234")
    now = {"t": T0}
    monkeypatch.setattr("ai_worker.service.now_ms", lambda: now["t"])
    state = {"status": "OPEN", "server_time": T0, "sessions": [{"session_id": SESSION, "in_exam": False,
             "checks": [{"step": "placement", "state": "in_progress", "attempt": 1, "started_at": T0, "ended_at": None}]}]}
    worker.apply_state(state)
    frame = np.full((240, 320, 3), 128, np.uint8)
    worker.phone_frame(view, frame, T0 + 500)
    now["t"] = T0 + 5_000
    state["server_time"] = now["t"]
    state["sessions"][0]["checks"][0].update(state="submitted", ended_at=T0 + 1_000)
    worker.apply_state(state)
    asyncio.run(worker.post_checks())
    assert control.verdicts[0][1:3] == ("placement", "pass")


def test_laptop_faces_feed_id_face_without_findings_before_the_exam():
    worker = AiWorker(WorkerConfig(api="http://cp", token="t", exam_id="e"), control=FakeControl())
    worker.prechecks.apply([{"session_id": SESSION, "checks": [{"step": "id_face", "state": "in_progress", "attempt": 1, "started_at": T0}]}], T0, T0)
    assert worker.prechecks.watching(SESSION, "laptop:camera")
    assert not worker.authorized(SESSION)


def test_the_real_face_counter_counts_the_synthetic_face_once():
    from ai_worker.faces import FaceCounter
    from tests.synthetic_face import face_frame
    count, _ = FaceCounter().count(face_frame())
    assert count == 1
    assert FaceCounter().count(np.full((480, 640, 3), 110, np.uint8))[0] == 0
