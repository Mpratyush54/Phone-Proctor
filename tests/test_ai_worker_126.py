"""Regression tests for the AI worker findings of #126 (Python judge, round 2).

VAD episodes that backdated and overlapped, a phone glance taken for a stalled camera, an ID
card's photo taken for a second person, a seat swap left unchecked, a pose budget too small for
gaze calibration, outbox fsyncs on the event loop, and room-view findings without a still.
Audio is synthetic (harmonics with a syllable envelope); faces are injected rows.
"""
from __future__ import annotations

import asyncio
import random
import threading
import time
import types

import numpy as np

from ai_worker import service, vad
from ai_worker.control import Outbox, OutboxStore, WorkerConfig
from ai_worker.findings import Finding
from ai_worker.headpose import MIN_BASELINE_SAMPLES, Pose
from ai_worker.identity import IdentityMonitor
from ai_worker.objects import ObjectMonitor
from ai_worker.prechecks import Observation, evaluate
from ai_worker.service import AiWorker
from ai_worker.stall import MUTE_GRACE_MS, StallMonitor
from ai_worker.stills import StillSink
from ai_worker.tier1 import (BASELINE_RETRY_MS, BASELINE_RETRY_SAMPLES, CALIBRATION_EXTEND_MS, POOL_POSE, Tier1Config, Tier1Runtime,
                             Tier1Scheduler, TrackTier1)
from ai_worker.vad import MAX_EPISODE_MS, SpeechMonitor

S = "11111111-1111-1111-1111-111111111111"
T0 = 1_700_000_000_000
RATE = 16_000


def _no_overlap(findings):
    """(start, end) of every closed episode, in order; asserts none starts before the previous ended."""
    episodes = [(f.started_at, f.ended_at) for f in findings if f.phase == "end"]
    for (s0, e0), (s1, e1) in zip(episodes, episodes[1:]):
        assert s1 >= e0, f"episode {s1}-{e1} starts before the previous one ended ({s0}-{e0})"
    return episodes


# ---------------------------------------------------------------- 1. voice activity


def test_after_a_cap_the_next_episode_starts_at_the_cap_boundary(monkeypatch):
    def always(self, samples):
        self.candidate = True
        return True
    monkeypatch.setattr(vad.VoiceActivity, "is_speech", always)
    monitor = SpeechMonitor(S, track_sid="T")
    out = []
    for at in range(0, 2 * MAX_EPISODE_MS + 60_000, 30):
        out += monitor.feed(at, np.zeros(480, dtype=np.int16))
    episodes = _no_overlap(out)
    starts = [f for f in out if f.phase == "start"]
    assert len(starts) == 3 and len(episodes) == 2, [(f.phase, f.started_at) for f in out]
    assert starts[1].started_at == episodes[0][1] == MAX_EPISODE_MS, "continues at the cap boundary, not backdated to 0"
    assert starts[2].started_at == episodes[1][1]
    assert len(out) == 5, "no storm of re-opened episodes after the cap"


def test_a_new_episode_never_reaches_back_into_the_previous_one(monkeypatch):
    # Speech for 3 s, then 2 s of non-speech frames that are still candidates (loud but unvaried):
    # the run of candidates never breaks, which used to backdate every episode to the first one.
    frame = {"i": 0}

    def bursts(self, samples):
        i = frame["i"]
        frame["i"] += 1
        self.candidate = True
        return i % 166 < 100
    monkeypatch.setattr(vad.VoiceActivity, "is_speech", bursts)
    monitor = SpeechMonitor(S, track_sid="T")
    out = []
    for at in range(0, 60_000, 30):
        out += monitor.feed(at, np.zeros(480, dtype=np.int16))
    episodes = _no_overlap(out)  # used to start every episode at 0
    assert len(episodes) >= 10
    gaps = [s1 - e0 for (_s0, e0), (s1, _e1) in zip(episodes, episodes[1:])]
    assert min(gaps) >= vad.HANGOVER_FRAMES * vad.FRAME_MS, f"an episode reaches back across the pause before it: {gaps}"
    total = sum(e - s for s, e in episodes)
    assert total <= 60_000, f"{total} ms of episodes in 60 s of audio"


def _conversation(seconds, amplitude, seed=7):
    """Synthetic speech: syllables 150-300 ms, words of 1-3, pauses between words and phrases."""
    rng = np.random.default_rng(seed)
    n = int(seconds * RATE)
    env = np.zeros(n)
    i = words = 0
    while i < n:
        for _ in range(rng.integers(1, 4)):
            length, ramp = int(rng.uniform(.15, .3) * RATE), int(.025 * RATE)
            seg = np.ones(length) * rng.uniform(.6, 1)
            seg[:ramp] *= np.linspace(0, 1, ramp)
            seg[-ramp:] *= np.linspace(1, 0, ramp)
            seg *= np.interp(np.arange(length), [0, length // 2, length - 1], [0.7, 1, 0.6])
            env[i:i + length] = seg[:max(0, min(length, n - i))]
            i += length + int(rng.uniform(.02, .06) * RATE)
        i += int(rng.uniform(.08, .2) * RATE)
        words += 1
        if words % 8 == 0:
            i += int(rng.uniform(.4, .8) * RATE)
    t = np.arange(n) / RATE
    phase = 2 * np.pi * np.cumsum(120 + 20 * np.sin(2 * np.pi * 0.7 * t)) / RATE
    voice = sum(np.sin(k * phase) / k for k in range(1, 25))
    room = rng.standard_normal(n) * 0.0015
    return amplitude * voice / np.max(np.abs(voice)) * env + room


def test_conversational_speech_yields_episodes_that_add_up_to_the_speech():
    audio = _conversation(60, 0.05)
    monitor = SpeechMonitor(S, RATE, "TR_mic")
    out = []
    step = RATE * 20 // 1000
    for i in range(0, len(audio), step):
        out += monitor.feed(T0 + i * 1000 // RATE, (np.clip(audio[i:i + step], -1, 1) * 32767).astype(np.int16))
    out += monitor.close(T0 + 60_000)
    episodes = _no_overlap(out)
    total = sum(e - s for s, e in episodes)
    assert episodes and 30_000 <= total <= 60_000, f"{total} ms of episodes in 60 s of conversation"


# ---------------------------------------------------------------- 2. stalled tracks


def test_a_phone_glance_mute_is_not_a_stall():
    monitor = StallMonitor(S, "TR", "phone:camera")
    out = []
    t = T0
    for _glance in range(10):  # a glance every 60 s, the back camera muted 4 s each time
        for second in range(60):
            muted = 56 <= second < 60
            if not muted:
                monitor.frame(t)
            out += monitor.tick(t, True, muted)
            t += 1000
    assert not [f for f in out if f.phase == "start"]


def test_a_permanently_muted_desk_camera_still_stalls_from_the_mute():
    monitor = StallMonitor(S, "TR", "phone:camera")
    monitor.tick(T0, True, False)
    monitor.frame(T0)
    out = []
    for second in range(1, 30):
        out += monitor.tick(T0 + second * 1000, True, True)
    [start] = [f for f in out if f.phase == "start"]
    assert start.details == {"reason": "muted"} and start.started_at == T0 + 1000
    assert start.evidence[0].end - start.started_at == MUTE_GRACE_MS


# ---------------------------------------------------------------- 3. id_face


def _row(x, y, w, h, score=0.9):
    return np.array([x, y, w, h] + [0.0] * 10 + [score], np.float32)


class _Analyzer:
    version = "0.1.0+sface"
    pose_version = "0.1.0+pnp"
    can_embed = True

    def __init__(self, faces, embeddings=None):
        self._faces = faces
        self._embeddings = embeddings or {}

    def faces(self, frame):
        return list(self._faces)

    def embed(self, frame, row):
        return self._embeddings.get(int(row[0]), np.ones(128, np.float32))


class _Detector:
    version = "0.1.0+fake"

    def detect(self, frame):
        return []


class _Clock:
    t = 1000.0

    def __call__(self):
        return self.t


def _laptop(runtime, faces=(), embeddings=None):
    track = TrackTier1(runtime, S, "TR_cam", "laptop:camera")
    track._loaded = {"objects", "faces"}
    track._detector = _Detector()
    track.objects = ObjectMonitor(S, "TR_cam", "laptop:camera", track._detector.version)
    track._analyzer = _Analyzer(faces, embeddings)
    return track


def test_a_smaller_second_face_without_a_card_is_review_never_fail():
    unverified = [Observation(T0 + i * 500, 1, unverified=1) for i in range(6)]
    assert evaluate("id_face", unverified) == ("review", ["second_face_unverified"])
    two = [Observation(T0 + i * 500, 2) for i in range(6)]
    assert evaluate("id_face", two) == ("fail", ["multiple_faces"]), "two people is still a fail"
    one = [Observation(T0 + i * 500, 1, unverified=int(i == 0)) for i in range(6)]
    assert evaluate("id_face", one)[0] == "pass", "one stray frame is not enough"


def test_tier1_counts_a_faint_card_photo_as_unverified_and_two_similar_faces_as_two():
    clock = _Clock()
    runtime = Tier1Runtime(Tier1Config(audit_rate=0.0, fps_budget=100, pose_fps_budget=100, track_fps=100), clock=clock)
    blank = np.full((480, 640, 3), 40, np.uint8)  # no card outline anywhere
    track = _laptop(runtime, faces=[_row(200, 100, 200, 240), _row(450, 300, 50, 60)])
    clock.t += 1
    _out, live = track.frame(blank, T0, authorized=False, steps={"id_face"})
    assert (live, track.unverified_faces) == (1, 1)
    pair = _laptop(runtime, faces=[_row(100, 100, 200, 240), _row(380, 110, 180, 220)])
    clock.t += 1
    _out, live = pair.frame(blank, T0 + 500, authorized=False, steps={"id_face"})
    assert (live, pair.unverified_faces) == (2, 0)


def _id_face_worker(monkeypatch):
    worker = AiWorker(WorkerConfig(api="http://x", token="t", exam_id="e"), control=types.SimpleNamespace(
        post_findings=lambda f: {}, state=lambda: {}), rtc_module=object())
    monkeypatch.setattr(service, "now_ms", lambda: T0)
    worker.apply_state({"status": "OPEN", "server_time": T0, "sessions": [{"session_id": S, "in_exam": False, "checks": [
        {"step": "id_face", "state": "in_progress", "attempt": 1, "started_at": T0 - 1_000}]}]})
    return worker


def test_an_id_face_window_never_takes_the_raw_tier0_count(monkeypatch):
    worker = _id_face_worker(monkeypatch)
    results = iter([([], None), ([], 1)])
    tier1 = types.SimpleNamespace(frame=lambda *a: next(results), note_faces=lambda *a: None, unverified_faces=1)
    counter = types.SimpleNamespace(count=lambda frame: (2, 0.9))  # Tier 0 sees the card's photo as a face
    view = service.LaptopView(S, "TR_cam", types.SimpleNamespace(observe=lambda *a: []), counter, tier1)
    worker.laptop_frame(view, np.zeros((48, 64, 3), np.uint8), T0)
    assert list(worker.prechecks.observations.get((S, "laptop:camera"), [])) == [], "not admitted by Tier 1: skipped"
    worker.laptop_frame(view, np.zeros((48, 64, 3), np.uint8), T0 + 500)
    assert list(worker.prechecks.observations[(S, "laptop:camera")]) == [Observation(T0 + 500, 1, unverified=1)]


# ---------------------------------------------------------------- 4. identity re-checks


def test_an_overlapping_seat_swap_is_rechecked():
    monitor = IdentityMonitor(S, "T", "laptop:camera", rng=random.Random(1))
    t = T0
    monitor.faces_seen(t, 1)
    monitor.due(t)
    t += 120_000
    assert monitor.due(t)
    monitor.observe(t, 0.8)  # first check: the candidate
    t += 80_000
    monitor.faces_seen(t, 2)  # the impostor leans in: a trigger
    assert monitor.due(t)
    monitor.observe(t, 0.8)  # the candidate is still the largest face
    t += 8_000
    monitor.faces_seen(t, 1)  # the candidate leaves 8 s later: rate limited, deferred
    assert monitor.next_at == t - 8_000 + 15_000, "deferred to the end of the trigger gap, not dropped"
    assert monitor.due(t + 7_000)


def test_a_check_on_several_faces_embeds_each_and_an_unknown_face_is_rechecked_soon():
    clock = _Clock()
    runtime = Tier1Runtime(Tier1Config(audit_rate=0.0, fps_budget=100, pose_fps_budget=100, track_fps=100), clock=clock)
    enrolled = np.zeros(128, np.float32)
    enrolled[0] = 1.0
    stranger = np.zeros(128, np.float32)
    stranger[1] = 1.0
    runtime.templates.enroll(S, enrolled)
    # The impostor (x=100) is the larger face; the candidate (x=400) is smaller, behind.
    track = _laptop(runtime, faces=[_row(100, 100, 220, 260), _row(400, 120, 150, 180)], embeddings={100: stranger, 400: enrolled})
    track.identity.next_at = T0
    clock.t += 1
    out, _live = track.frame(np.zeros((480, 640, 3), np.uint8), T0, authorized=True, steps=set())
    # One check: someone may just be leaning in behind the candidate, so a single main-face miss is
    # no finding, but the unknown face brings the next check forward.
    assert out == [], "one check with the candidate in view: no mismatch yet"
    assert track.identity.next_at - T0 <= 60_000, "an unknown face in view: checked again within a minute"
    # #130: the best match alone let an impostor at the keyboard pass for as long as the candidate stood
    # behind them. The main (largest, keyboard-position) face failing again on the next check opens
    # IDENTITY_MISMATCH at review confidence, although the candidate's face is still in view.
    second = track.identity.next_at
    clock.t += 1
    out, _live = track.frame(np.zeros((480, 640, 3), np.uint8), second, authorized=True, steps=set())
    assert [(f.type, f.phase) for f in out] == [("IDENTITY_MISMATCH", "start")]
    assert out[0].confidence <= 0.6 and out[0].details["confirmed"] == 0 and out[0].details["main_face"] == 1
    assert out[0].started_at == T0, "the episode starts at the first main-face miss"
    # The candidate back at the keyboard (the largest face again) ends it.
    track._analyzer._faces = [_row(100, 100, 150, 180), _row(400, 120, 220, 260)]
    clock.t += 1
    third = track.identity.next_at
    out, _live = track.frame(np.zeros((480, 640, 3), np.uint8), third, authorized=True, steps=set())
    assert [(f.type, f.phase) for f in out] == [("IDENTITY_MISMATCH", "end")]


def test_a_main_face_miss_between_matches_is_not_a_run():
    monitor = IdentityMonitor(S, "T", "laptop:camera", rng=random.Random(2))
    assert monitor.observe(T0, 0.9, unknown_face=True, main_similarity=0.1) == []
    assert monitor.observe(T0 + 40_000, 0.9, main_similarity=0.9) == []
    assert monitor.observe(T0 + 80_000, 0.9, unknown_face=True, main_similarity=0.1) == []
    out = monitor.observe(T0 + 120_000, 0.9, unknown_face=True, main_similarity=0.2)
    assert [(f.phase, f.started_at) for f in out] == [("start", T0 + 80_000)]
    assert out[0].details["similarity"] == 0.1
    # Still open while the main face fails; a full miss (nobody matches) then confirms as before.
    assert monitor.observe(T0 + 160_000, 0.9, unknown_face=True, main_similarity=0.1) == []
    assert monitor.episode.open


def test_an_honest_candidate_holding_up_the_id_card_is_not_a_main_face_mismatch():
    """During id_face the card held to the camera can be the largest face and its printed photo may
    score low; the main-face rule is not applied while that step is open, so no mismatch."""
    clock = _Clock()
    runtime = Tier1Runtime(Tier1Config(audit_rate=0.0, fps_budget=100, pose_fps_budget=100, track_fps=100), clock=clock)
    enrolled = np.zeros(128, np.float32)
    enrolled[0] = 1.0
    printed = np.zeros(128, np.float32)
    printed[0], printed[1] = 0.2, 1.0  # the card's photo: the candidate, badly
    runtime.templates.enroll(S, enrolled)
    track = _laptop(runtime, faces=[_row(100, 100, 220, 260), _row(400, 120, 200, 240)], embeddings={100: printed, 400: enrolled})
    blank = np.zeros((480, 640, 3), np.uint8)
    out = []
    at = T0
    for _ in range(3):
        track.identity.next_at = at
        clock.t += 1
        found, _live = track.frame(blank, at, authorized=True, steps={"id_face"})
        out += found
        at += 40_000
    assert [f for f in out if f.type == "IDENTITY_MISMATCH"] == []


# ---------------------------------------------------------------- 5. pose budget and calibration


def test_gaze_windows_get_five_samples_with_many_tracks():
    for n in (1, 8, 16, 32, 64):
        scheduler = Tier1Scheduler(Tier1Config())
        scheduler.expected_tracks = n
        got = {i: 0 for i in range(n)}
        t = 0.0
        while t < 10.0:  # a 10 s calibration window; every track offers a frame at 4 fps
            for i in range(n):
                if scheduler.admit(f"s{i}:laptop:camera", t + i * 0.25 / n, POOL_POSE, priority=True):
                    got[i] += 1
            t += 0.25
        assert min(got.values()) >= MIN_BASELINE_SAMPLES, (n, min(got.values()))


def test_the_pose_budget_is_configurable_and_scales_with_the_expected_tracks():
    scheduler = Tier1Scheduler(Tier1Config(pose_fps_budget=4.0, pose_fps_per_track=0.5, pose_fps_max=20.0))
    assert scheduler.pose_budget() == 4.0
    scheduler.expected_tracks = 30
    assert scheduler.pose_budget() == 15.0
    scheduler.expected_tracks = 100
    assert scheduler.pose_budget() == 20.0
    runtime = Tier1Runtime(Tier1Config())
    runtime.update({}, set(), {f"s{i}" for i in range(12)})
    assert runtime.scheduler.expected_tracks == 12
    from ai_worker.__main__ import config_from
    config = config_from(["--exam", "e"], {"WORKER_SERVICE_TOKEN": "t", "AI_WORKER_POSE_FPS": "6", "AI_WORKER_POSE_FPS_PER_TRACK": "1",
                                           "AI_WORKER_POSE_FPS_MAX": "30"})
    assert (config.tier1_pose_fps, config.tier1_pose_fps_per_track, config.tier1_pose_fps_max) == (6.0, 1.0, 30.0)
    worker = AiWorker(config, control=types.SimpleNamespace(post_findings=lambda f: {}, state=lambda: {}), rtc_module=object())
    assert worker.tier1.scheduler.config.pose_fps_per_track == 1.0


def test_an_open_check_window_has_priority_over_routine_sampling():
    scheduler = Tier1Scheduler(Tier1Config(pose_fps_budget=4.0, pose_fps_per_track=0.0, track_fps=2.0))
    window = 0
    for step in range(200):  # 10 s; 30 triggered laptop tracks sample routinely
        now = step * 0.05
        for i in range(30):
            scheduler.admit(f"r{i}:laptop:camera", now, POOL_POSE)
        window += scheduler.admit("w:laptop:camera", now, POOL_POSE, priority=True)
    assert window >= 18, window  # about track_fps for 10 s
    assert scheduler.interval("w:laptop:camera", priority=True) == 0.5


def test_a_short_calibration_window_keeps_collecting_until_five_poses():
    runtime = Tier1Runtime(Tier1Config())
    end = T0 + 10_000
    for at in (T0 + 1_000, T0 + 6_000):
        runtime.record_pose(S, at, Pose(0.0, 0.0))
    assert runtime.calibration_end(S, T0, end, end + 1_000) is None, "still collecting"
    for at in (end + 2_000, end + 5_000, end + 9_000, end + 12_000):
        runtime.record_pose(S, at, Pose(1.0, 1.0))
    assert runtime.calibration_end(S, T0, end, end + 12_000) == end + 9_000, "the fifth pose ends it"
    other = "22222222-2222-2222-2222-222222222222"
    assert runtime.calibration_end(other, T0, end, end + CALIBRATION_EXTEND_MS) == end + CALIBRATION_EXTEND_MS, "capped"


def test_a_failed_calibration_is_a_clear_review_and_is_retried_in_the_exam(monkeypatch):
    control = types.SimpleNamespace(verdicts=[], post_findings=lambda f: {}, state=lambda: {}, check_still=lambda *a: None)
    control.post_check_result = lambda session_id, step, verdict, reasons, version, *, attempt, started_at: control.verdicts.append(
        (step, verdict, reasons)) or {}
    worker = AiWorker(WorkerConfig(api="http://x", token="t", exam_id="e"), control=control, rtc_module=object())
    now = {"t": T0}
    monkeypatch.setattr(service, "now_ms", lambda: now["t"])
    window = {"step": "gaze_calibration", "state": "submitted", "attempt": 1, "started_at": T0, "ended_at": T0 + 9_000}
    worker.apply_state({"status": "OPEN", "server_time": T0, "sessions": [{"session_id": S, "in_exam": False, "checks": [window]}]})
    for i in range(9):
        worker.prechecks.record(S, "laptop:camera", Observation(T0 + 100 + i * 900, 1))
    worker.tier1.record_pose(S, T0 + 500, Pose(3.0, 1.0))  # a busy worker: one pose only
    now["t"] = T0 + 12_000
    asyncio.run(worker.post_checks())
    assert control.verdicts == [], "short of poses: still collecting after the window"
    now["t"] = T0 + 9_000 + CALIBRATION_EXTEND_MS + 1_000
    asyncio.run(worker.post_checks())
    [(step, verdict, reasons)] = control.verdicts
    assert (step, verdict) == ("gaze_calibration", "review") and reasons[:2] == ["no_pose_baseline", "baseline_retry_in_exam"]
    assert S not in worker.tier1.baselines
    # In the exam: Tier 1 samples the webcam for a baseline in the first minutes and stores it.
    stored = []
    worker.tier1.on_baseline = lambda session_id, baseline: stored.append(session_id)
    clock = _Clock()
    worker.tier1.clock = clock
    track = _laptop(worker.tier1, faces=[_row(200, 100, 200, 240)])
    monkeypatch.setattr("ai_worker.tier1.head_pose", lambda *a: Pose(2.0, -1.0))
    start = T0 + 60_000
    assert track.wanted(True, set(), start)
    for i in range(BASELINE_RETRY_SAMPLES + 2):
        clock.t += 1
        track.frame(np.zeros((48, 64, 3), np.uint8), start + i * 1000, authorized=True, steps=set())
    assert S in worker.tier1.baselines and stored == [S]
    assert not track.wanted(True, set(), start + BASELINE_RETRY_MS + 1), "nothing left to calibrate"


# ---------------------------------------------------------------- 6. outbox


class _SlowStore(OutboxStore):
    """Each commit takes 20 ms (an fsync on a slow disk)."""

    def apply(self, ops):
        time.sleep(0.02)
        super().apply(ops)


def test_outbox_commits_run_off_the_event_loop_and_are_batched(tmp_path, monkeypatch):
    monkeypatch.setattr("ai_worker.control.OutboxStore", _SlowStore)
    commits = []
    original = _SlowStore.apply
    monkeypatch.setattr(_SlowStore, "apply", lambda self, ops: (commits.append((threading.current_thread().name, len(ops))), original(self, ops)))
    outbox = Outbox(lambda batch: {}, path=tmp_path / "o.sqlite")
    started = time.perf_counter()
    for i in range(100):
        outbox.put([Finding(S, "FACE_ABSENT", "instant", 0.9, T0 + i, f"ep-{i}", "face_count", finding_id=f"f-{i:04d}")])
    elapsed = time.perf_counter() - started
    assert elapsed < 0.5, f"put blocked for {elapsed * 1000:.0f} ms"
    assert outbox.wait_stored()
    assert all(name == "outbox-writer" for name, _ in commits)
    assert len(commits) < 100, "group commit: fewer transactions than puts"
    outbox.shutdown()
    reopened = Outbox(lambda batch: {}, path=tmp_path / "o.sqlite")
    assert len(reopened) == 100
    reopened.shutdown()


def test_a_finding_is_delivered_only_after_its_commit(tmp_path, monkeypatch):
    gate = threading.Event()
    original = OutboxStore.apply

    def held(self, ops):
        gate.wait(5)
        original(self, ops)
    monkeypatch.setattr(OutboxStore, "apply", held)
    sent = []
    outbox = Outbox(lambda batch: sent.extend(f.finding_id for f in batch) or {}, path=tmp_path / "o.sqlite")

    async def scenario():
        stop = asyncio.Event()
        task = asyncio.create_task(outbox.run(stop, max_backoff=0.05))
        outbox.put([Finding(S, "FACE_ABSENT", "instant", 0.9, T0, "ep-1", "face_count", finding_id="f-0001")])
        await asyncio.sleep(0.2)
        assert sent == [], "not committed yet: not sent"
        assert len(outbox) == 1
        gate.set()
        for _ in range(200):
            if sent and not len(outbox):
                break
            await asyncio.sleep(0.01)
        stop.set()
        await asyncio.wait_for(task, 2)
    asyncio.run(scenario())
    assert sent == ["f-0001"]
    outbox.shutdown()


# ---------------------------------------------------------------- 7. room-view stills


def test_room_view_findings_get_a_still():
    sink = StillSink(lambda body: {})
    finding = Finding(S, "SECOND_PERSON", "start", 0.9, T0, "ep-room-1", "room_people")
    assert sink.capture([finding], np.full((120, 160, 3), 90, np.uint8), "phone:front", "TR_front") == 1
