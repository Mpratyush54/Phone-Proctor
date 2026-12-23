"""Regression tests for the AI worker findings of #119 (Python judge, round 1).

A malformed state row, a steady hum, the Tier 1 budget with many sessions, a head turn that
loses the face, a slow identity re-check, a background face taken for the ID card's photo, and
a muted or frozen track. Audio is synthetic (tones, filtered noise); faces are injected rows.
"""
from __future__ import annotations

import asyncio
import math
import random
import types

import cv2
import numpy as np
import pytest

from ai_worker import service
from ai_worker.control import WorkerConfig
from ai_worker.findings import (FACE_ABSENT, IDENTITY_MISMATCH, LOOKING_AWAY_PATTERN, SCREEN_CODE_MISSING, SPEECH_DETECTED,
                                STREAM_STALLED)
from ai_worker.headpose import EXCURSION_MIN_MS, MAX_GAP_MS, Baseline, LookingAwayMonitor, Pose
from ai_worker.identity import (RECHECK_MAX_S, RECHECK_MIN_S, IdentityMonitor, card_regions, split_id_faces)
from ai_worker.objects import ObjectMonitor
from ai_worker.screen_code import ScreenCodeMonitor
from ai_worker.service import AiWorker
from ai_worker.stall import MUTE_GRACE_MS, STALL_MS, StallMonitor, stall_limit
from ai_worker.tier1 import Tier1Config, Tier1Runtime, Tier1Scheduler, TrackTier1
from ai_worker.vad import MAX_EPISODE_MS, SpeechMonitor, VoiceActivity

S = "11111111-1111-1111-1111-111111111111"
T0 = 1_700_000_000_000
RATE = 16_000


# ---------------------------------------------------------------- state poller


def _worker(states, **config):
    control = types.SimpleNamespace(post_findings=lambda f: {}, state=lambda: states[0] if len(states) == 1 else states.pop(0))
    return AiWorker(WorkerConfig(api="http://x", token="t", exam_id="e", tier1=False, **config), control=control, rtc_module=object())


def test_one_malformed_check_does_not_kill_the_state_poller():
    states = [{"status": "OPEN", "sessions": [{"session_id": S, "in_exam": True,
               "checks": [{"step": "id_face", "started_at": 1, "attempt": "2"}, "x"]}]}]
    worker = _worker(states)
    asyncio.run(worker.refresh_state())  # used to raise AttributeError in the poller task, which then died silently
    assert S in worker.in_exam


@pytest.mark.parametrize("bad", [
    {"placement_accepted_at": "yesterday"},
    {"placement_accepted_at": math.nan},
    {"checks": "id_face"},
    {"checks": [{"step": "room_scan", "started_at": math.inf}]},
    {"checks": [{"step": "room_scan", "started_at": 5, "ended_at": math.nan}]},
    {"checks": [{"step": "room_scan", "started_at": 5, "attempt": "two"}]},
    {"checks": [{"step": ["room_scan"], "started_at": 5}]},
])
def test_malformed_fields_are_skipped_and_the_rest_of_the_state_applies(bad):
    other = "22222222-2222-2222-2222-222222222222"
    good_check = {"step": "id_face", "state": "in_progress", "attempt": 1, "started_at": T0}
    rows = [{"session_id": S, "in_exam": True, **bad}, {"session_id": other, "in_exam": False, "checks": [good_check]}, 7, None]
    worker = _worker([{"status": "OPEN", "server_time": T0, "sessions": rows}])
    worker.apply_state(worker.control.state())
    assert worker.in_exam == {S}
    assert worker.prechecks.window(other, "id_face") is not None, "valid windows of other sessions still apply"
    assert worker.prechecks.window(S, "room_scan") is None, "the malformed check itself is skipped"


def test_the_state_poller_logs_and_continues_after_an_exception(monkeypatch):
    worker = _worker([{"status": "OPEN", "sessions": []}], state_poll_s=0.01)
    calls = []

    async def flaky():
        calls.append(1)
        if len(calls) == 1:
            raise RuntimeError("unexpected")

    monkeypatch.setattr(worker, "refresh_state", flaky)

    async def scenario():
        stop = asyncio.Event()
        task = asyncio.create_task(worker._poll_state(stop))
        for _ in range(200):
            if len(calls) >= 3:
                break
            await asyncio.sleep(0.01)
        stop.set()
        await asyncio.wait_for(task, 2)
    asyncio.run(scenario())
    assert len(calls) >= 3 and worker.counters["state_poll_errors"] == 1


# ---------------------------------------------------------------- voice activity


def _feed(monitor, audio, start=T0, chunk_ms=20):
    out = []
    step = RATE * chunk_ms // 1000
    for i in range(0, len(audio), step):
        out += monitor.feed(start + i * 1000 // RATE, (np.clip(audio[i:i + step], -1, 1) * 32767).astype(np.int16))
    return out


def _speechlike(seconds, f0=160.0, amplitude=0.2):
    t = np.arange(int(seconds * RATE)) / RATE
    voice = sum(np.sin(2 * np.pi * f0 * k * t) / k for k in range(1, 12))
    envelope = 0.6 + 0.4 * np.sin(2 * np.pi * 4 * t)
    return (amplitude * voice * envelope / 2).astype(np.float32)


def _bandpass(noise, low, high):
    spectrum = np.fft.rfft(noise)
    freqs = np.fft.rfftfreq(len(noise), 1 / RATE)
    spectrum[(freqs < low) | (freqs > high)] = 0
    return np.fft.irfft(spectrum, len(noise)).astype(np.float32)


def _whisper(seconds, level=0.02, seed=3):
    rng = np.random.default_rng(seed)
    t = np.arange(int(seconds * RATE)) / RATE
    hiss = _bandpass(rng.normal(0, 1, len(t)), 1_000, 4_000)
    hiss /= np.sqrt(np.mean(hiss ** 2))
    syllables = 0.2 + 0.8 * np.abs(np.sin(2 * np.pi * 2 * t))  # syllables, about 4 per second
    return (level * hiss * syllables).astype(np.float32)


def _quiet(seconds, seed=1):
    return np.random.default_rng(seed).normal(0, 0.0005, int(seconds * RATE)).astype(np.float32)


def test_a_steady_hum_never_holds_speech_open():
    monitor = SpeechMonitor(S)
    t = np.arange(RATE) / RATE
    hum = (0.03 * np.sin(2 * np.pi * 120 * t)).astype(np.float32)  # fridge / AC motor, about -33 dBFS
    found = []
    for second in range(600):  # ten minutes, nobody speaks
        found += monitor.feed(T0 + second * 1000, hum)
    assert not monitor.episode.open and found == [], [f.phase for f in found]


def test_a_hum_that_starts_in_a_quiet_room_is_not_speech():
    t = np.arange(30 * RATE) / RATE
    mains = sum(0.02 / k * np.sin(2 * np.pi * 50 * k * t) for k in (1, 2, 3, 5))
    audio = np.concatenate([_quiet(3), mains.astype(np.float32)])
    assert _feed(SpeechMonitor(S), audio) == []


def test_a_fan_is_not_speech():
    rng = np.random.default_rng(9)
    rumble = _bandpass(rng.normal(0, 1, 60 * RATE), 20, 600)
    rumble = (0.05 * rumble / np.sqrt(np.mean(rumble ** 2))).astype(np.float32)
    hiss = _bandpass(rng.normal(0, 1, 60 * RATE), 1_000, 4_000)
    hiss = (0.02 * hiss / np.sqrt(np.mean(hiss ** 2))).astype(np.float32)  # steady hiss in the whisper band
    assert _feed(SpeechMonitor(S), np.concatenate([_quiet(2), rumble])) == []
    assert _feed(SpeechMonitor(S), np.concatenate([_quiet(2), hiss])) == []


def test_speech_over_a_hum_is_still_detected():
    t = np.arange(40 * RATE) / RATE
    hum = (0.03 * np.sin(2 * np.pi * 120 * t)).astype(np.float32)
    audio = hum.copy()
    audio[30 * RATE:33 * RATE] += _speechlike(3.0, amplitude=0.3)
    out = _feed(SpeechMonitor(S), audio)
    starts = [f for f in out if f.phase == "start"]
    assert len(starts) == 1 and abs(starts[0].started_at - (T0 + 30_000)) <= 300


def test_the_floor_creeps_up_to_a_hum_that_starts_during_speech():
    t = np.arange(60 * RATE) / RATE
    audio = _speechlike(60.0, amplitude=0.5)
    audio[10 * RATE:] += (0.03 * np.sin(2 * np.pi * 120 * t[10 * RATE:])).astype(np.float32)
    monitor = SpeechMonitor(S)
    _feed(monitor, audio)
    assert monitor.episode.open, "the talking goes on"
    assert monitor.vad.noise >= 0.01, f"the floor adapts during speech ({monitor.vad.noise:.4f})"


def test_a_whisper_is_detected():
    audio = np.concatenate([_quiet(2), _whisper(3.0), _quiet(2)])
    out = _feed(SpeechMonitor(S), audio)
    assert [(f.type, f.phase) for f in out] == [(SPEECH_DETECTED, "start"), (SPEECH_DETECTED, "end")]
    assert abs(out[0].started_at - (T0 + 2_000)) <= 400


def test_whisper_frames_need_the_speech_band_and_a_noise_like_spectrum():
    vad = VoiceActivity()
    rng = np.random.default_rng(4)
    frame = 480
    whisper = _bandpass(rng.normal(0, 0.05, frame * 8), 1_000, 4_000)[:frame]
    white = rng.normal(0, 0.05, frame).astype(np.float32)  # flat but mostly outside the band
    t = np.arange(frame) / RATE
    whine = (0.05 * np.sin(2 * np.pi * 2_000 * t)).astype(np.float32)  # in the band but tonal
    assert vad.whisper_like(whisper) and not vad.whisper_like(white) and not vad.whisper_like(whine)


def test_a_long_episode_is_capped_and_re_evaluated():
    out = _feed(SpeechMonitor(S), _speechlike(MAX_EPISODE_MS / 1000 + 60))
    episodes = [f for f in out if f.phase == "end"]
    assert len(episodes) >= 1 and all(f.ended_at - f.started_at <= MAX_EPISODE_MS for f in episodes)


# ---------------------------------------------------------------- Tier 1 scheduling and head pose


def test_head_pose_keeps_its_budget_share_with_seven_triggered_sessions():
    scheduler = Tier1Scheduler(Tier1Config(), random.Random(1))
    keys = [f"s{i}:{k}" for i in range(7) for k in ("laptop:camera", "phone:camera")]
    last = {k: -99.0 for k in keys}
    admitted = {k: [] for k in keys}
    now = 0.0
    while now < 120:
        for key in keys:
            if now - last[key] >= scheduler.interval(key):  # service._tier1_due
                last[key] = now
                if scheduler.admit(key, now):
                    admitted[key].append(now)
        now += 0.05
    gaps = np.diff(admitted["s0:laptop:camera"])
    assert gaps.max() * 1000 <= LookingAwayMonitor(S).max_gap_ms_for(scheduler.interval("s0:laptop:camera"))
    assert gaps.min() <= MAX_GAP_MS / 1000, f"min gap {gaps.min():.2f}s: every excursion would be discarded"


def test_phone_tracks_do_not_consume_the_laptop_pose_budget():
    scheduler = Tier1Scheduler(Tier1Config(fps_budget=4.0, pose_fps_budget=4.0, track_fps=2.0))
    pose = 0
    for step in range(200):  # 10 s; 30 phone tracks hammer the object budget
        now = step * 0.05
        for i in range(30):
            scheduler.admit(f"p{i}:phone:camera", now)
        pose += scheduler.admit("s0:laptop:camera", now)
    assert pose >= 18, pose  # about track_fps (2/s) for 10 s


def test_max_gap_follows_the_sampling_interval():
    monitor = LookingAwayMonitor(S)
    assert monitor.max_gap_ms_for(0.5) == MAX_GAP_MS
    assert monitor.max_gap_ms_for(4.0) >= 2 * 4000
    monitor.baseline = Baseline(0, 0, 4, 4, 20)
    monitor.max_gap_ms = monitor.max_gap_ms_for(3.5)
    out, t = [], T0
    for _ in range(5):  # samples every 3.5 s: two away, one back
        for pose in (Pose(25, 0), Pose(25, 0), Pose(0, 0)):
            out += monitor.observe(t, pose)
            t += 3_500
    assert [f.type for f in out] == [LOOKING_AWAY_PATTERN]


class _FakeAnalyzer:
    version = "0.1.0+sface"
    pose_version = "0.1.0+pnp"
    can_embed = True

    def __init__(self, faces):
        self._faces = faces

    def faces(self, frame):
        return list(self._faces)

    def embed(self, frame, row):
        return np.ones(128, np.float32)


class _FakeDetector:
    version = "0.1.0+fake"

    def __init__(self):
        self.calls = 0

    def detect(self, frame):
        self.calls += 1
        return []


class _Clock:
    def __init__(self):
        self.t = 1000.0

    def __call__(self):
        return self.t


def _laptop_track(runtime, faces=()):
    track = TrackTier1(runtime, S, "TR_cam", "laptop:camera")
    track._loaded = {"objects", "faces"}
    track._detector = _FakeDetector()
    track.objects = ObjectMonitor(S, "TR_cam", "laptop:camera", track._detector.version)
    track._analyzer = _FakeAnalyzer(faces)
    return track


def test_a_laptop_frame_runs_objects_only_within_the_object_budget_and_sets_the_gap():
    clock = _Clock()
    runtime = Tier1Runtime(Tier1Config(audit_rate=0.0, fps_budget=0.5, pose_fps_budget=10, track_fps=10), clock=clock)
    runtime.update({S: 9.0}, {S}, {S})
    runtime.baselines[S] = Baseline(0, 0, 4, 4, 20)
    track = _laptop_track(runtime)
    frame = np.zeros((48, 64, 3), np.uint8)
    for i in range(20):  # 2 s at 10 fps
        clock.t += 0.1
        track.frame(frame, T0 + i * 100, authorized=True, steps=set())
    assert runtime.counters["tier1.runs.head_pose"] >= 15, runtime.counters
    assert track._detector.calls <= 2, "objects stay within their own (small) budget"
    assert track.gaze.max_gap_ms == track.gaze.max_gap_ms_for(track.interval())


def test_a_busy_pose_budget_widens_the_gap_limit():
    clock = _Clock()
    runtime = Tier1Runtime(Tier1Config(audit_rate=0.0, pose_fps_budget=0.25, pose_fps_per_track=0.0, track_fps=10), clock=clock)
    runtime.update({S: 9.0}, {S}, {S})
    track = _laptop_track(runtime)
    clock.t += 1
    track.frame(np.zeros((48, 64, 3), np.uint8), T0, authorized=True, steps=set())
    assert track.interval() == 4.0 and track.gaze.max_gap_ms == 10_000


def test_a_head_turn_that_loses_the_face_is_counted():
    monitor = LookingAwayMonitor(S)
    monitor.baseline = Baseline(0, 0, 4, 4, 20)
    out, t = [], T0
    for _ in range(6):  # six 4-second turns to the right, far enough that YuNet loses the face
        for pose in [Pose(0, 0), Pose(25, 0), Pose(25, 0), None, None, None, None, Pose(0, 0)]:
            out += monitor.observe(t, pose)
            t += 500
    assert [f.type for f in out] == [LOOKING_AWAY_PATTERN]
    assert out[0].details["direction"] == "right"


def test_a_face_lost_for_long_is_face_absence_not_a_glance():
    monitor = LookingAwayMonitor(S)
    monitor.baseline = Baseline(0, 0, 4, 4, 20)
    out, t = [], T0
    for _ in range(6):
        for pose in [Pose(0, 0), Pose(25, 0), Pose(25, 0)] + [None] * 40 + [Pose(0, 0)]:  # 20 s without a face
            out += monitor.observe(t, pose)
            t += 500
    assert out == []


def test_a_single_sample_turn_then_a_lost_face_is_not_counted():
    monitor = LookingAwayMonitor(S)
    monitor.baseline = Baseline(0, 0, 4, 4, 20)
    out, t = [], T0
    for _ in range(6):
        for pose in [Pose(0, 0), Pose(25, 0), None, None, None, None, Pose(0, 0)]:
            out += monitor.observe(t, pose)
            t += 500
    assert out == []


# ---------------------------------------------------------------- identity re-checks


def test_a_stand_in_is_flagged_within_minutes():
    monitor = IdentityMonitor(S, rng=random.Random(0))
    t, first = 0, None
    while first is None:
        t += 1000
        if monitor.due(t) and monitor.observe(t, 0.05):
            first = t
    assert first <= 5 * 60_000, f"impostor first flagged after {first / 60000:.0f} min"


def test_a_miss_is_rechecked_within_a_minute_and_a_match_waits_the_random_interval():
    monitor = IdentityMonitor(S, rng=random.Random(2))
    monitor.observe(T0, 0.05)
    assert 30_000 <= monitor.next_at - T0 <= 60_000
    monitor.observe(T0 + 1, 0.9)
    assert RECHECK_MIN_S * 1000 <= monitor.next_at - (T0 + 1) <= RECHECK_MAX_S * 1000


def test_a_face_reappearing_or_a_new_face_count_triggers_a_check():
    monitor = IdentityMonitor(S, rng=random.Random(3))
    monitor.observe(T0, 0.9)  # matched: next check 10-20 min away
    far = monitor.next_at
    monitor.faces_seen(T0 + 1_000, 1)
    assert monitor.next_at == far, "the same face count changes nothing"
    monitor.faces_seen(T0 + 2_000, 0)  # the candidate leaves
    assert monitor.next_at == far, "nobody to check"
    monitor.faces_seen(T0 + 30_000, 1)  # someone sits down
    assert monitor.next_at <= T0 + 35_000 and monitor.due(T0 + 35_000)
    monitor.observe(T0 + 35_000, 0.9)
    monitor.faces_seen(T0 + 40_000, 2)  # a second face, soon after: rate limited, deferred (#126)
    assert monitor.next_at == T0 + 30_000 + 15_000 and not monitor.due(T0 + 44_999)
    monitor.observe(T0 + 45_000, 0.9)
    monitor.faces_seen(T0 + 200_000, 1)
    assert monitor.next_at <= T0 + 205_000


def test_triggers_while_a_deferred_check_is_pending_do_not_extend_it():
    """#130: every trigger inside the gap used to add another whole gap to the deferred check."""
    monitor = IdentityMonitor(S, rng=random.Random(4))
    monitor.observe(T0, 0.9)
    monitor.trigger(T0 + 1_000)
    assert monitor.next_at == T0 + 5_000  # TRIGGER_MIN_GAP_MS after the last check
    monitor.observe(T0 + 5_000, 0.9)
    monitor.trigger(T0 + 6_000)  # inside the gap: deferred to its end
    assert monitor.next_at == T0 + 16_000
    for at in range(T0 + 7_000, T0 + 16_000, 1_000):
        monitor.trigger(at)
        assert monitor.next_at == T0 + 16_000, "the pending deferred check is not pushed later"
        assert monitor.next_at <= at + 15_000
    assert monitor.last_trigger == T0 + 16_000
    # Whatever the earlier state (frame times stepping back after a track restart), a trigger is
    # checked no later than now + the gap.
    monitor.last_trigger = T0 + 600_000
    monitor.trigger(T0 + 20_000)
    assert monitor.next_at <= T0 + 35_000 and monitor.last_trigger == T0 + 35_000


def test_a_swap_after_face_flicker_is_checked_within_the_gap():
    """#130 judge note: minutes of face-count flicker (a hand, a turned head) piled deferrals up, so a
    real seat swap afterwards waited about 8 minutes for its check. It is now checked within the gap."""
    monitor = IdentityMonitor(S, rng=random.Random(5))
    monitor.observe(T0, 0.9)
    t, count = T0, 1
    while t < T0 + 300_000:  # five minutes of 1 <-> 2 faces every second, checks run when due
        t += 1_000
        count = 3 - count
        monitor.faces_seen(t, count)
        if monitor.due(t):
            monitor.observe(t, 0.9)
    monitor.faces_seen(t + 1_000, 0)  # the candidate leaves ...
    swap = t + 3_000
    monitor.faces_seen(swap, 1)  # ... and someone else sits down
    assert monitor.next_at <= swap + 15_000, f"swap checked {(monitor.next_at - swap) / 1000:.0f} s later"


def test_the_laptop_track_passes_tier0_face_counts_to_identity():
    runtime = Tier1Runtime(Tier1Config(audit_rate=0.0))
    track = _laptop_track(runtime)
    track.identity.observe(T0, 0.9)
    track.faces_seen(T0 + 1_000, 0)
    track.faces_seen(T0 + 2_000, 1)
    assert track.identity.next_at <= T0 + 7_000


# ---------------------------------------------------------------- the ID card's photo


def _row(x, y, w, h, score=0.9):
    return np.array([x, y, w, h] + [0.0] * 10 + [score], np.float32)


def _card_frame(box=(420, 280, 560, 370)):
    frame = np.full((480, 640, 3), 40, np.uint8)
    x0, y0, x1, y1 = box
    cv2.rectangle(frame, (x0, y0), (x1, y1), (235, 235, 235), -1)
    cv2.rectangle(frame, (x0 + 30, y0 + 20), (x0 + 80, y0 + 80), (120, 100, 90), -1)  # the printed photo
    return frame


def test_card_regions_find_a_held_card_and_nothing_in_an_empty_frame():
    boxes = card_regions(_card_frame())
    assert any(abs(x0 - 420) <= 6 and abs(y0 - 280) <= 6 and abs(x1 - 560) <= 6 and abs(y1 - 370) <= 6 for x0, y0, x1, y1 in boxes), boxes
    assert card_regions(np.full((480, 640, 3), 40, np.uint8)) == []
    doorway = np.full((480, 640, 3), 40, np.uint8)
    cv2.rectangle(doorway, (500, 20), (600, 470), (235, 235, 235), -1)  # tall: not a card
    assert card_regions(doorway) == []


def test_a_smaller_background_face_is_not_the_card_photo_without_a_card():
    candidate, small = _row(200, 100, 200, 240), _row(450, 300, 50, 60)
    photos, live = split_id_faces([candidate, small], 480, card_boxes=[])
    assert photos == [] and len(live) == 2, "a person in the background counts"
    photos, live = split_id_faces([candidate, small], 480, card_boxes=[(420, 280, 560, 370)])
    assert [p[2] for p in photos] == [50] and len(live) == 1, "inside a card region: the card's photo"
    photos, live = split_id_faces([candidate, small], 480, card_boxes=[(505, 290, 640, 380)])
    assert len(photos) == 1, "next to a card region"
    photos, live = split_id_faces([candidate, small], 480, card_boxes=[(445, 295, 505, 365)])
    assert photos == [], "a frame just around the face (a picture frame, a window) is not a card"
    photos, live = split_id_faces([candidate, small], 480, card_boxes=[(0, 0, 100, 60)])
    assert photos == [], "a card elsewhere does not excuse this face"
    photos, live = split_id_faces([candidate, small], 480)
    assert len(photos) == 1, "the still captured at the photo moment keeps the size rule"
    assert split_id_faces([small], 480, card_boxes=[]) == ([], [small])


def test_the_id_face_window_flags_a_smaller_face_without_a_card_but_not_a_held_card():
    clock = _Clock()
    runtime = Tier1Runtime(Tier1Config(audit_rate=0.0, fps_budget=100, pose_fps_budget=100, track_fps=100), clock=clock)
    track = _laptop_track(runtime, faces=[_row(200, 100, 200, 240), _row(450, 300, 50, 60)])
    clock.t += 1
    _out, live = track.frame(_card_frame(), T0, authorized=False, steps={"id_face"})
    assert live == 1
    clock.t += 1
    _out, live = track.frame(np.full((480, 640, 3), 40, np.uint8), T0 + 500, authorized=False, steps={"id_face"})
    # No card found: the smaller face is unverified (review), never a second person (fail) (#126).
    assert live == 1 and track.unverified_faces == 1


# ---------------------------------------------------------------- stalled tracks


def test_a_track_without_frames_or_muted_opens_stream_stalled_and_ends_when_frames_return():
    # The phone's desk camera: the 15 s arrival limit and the 12 s mute grace (glances); see #133 for the others.
    monitor = StallMonitor(S, "TR_cam", "phone:camera")
    assert stall_limit("phone:camera") == STALL_MS
    assert monitor.tick(T0 - 1_000, authorized=True, muted=False) == []  # the session entered the exam
    monitor.frame(T0)
    assert monitor.tick(T0 + STALL_MS - 1, authorized=True, muted=False) == [] and not monitor.stalled
    [start] = monitor.tick(T0 + STALL_MS, authorized=True, muted=False)
    assert (start.type, start.phase, start.started_at) == (STREAM_STALLED, "start", T0) and start.details == {"reason": "no_frames"}
    assert monitor.tick(T0 + STALL_MS + 1_000, authorized=True, muted=False) == [], "the old frame does not end it"
    assert monitor.stalled
    for ms in range(60_000, 60_600, 100):  # frames flow again (10 fps)
        monitor.frame(T0 + ms)
    [end] = monitor.tick(T0 + 60_500, authorized=True, muted=False)
    assert end.phase == "end" and end.ended_at == T0 + 60_500 and not monitor.stalled
    assert monitor.tick(T0 + 61_000, authorized=True, muted=True) == [], "a short mute is a glance (#126)"
    [muted] = monitor.tick(T0 + 61_000 + MUTE_GRACE_MS, authorized=True, muted=True)
    assert muted.details == {"reason": "muted"} and muted.started_at == T0 + 61_000
    assert monitor.tick(T0 + 61_500 + MUTE_GRACE_MS, authorized=True, muted=False) == [], "unmuted, but no frame since"
    assert [f.phase for f in monitor.close(T0 + 62_000 + MUTE_GRACE_MS)] == ["end"]


def test_no_stall_outside_the_exam_and_a_fresh_grace_period_on_entry():
    monitor = StallMonitor(S, "TR_cam", "phone:camera")
    monitor.frame(T0)
    assert monitor.tick(T0 + 10 * STALL_MS, authorized=False, muted=False) == []
    assert monitor.tick(T0 + 10 * STALL_MS + 1, authorized=True, muted=False) == [], "the exam just started for this session"
    assert monitor.tick(T0 + 11 * STALL_MS + 1, authorized=True, muted=False)[0].type == STREAM_STALLED
    [end] = monitor.tick(T0 + 11 * STALL_MS + 2, authorized=False, muted=False)
    assert end.phase == "end", "leaving the exam closes it"


def test_a_frame_starved_phone_is_not_screen_code_missing():
    """#154 item 1: time without frames is the stream watchdog's (STREAM_STALLED), not time seen without a code."""
    monitor = ScreenCodeMonitor(S)
    monitor.observe(T0, None, None)  # one frame, then the phone stops sending (track stays published)
    assert monitor.observe(T0 + 60_000, None, None) == [], "one frame after a minute without any: not 45 s seen without a code"


class _Stream:
    """One frame, then nothing: the track stays published but frozen."""

    def __init__(self, track, **_):
        self.sent = False

    def __aiter__(self):
        return self

    async def __anext__(self):
        if not self.sent:
            self.sent = True
            data = np.zeros((48, 64, 3), np.uint8).tobytes()
            return types.SimpleNamespace(frame=types.SimpleNamespace(data=data, width=64, height=48))
        await asyncio.Event().wait()

    async def aclose(self):
        pass


def _rtc():
    source = types.SimpleNamespace(SOURCE_CAMERA="CAM", SOURCE_MICROPHONE="MIC", SOURCE_SCREENSHARE="SCREEN")
    return types.SimpleNamespace(TrackSource=source, VideoStream=_Stream, AudioStream=_Silence,
                                 VideoBufferType=types.SimpleNamespace(RGB24="RGB24"))


class _Silence(_Stream):
    def __init__(self, track, **_):
        self.sent = True


def _watch(kind, source, muted=False, sid="TR_1"):
    found = []
    control = types.SimpleNamespace(post_findings=lambda f: {}, state=lambda: {}, check_code=lambda *a: {"valid": False})
    worker = AiWorker(WorkerConfig(api="http://x", token="t", exam_id="e", tier1=False), control=control, rtc_module=_rtc())
    worker.emit = found.extend
    worker.in_exam = {S}
    publication = types.SimpleNamespace(sid=sid, source=source, muted=muted)
    participant = types.SimpleNamespace(identity=f"{S}:22222222-2222-2222-2222-222222222222:{kind}")

    async def scenario():
        worker._track_subscribed(object(), publication, participant)
        for _ in range(300):  # the one frame is processed (a detector may load its model first)
            await asyncio.sleep(0.01)
            work = worker.tasks.get(sid)
            if work is not None and work.stall is not None and work.stall.last_frame and not work.lock.locked():
                break
        now = service.now_ms()
        for second in range(0, 90):
            await worker.watch_tick(now + second * 1000)
        for key in list(worker.tasks):
            worker._stop_track(key)
        await asyncio.wait(set(worker.cleanups), timeout=2)
    asyncio.run(scenario())
    return [(f.type, f.phase) for f in found], [f for f in found if f.type == STREAM_STALLED]


def test_a_frozen_phone_camera_raises_stream_stalled_not_screen_code_missing():
    # #154 item 1: missing frames are a stream problem, never a missing screen code.
    found, stalled = _watch("phone", "CAM")
    assert (STREAM_STALLED, "start") in found and (SCREEN_CODE_MISSING, "start") not in found
    assert stalled[0].evidence[0].stream == "phone:camera"


def test_a_frozen_laptop_camera_raises_stream_stalled_not_face_absent():
    # #154 item 1: FACE_ABSENT needs frames seen without a face; a frozen track is STREAM_STALLED.
    found, _ = _watch("laptop", "CAM")
    assert (STREAM_STALLED, "start") in found and (FACE_ABSENT, "start") not in found


def test_a_muted_laptop_camera_alarms_after_the_mute_grace():
    _found, stalled = _watch("laptop", "CAM", muted=True)
    assert stalled and stalled[0].details == {"reason": "muted"}


def test_a_frozen_screen_share_is_watched():
    found, stalled = _watch("laptop", "SCREEN")
    assert (STREAM_STALLED, "start") in found and stalled[0].evidence[0].stream == "laptop:screen_share"


def test_a_muted_microphone_track_is_a_stall():
    # #128: the microphone is watched like the other laptop streams (it is only published when the policy asks for audio).
    found, stalled = _watch("laptop", "MIC", muted=True)
    assert (STREAM_STALLED, "start") in found
    assert stalled[0].details == {"reason": "muted"} and stalled[0].evidence[0].stream == "laptop:microphone"


class _Frames(_Stream):
    """Frames keep coming."""

    async def __anext__(self):
        await asyncio.sleep(0.01)
        data = np.zeros((48, 64, 3), np.uint8).tobytes()
        return types.SimpleNamespace(frame=types.SimpleNamespace(data=data, width=64, height=48))


@pytest.mark.parametrize("source", ["CAM", "SCREEN"])
def test_a_track_with_flowing_frames_is_not_stalled(monkeypatch, source):
    from ai_worker import stall
    monkeypatch.setattr(stall, "STALL_MS", 300)
    found = []
    rtc = _rtc()
    rtc.VideoStream = _Frames
    worker = AiWorker(WorkerConfig(api="http://x", token="t", exam_id="e", tier1=False), control=types.SimpleNamespace(
        post_findings=lambda f: {}, state=lambda: {}), rtc_module=rtc)
    worker.emit = found.extend
    worker.in_exam = {S}
    publication = types.SimpleNamespace(sid="TR_s", source=source, muted=False)
    participant = types.SimpleNamespace(identity=f"{S}:22222222-2222-2222-2222-222222222222:laptop")

    async def scenario():
        worker._track_subscribed(object(), publication, participant)
        for _ in range(12):
            await asyncio.sleep(0.1)
            await worker.watch_tick(service.now_ms())
        rtc.VideoStream = _Stream
        for key in list(worker.tasks):
            worker._stop_track(key)
        await asyncio.wait(set(worker.cleanups), timeout=2)
    asyncio.run(scenario())
    assert [f for f in found if f.type == STREAM_STALLED] == []


def test_tier0_face_counts_reach_the_identity_re_checks():
    worker = AiWorker(WorkerConfig(api="http://x", token="t", exam_id="e"), control=types.SimpleNamespace(
        post_findings=lambda f: {}, state=lambda: {}), rtc_module=_rtc())
    worker.in_exam = {S}
    counts = iter([0, 1])
    counter = types.SimpleNamespace(count=lambda frame: (next(counts), 0.9))
    view = service.LaptopView(S, "TR_cam", service.FacePresenceMonitor(S, "TR_cam"), counter)
    view.tier1 = TrackTier1(worker.tier1, S, "TR_cam", "laptop:camera")
    view.tier1.identity.observe(T0, 0.9)  # matched: next check far away
    frame = np.zeros((48, 64, 3), np.uint8)
    worker.laptop_frame(view, frame, T0 + 1_000)
    worker.laptop_frame(view, frame, T0 + 2_000)  # a face reappears
    assert view.tier1.identity.next_at <= T0 + 7_000
