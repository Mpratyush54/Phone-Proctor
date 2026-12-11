"""Issue #118 (worker side): pre-check media evidence, screen-code freshness, identity re-check triggers.

* gaze_calibration and voice_sample are worker-verified: they pass only with media evidence
  (head movement with a face for gaze, speech on the laptop mic for voice), else ``review``,
  never ``fail``. The gaze window still feeds the Tier 1 head-pose baseline.
* The screen code is valid for its 6 s window plus 2 s of skew; a cached "valid" answer never
  outlives that, and the desktop app refreshes the code at the window boundary.
* Identity: the first re-check miss opens IDENTITY_MISMATCH (review), a repeat miss confirms it,
  a miss is re-checked within 30-60 s, and a face reappearing or the face count changing makes a
  re-check due at once (the 4 s seat-swap red-team repro).
"""

from __future__ import annotations

import asyncio
import json
import random
import re
import types

import numpy as np
import pytest

from ai_worker.control import WorkerConfig
from ai_worker.findings import IDENTITY_MISMATCH
from ai_worker.headpose import Pose
from ai_worker.identity import COSINE_THRESHOLD, IdentityMonitor, normalise
from ai_worker.prechecks import WORKER_STEPS, CheckTracker, Observation, evaluate, evaluate_gaze
from ai_worker.screen_code import SCREEN_CODE_SKEW_MS, SCREEN_CODE_WINDOW_MS, Check, cache_fresh, valid_cache_until
from ai_worker.service import AiWorker, LaptopView
from ai_worker.tier1 import Tier1Config, Tier1Runtime, TrackTier1
from ai_worker.vad import VoiceSampler

SESSION = "11111111-2222-4333-8444-555555555555"
T0 = 1_700_000_000_000
DETAIL_KEY = re.compile(r"^[a-z_]{1,32}$")

NINE = [(-6, -3), (0, -3), (6, -3), (-6, 0), (0, 0), (6, 0), (-6, 3), (0, 3), (6, 3)]


def poses(points):
    return [Pose(float(y), float(p)) for y, p in points]


def faces(n, count=1, start=T0, step=500):
    return [Observation(start + i * step, count) for i in range(n)]


# ---------------------------------------------------------------- gaze_calibration verdict

def test_gaze_calibration_is_a_worker_step_and_passes_only_with_a_face_and_head_movement():
    assert "gaze_calibration" in WORKER_STEPS and "voice_sample" in WORKER_STEPS
    verdict, reasons = evaluate_gaze(faces(16), poses(NINE))
    assert verdict == "pass" and "head_movement" in reasons
    assert "pose_samples:9" in reasons and any(r.startswith("pose_std:") for r in reasons)


@pytest.mark.parametrize("observations, pose_rows, reason", [
    # A printed photo or a frozen frame: a face, but the head never moves.
    (faces(16), poses([(1.0, -2.0)] * 9), "no_head_movement"),
    (faces(16), poses([(1.0 + 0.3 * (i % 2), -2.0) for i in range(9)]), "no_head_movement"),
    # Nobody in front of the webcam.
    (faces(16, count=0), poses(NINE), "no_face"),
    ([], poses(NINE), "no_face"),
    (faces(4) + faces(12, count=0, start=T0 + 4000), poses(NINE), "no_face"),
    # Tier 1 saw too little, or is off (models missing).
    (faces(16), poses(NINE[:3]), "too_few_pose_samples"),
    (faces(16), None, "pose_unavailable"),
])
def test_gaze_calibration_without_evidence_goes_to_review_never_fail(observations, pose_rows, reason):
    verdict, reasons = evaluate_gaze(observations, pose_rows)
    assert verdict == "review" and reason in reasons, reasons
    assert all(re.match(r"^[a-z0-9_.:-]{1,64}$", r) for r in reasons)


# ---------------------------------------------------------------- voice_sample verdict

def speech(n_frames, start=T0, speaking=True):
    return [Observation(start + i * 30, 0, speech_ms=30 if speaking else 0) for i in range(n_frames)]


def test_voice_sample_passes_with_a_second_of_speech_in_the_window():
    verdict, reasons = evaluate("voice_sample", speech(40) + speech(60, T0 + 1200, speaking=False))
    assert verdict == "pass" and reasons[0] == "speech_present" and "speech_ms:1200" in reasons


@pytest.mark.parametrize("observations, reason", [
    (speech(100, speaking=False), "no_speech"),
    (speech(20) + speech(80, T0 + 600, speaking=False), "no_speech"),  # 0.6 s: too little
    ([], "no_audio"),
])
def test_voice_sample_without_speech_goes_to_review_never_fail(observations, reason):
    verdict, reasons = evaluate("voice_sample", observations)
    assert verdict == "review" and reason in reasons


def tone(seconds, amplitude=0.3, freq=220.0, rate=16_000):
    t = np.arange(int(seconds * rate)) / rate
    return (amplitude * np.sin(2 * np.pi * freq * t) * 32767).astype(np.int16)


def speechlike(seconds, amplitude=0.3, f0=160.0, rate=16_000):
    """A voiced signal with syllables (4 Hz level changes): the VAD needs the variation (#119)."""
    t = np.arange(int(seconds * rate)) / rate
    voice = sum(np.sin(2 * np.pi * f0 * k * t) / k for k in range(1, 12))
    envelope = 0.6 + 0.4 * np.sin(2 * np.pi * 4 * t)
    return (amplitude * voice * envelope / 2 * 32767).clip(-32768, 32767).astype(np.int16)


def test_voice_sampler_turns_mic_audio_into_30_ms_speech_observations():
    sampler = VoiceSampler(16_000)
    rows = sampler.feed(T0, tone(0.5, amplitude=0.0)) + sampler.feed(T0 + 500, speechlike(2.0))
    assert all(r.speech_ms in (0, 30) for r in rows)
    assert sum(r.speech_ms for r in rows) >= 1200, "a spoken (voiced) stretch is speech"
    assert sum(r.speech_ms for r in rows if r.at < T0 + 480) == 0, "silence is not"
    assert rows[1].at - rows[0].at == 30
    hum = VoiceSampler(16_000).feed(T0, tone(2.0))
    assert sum(r.speech_ms for r in hum) == 0, "a steady tone (hum) is not a voice (#119)"


# ---------------------------------------------------------------- worker flow


class FakeControl:
    def __init__(self):
        self.verdicts = []

    def post_findings(self, findings):
        return {"results": []}

    def check_still(self, session_id, step):
        return None

    def post_check_result(self, session_id, step, verdict, reasons, detector_version, *, attempt, started_at):
        self.verdicts.append((step, verdict, reasons, attempt, started_at))
        return {"state": "x"}


def worker_with(monkeypatch, checks):
    control = FakeControl()
    worker = AiWorker(WorkerConfig(api="http://cp", token="t", exam_id="e"), control=control)
    now = {"t": T0}
    monkeypatch.setattr("ai_worker.service.now_ms", lambda: now["t"])
    state = {"status": "OPEN", "server_time": T0, "sessions": [{"session_id": SESSION, "in_exam": False, "checks": checks}]}
    worker.apply_state(state)
    return worker, control, now, state


def test_worker_posts_a_gaze_verdict_and_still_derives_the_head_pose_baseline(monkeypatch):
    window = {"step": "gaze_calibration", "state": "in_progress", "attempt": 2, "started_at": T0, "ended_at": None}
    worker, control, now, state = worker_with(monkeypatch, [window])
    assert worker.prechecks.watching(SESSION, "laptop:camera")
    for i, (yaw, pitch) in enumerate(NINE):
        worker.prechecks.record(SESSION, "laptop:camera", Observation(T0 + 100 + i * 900, 1))
        worker.tier1.record_pose(SESSION, T0 + 100 + i * 900, Pose(yaw + 1.0, pitch - 2.0))
    now["t"] = state["server_time"] = T0 + 12_000
    window.update(state="submitted", ended_at=T0 + 9_000)
    worker.apply_state(state)
    asyncio.run(worker.post_checks())
    assert [(s, v, a, st) for s, v, _r, a, st in control.verdicts] == [("gaze_calibration", "pass", 2, T0)]
    assert SESSION in worker.tier1.baselines, "the calibration window still gives Tier 1 its baseline"
    asyncio.run(worker.post_checks())
    assert len(control.verdicts) == 1, "posted once"
    # The server passed it; it stays listed until the exam starts: no second verdict, no rewatching.
    window.update(state="passed")
    worker.apply_state(state)
    asyncio.run(worker.post_checks())
    assert len(control.verdicts) == 1 and not worker.prechecks.watching(SESSION, "laptop:camera")
    # Staff approved it without a worker verdict: decided, so the camera is not sampled for it.
    other, _control, _now, _state = worker_with(monkeypatch, [dict(window, attempt=3)])
    assert not other.prechecks.watching(SESSION, "laptop:camera") and not other.prechecks.open_steps(SESSION, "laptop:camera")


def test_a_frozen_face_gets_review_but_calibration_still_runs(monkeypatch):
    window = {"step": "gaze_calibration", "state": "submitted", "attempt": 1, "started_at": T0, "ended_at": T0 + 9_000}
    worker, control, now, state = worker_with(monkeypatch, [window])
    for i in range(9):
        worker.prechecks.record(SESSION, "laptop:camera", Observation(T0 + 100 + i * 900, 1))
        worker.tier1.record_pose(SESSION, T0 + 100 + i * 900, Pose(1.0, -2.0))
    now["t"] = T0 + 12_000
    asyncio.run(worker.post_checks())
    [(step, verdict, reasons, _a, _s)] = control.verdicts
    assert (step, verdict) == ("gaze_calibration", "review") and "no_head_movement" in reasons
    assert SESSION in worker.tier1.baselines


def test_gaze_without_tier1_is_review_pose_unavailable(monkeypatch):
    window = {"step": "gaze_calibration", "state": "submitted", "attempt": 1, "started_at": T0, "ended_at": T0 + 9_000}
    worker, control, now, state = worker_with(monkeypatch, [window])
    worker.tier1 = None
    for i in range(9):
        worker.prechecks.record(SESSION, "laptop:camera", Observation(T0 + 100 + i * 900, 1))
    now["t"] = T0 + 12_000
    asyncio.run(worker.post_checks())
    assert [(s, v) for s, v, *_ in control.verdicts] == [("gaze_calibration", "review")]
    assert "pose_unavailable" in control.verdicts[0][2]


def test_voice_sample_is_heard_before_the_exam_and_verified(monkeypatch):
    window = {"step": "voice_sample", "state": "in_progress", "attempt": 1, "started_at": T0, "ended_at": None}
    worker, control, now, state = worker_with(monkeypatch, [window])
    assert not worker.authorized(SESSION), "pre-exam: findings are off, but the check listens"
    assert worker.prechecks.watching(SESSION, "laptop:microphone")
    sampler = VoiceSampler(16_000)
    worker.voice_check_sample(SESSION, sampler, T0 + 200, speechlike(2.0))
    now["t"] = state["server_time"] = T0 + 6_000
    window.update(state="submitted", ended_at=T0 + 4_000)
    worker.apply_state(state)
    asyncio.run(worker.post_checks())
    [(step, verdict, reasons, _a, _s)] = control.verdicts
    assert (step, verdict) == ("voice_sample", "pass") and "speech_present" in reasons


def test_silent_mic_voice_sample_is_review_and_nothing_is_recorded_without_a_window(monkeypatch):
    worker, control, now, state = worker_with(monkeypatch, [])
    sampler = VoiceSampler(16_000)
    worker.voice_check_sample(SESSION, sampler, T0, tone(1.0))
    assert not worker.prechecks.observations.get((SESSION, "laptop:microphone")), "no window: the mic is not analysed"
    window = {"step": "voice_sample", "state": "in_progress", "attempt": 1, "started_at": T0 + 1_000, "ended_at": None}
    state["sessions"][0]["checks"] = [window]
    worker.apply_state(state)
    worker.voice_check_sample(SESSION, sampler, T0 + 1_100, tone(3.0, amplitude=0.0))
    now["t"] = state["server_time"] = T0 + 8_000
    window.update(state="submitted", ended_at=T0 + 4_500)
    worker.apply_state(state)
    asyncio.run(worker.post_checks())
    assert [(s, v) for s, v, *_ in control.verdicts] == [("voice_sample", "review")]
    assert "no_speech" in control.verdicts[0][2]


def test_calibration_and_verdict_do_not_suppress_each_other():
    tracker = CheckTracker()
    tracker.apply([{"session_id": SESSION, "checks": [
        {"step": "gaze_calibration", "state": "submitted", "attempt": 1, "started_at": T0, "ended_at": T0 + 9_000}]}], T0, T0)
    [cal] = tracker.calibrations_due(T0 + 20_000)
    tracker.mark_calibrated(cal)
    assert tracker.calibrations_due(T0 + 20_000) == []
    [(window, _)] = tracker.due(T0 + 20_000)
    assert window.step == "gaze_calibration", "calibrating does not count as the verdict"
    tracker.mark_posted(window)
    assert tracker.due(T0 + 20_000) == []


# ---------------------------------------------------------------- screen code freshness

def test_screen_code_window_matches_the_server():
    assert (SCREEN_CODE_WINDOW_MS, SCREEN_CODE_SKEW_MS) == (6_000, 2_000)


def test_a_valid_cache_never_outlives_the_codes_window_plus_skew():
    w = T0 - T0 % 6_000
    assert valid_cache_until(w + 3_000) == w + 6_000 + 2_000
    # Within the skew after a boundary the code may be last window's: the cache does not extend it.
    assert valid_cache_until(w + 1_000) == w + 2_000
    for at in range(w, w + 12_000, 250):
        assert valid_cache_until(at) <= (at // 6_000 + 1) * 6_000 + 2_000
    valid = Check(True)
    assert cache_fresh(w + 3_000, valid, w + 7_900, 6_000)
    assert not cache_fresh(w + 3_000, valid, w + 8_000, 6_000)
    assert not cache_fresh(w + 1_000, valid, w + 2_500, 6_000), "a code valid only by skew is re-asked"
    wrong = Check(False, True)
    assert cache_fresh(w + 3_000, wrong, w + 8_500, 6_000) and not cache_fresh(w + 3_000, wrong, w + 9_000, 6_000)


class CodeControl:
    def __init__(self):
        self.calls = []

    def post_findings(self, findings):
        return {"results": []}

    def check_code(self, session_id, code, at):
        self.calls.append(at)
        return {"valid": True, "stale": False}


def test_worker_reasks_the_server_once_a_cached_code_could_have_expired(monkeypatch):
    from ai_worker.placement import PlacementMonitor
    from ai_worker.screen_code import ScreenCodeMonitor
    from ai_worker.service import PhoneView
    control = CodeControl()
    worker = AiWorker(WorkerConfig(api="http://cp", token="t", exam_id="e"), control=control)
    view = PhoneView(SESSION, "TR", ScreenCodeMonitor(SESSION, "TR"), PlacementMonitor(SESSION, "TR"))
    view.reader = types.SimpleNamespace(read=lambda frame: "ABCDEF", badge=None)
    monkeypatch.setattr(worker, "take_reference", lambda view, frame, *badge: None)
    view.placement.needs_reference = True
    frame = np.zeros((120, 160, 3), np.uint8)
    w = T0 - T0 % 6_000 + 60_000
    worker.phone_sample(view, frame, w + 3_000)
    worker.phone_sample(view, frame, w + 5_000)
    assert len(control.calls) == 1, "same window: cached"
    worker.phone_sample(view, frame, w + 8_500)
    assert len(control.calls) == 2, "a relayed old code cannot ride the cache into the next window"


# ---------------------------------------------------------------- desktop app refreshes at the boundary

def test_desktop_screen_code_poll_follows_valid_until():
    from agent.desktop_client import SCREEN_CODE_POLL_S, next_screen_code_poll
    assert next_screen_code_poll({"code": "A", "valid_until": 10_600, "server_time": 10_000}) == pytest.approx(0.85)
    assert next_screen_code_poll({"code": "A", "valid_until": 10_100, "server_time": 10_000}) == 0.5
    assert next_screen_code_poll({"code": "A", "valid_until": 99_000, "server_time": 10_000}) == SCREEN_CODE_POLL_S
    assert next_screen_code_poll({"code": "A"}) == SCREEN_CODE_POLL_S
    assert next_screen_code_poll(None) == SCREEN_CODE_POLL_S


def test_desktop_poll_loop_waits_until_the_window_ends():
    import threading
    from agent.desktop_client import SCREEN_CODE_POLL_S, DesktopWindow

    class Stop:
        def __init__(self):
            self.waits = []

        def is_set(self):
            return len(self.waits) >= 2

        def wait(self, delay):
            self.waits.append(delay)
    wanted = threading.Event()
    wanted.set()
    emitted = []
    fake = types.SimpleNamespace(screen_code_wanted=wanted, cancel=threading.Event(),
                                 screen_code_changed=types.SimpleNamespace(emit=emitted.append))
    bodies = iter([{"code": "ABC234", "valid_until": 5_900, "server_time": 5_000}])

    def fetch():
        body = next(bodies, None)
        if body is None:
            raise OSError("offline")
        return body
    stop = Stop()
    DesktopWindow.poll_screen_code(fake, {}, None, stop, fetch)
    assert emitted == ["ABC234", ""]
    assert stop.waits == [pytest.approx(1.15), SCREEN_CODE_POLL_S], "next fetch at the boundary; errors fall back"


# ---------------------------------------------------------------- identity re-checks

def test_first_identity_miss_opens_a_review_item_and_a_repeat_confirms_it():
    monitor = IdentityMonitor(SESSION, "TR_cam", rng=random.Random(1), version="0.1.0+sface-2021dec")
    assert monitor.due(T0) is False
    [first] = monitor.observe(T0 + 1, 0.1)
    assert (first.type, first.phase, first.started_at) == (IDENTITY_MISMATCH, "start", T0 + 1)
    assert first.details == {"rechecks": 1, "confirmed": 0, "similarity": 0.1}
    assert first.confidence <= 0.75
    assert 30_000 <= monitor.next_at - (T0 + 1) <= 60_000, "a miss is re-checked within a minute"
    [confirm] = monitor.observe(T0 + 40_000, 0.05)
    assert (confirm.phase, confirm.episode_id, confirm.started_at) == ("start", first.episode_id, T0 + 1)
    assert confirm.finding_id != first.finding_id and confirm.confidence > first.confidence
    assert confirm.details["confirmed"] == 1 and confirm.details["rechecks"] == 2
    assert all(DETAIL_KEY.match(k) for k in confirm.details)
    json.dumps(confirm.to_json())
    assert monitor.observe(T0 + 80_000, 0.1) == [], "already confirmed"
    assert 30_000 <= monitor.next_at - (T0 + 80_000) <= 60_000
    [end] = monitor.observe(T0 + 120_000, 0.8)
    assert end.phase == "end" and end.episode_id == first.episode_id
    assert 600_000 <= monitor.next_at - (T0 + 120_000) <= 1_200_000, "after a match: the random schedule again"


def test_a_single_miss_followed_by_a_match_ends_the_review_episode():
    monitor = IdentityMonitor(SESSION, "TR_cam", rng=random.Random(2))
    [start] = monitor.observe(T0, COSINE_THRESHOLD - 0.01)
    [end] = monitor.observe(T0 + 45_000, 0.9)
    assert end.episode_id == start.episode_id and end.phase == "end"


def test_face_reappearing_or_face_count_change_makes_identity_due_at_once():
    monitor = IdentityMonitor(SESSION, rng=random.Random(3))
    monitor.observe(T0, 0.9)  # a match: next check 10-20 min away
    assert not monitor.due(T0 + 1_000)
    monitor.trigger(T0 + 30_000)
    assert monitor.due(T0 + 30_000)
    runtime = Tier1Runtime(Tier1Config(audit_rate=0.0))
    t = TrackTier1(runtime, SESSION, "TR_cam", "laptop:camera")
    t.identity.observe(T0, 0.9)
    for at, count in [(T0 + 1_000, 1), (T0 + 2_000, 1)]:
        t.note_faces(at, count)
    assert not t.identity.due(T0 + 2_000), "a steady single face triggers nothing"
    t.note_faces(T0 + 3_000, 0)
    t.note_faces(T0 + 60_000, 1)
    assert t.identity.due(T0 + 60_000), "a face back after absence is re-checked at once"
    t.identity.observe(T0 + 60_000, 0.9)
    t.note_faces(T0 + 120_000, 2)
    assert t.identity.due(T0 + 120_000), "a face-count change is re-checked at once"


class FakeAnalyzer:
    version = "0.1.0+sface-2021dec"
    pose_version = "0.1.0+yunet-2023mar-pnp"
    can_embed = True

    def __init__(self, embedding):
        self.embedding = embedding
        self.present = True

    def faces(self, frame):
        return [np.array([200, 100, 200, 240, *([0.0] * 10), 0.95], np.float32)] if self.present else []

    def embed(self, frame, face_row):
        return self.embedding


def unit(seed):
    return normalise(np.random.default_rng(seed).normal(size=128))


def test_red_team_four_second_seat_swap_is_caught_by_the_next_identity_check():
    """scratchpad redteam/sc.py: 10 s of the candidate, a 4 s absence, then someone else sits down."""
    clock = types.SimpleNamespace(t=1000.0)
    runtime = Tier1Runtime(Tier1Config(audit_rate=0.0, fps_budget=100, track_fps=100), clock=lambda: clock.t)
    runtime.templates.enroll(SESSION, unit(1))
    analyzer = FakeAnalyzer(unit(1))
    t = TrackTier1(runtime, SESSION, "TR_cam", "laptop:camera")
    t._loaded = {"objects", "faces"}
    t._detector, t._analyzer = None, analyzer
    findings = []
    frame = np.zeros((480, 640, 3), np.uint8)
    for i, n in enumerate([1] * 10 + [0] * 4 + [1] * 10):
        at = T0 + i * 1000
        clock.t += 1
        if i == 14:
            analyzer.embedding = unit(2)  # a different person
        analyzer.present = bool(n)
        if t.wanted(True, set(), at):
            findings += t.frame(frame, at, authorized=True, steps=set())[0]
        t.note_faces(at, n)
    starts = [f for f in findings if f.type == IDENTITY_MISMATCH and f.phase == "start"]
    assert starts and starts[0].started_at <= T0 + 16_000, "flagged within seconds of the swap"


def test_service_feeds_tier0_face_counts_to_the_identity_trigger(monkeypatch):
    worker = AiWorker(WorkerConfig(api="http://cp", token="t", exam_id="e"), control=FakeControl())
    seen = []
    tier1 = types.SimpleNamespace(frame=lambda frame, at, authorized, steps: ([], None),
                                  note_faces=lambda at, count: seen.append((at, count)),
                                  tier0=lambda frame, at, rows, authorized: [])
    counter = types.SimpleNamespace(count=lambda frame: (0, 0.0))
    view = LaptopView(SESSION, "TR", types.SimpleNamespace(observe=lambda *a: []), counter, tier1)
    worker.in_exam = {SESSION}
    worker.laptop_frame(view, np.zeros((10, 10, 3), np.uint8), T0)
    assert seen == [(T0, 0)]
