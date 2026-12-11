"""room_scan on real handheld turns (first real-device run, Android phone held upright).

The real exam failed two honest full turns with `coverage_deg:28` and `coverage_deg:17` while the phone's
gyroscope measured 360 degrees. Root cause: the phone sends its landscape sensor buffer with rotation
metadata (90 degrees when held upright); the worker ignored it, so the turn moved the picture vertically and
the horizontal pan estimate saw almost nothing. These tests render pinhole-camera turns at real handheld
speeds (tests/handheld_scan.py), deliver them as the phone does, and check that honest turns pass while
fakes (no turn, a covered lens, a slide along a wall, half a turn and back) still do not.
"""

from __future__ import annotations

import asyncio
import types

import cv2
import numpy as np
import pytest

from ai_worker import service
from ai_worker.__main__ import config_from
from ai_worker.control import WorkerConfig
from ai_worker.placement import PlacementMonitor
from ai_worker.prechecks import (CheckTracker, Observation, PanEstimator, camera_covered, camera_moved, coverage_deg,
                                 evaluate, view_signature)
from ai_worker.screen_code import ScreenCodeMonitor
from ai_worker.service import AiWorker, Pacer, PhoneView, upright
from tests.handheld_scan import handheld_scan, room, sensor_buffer

SESSION = "11111111-2222-4333-8444-555555555555"
T0 = 1_700_000_000_000
FULL = {"gyro_deg": 360, "duration_ms": 28996, "max_dps": 106, "fast_warnings": 2}


@pytest.fixture(scope="module")
def scene():
    return room()


_SCANS: dict = {}


def scan_frames(scene, fps, duration_s=26.0, jerk_dps=0.0, total_deg=370.0):
    key = (fps, duration_s, jerk_dps, total_deg)
    if key not in _SCANS:
        _SCANS[key] = handheld_scan(fps, total_deg=total_deg, duration_s=duration_s, jerk_dps=jerk_dps, scene=scene)
    return _SCANS[key]


def observe(frames, start=T0):
    """What the worker records for each sampled frame (service.phone_check_sample, faces aside)."""
    pan = PanEstimator()
    out = []
    for at, frame in frames:
        turned = pan.update(frame, start + at)
        out.append(Observation(start + at, 0, turned, view=view_signature(frame), tilt_deg=pan.last_tilt))
    return out


# ---------------------------------------------------------------- the root cause: rotation metadata


def test_upright_applies_the_rotation_metadata():
    frame = np.arange(4 * 6 * 3, dtype=np.uint8).reshape(4, 6, 3)
    buffer = sensor_buffer(frame)
    assert buffer.shape == (6, 4, 3)
    for rotation in (1, 90):  # livekit VideoRotation.VIDEO_ROTATION_90, or plain degrees
        assert np.array_equal(upright(buffer, rotation), frame)
    assert np.array_equal(upright(cv2.rotate(frame, cv2.ROTATE_180), 2), frame)
    assert np.array_equal(upright(cv2.rotate(frame, cv2.ROTATE_90_CLOCKWISE), 3), frame)
    for rotation in (0, None, "x", 45, 7):
        assert upright(frame, rotation) is frame


def test_the_real_device_failure_is_reproduced_and_fixed_by_the_rotation(scene):
    """An honest upright turn at 6 fps, delivered as the phone sends it. Read sideways (the old worker), the
    pan is a few dozen degrees, the real symptom; turned upright from the metadata, it passes."""
    frames = scan_frames(scene, 6)
    sideways = observe([(at, sensor_buffer(f)) for at, f in frames])
    assert coverage_deg(sideways) < 60, coverage_deg(sideways)
    assert coverage_deg(sideways, "tilt_deg") >= 300, "the turn is on the buffer's vertical axis"
    verdict, reasons = evaluate("room_scan", sideways)
    assert verdict == "review" and "pan_vertical" in reasons, reasons  # never a fail any more
    fixed = observe([(at, upright(sensor_buffer(f), 1)) for at, f in frames])
    assert evaluate("room_scan", fixed)[0] == "pass"


# ---------------------------------------------------------------- honest turns


@pytest.mark.parametrize("duration_s,jerk_dps", [(26.0, 0.0), (26.0, 106.0), (21.5, 42.0)],
                         ids=["steady", "with_a_106dps_jerk", "quick_42dps"])
def test_honest_handheld_turns_pass_at_the_room_scan_rate(scene, duration_s, jerk_dps):
    """6 fps (room_scan_fps): stop-and-go turning, bobbing, roll, motion blur, codec noise."""
    observations = observe(scan_frames(scene, 6, duration_s, jerk_dps))
    verdict, reasons = evaluate("room_scan", observations)
    assert verdict == "pass", reasons
    verdict, reasons = evaluate("room_scan", observations, FULL)
    assert verdict == "pass" and "gyro_deg:360" in reasons, reasons


def test_at_one_frame_a_second_the_turn_is_not_measurable_and_the_gyroscope_sends_it_to_review(scene):
    """At 1 fps a stop-and-go turn moves up to ~30 degrees between samples, most of an upright phone's
    37-degree view: the flow loses it. Without the gyroscope that is the old coverage_low; with a full
    turn reported it is never a fail."""
    for duration_s, jerk in ((26.0, 0.0), (26.0, 106.0), (21.5, 42.0)):
        observations = observe(scan_frames(scene, 1, duration_s, jerk))
        assert coverage_deg(observations) < 300
        verdict, reasons = evaluate("room_scan", observations, FULL)
        assert verdict in ("pass", "review"), reasons
        if verdict == "review":
            assert "gyro_video_disagree" in reasons, reasons


def test_at_two_frames_a_second_the_gyroscope_and_loop_closure_pass_it(scene):
    observations = observe(scan_frames(scene, 2))
    assert 180 <= coverage_deg(observations) < 300
    assert evaluate("room_scan", observations)[0] == "fail", "video alone: too little"
    verdict, reasons = evaluate("room_scan", observations, FULL)
    assert verdict == "pass" and "gyro_fused" in reasons, reasons


# ---------------------------------------------------------------- fakes


def still_frames(scene, seconds=25.0, fps=6, dark=False, seed=5):
    """A phone lying still (or with its lens covered): one view, sensor noise and codec artifacts only."""
    rng = np.random.default_rng(seed)
    view = scene[400:880, 1000:1270] if not dark else np.full((480, 270, 3), 6, np.uint8)
    out = []
    for i in range(int(seconds * fps)):
        f = np.clip(view.astype(np.float32) + rng.normal(0, 3 if not dark else 2, view.shape), 0, 255).astype(np.uint8)
        ok, data = cv2.imencode(".jpg", f, [cv2.IMWRITE_JPEG_QUALITY, 45])
        out.append((int(i * 1000 / fps), cv2.imdecode(data, cv2.IMREAD_COLOR)))
    return out


def test_gyroscope_says_a_full_turn_but_the_camera_never_moved(scene):
    observations = observe(still_frames(scene))
    assert not camera_moved(observations) and camera_covered(observations) is False
    assert evaluate("room_scan", observations, FULL) == ("review", ["coverage_deg:0", "gyro_deg:360", "gyro_video_disagree", "camera_static"])
    assert evaluate("room_scan", observations) == ("fail", ["coverage_deg:0", "coverage_low"])


def test_a_covered_lens_fails_and_is_only_reviewed_when_the_gyroscope_claims_a_turn(scene):
    observations = observe(still_frames(scene, dark=True))
    assert camera_covered(observations)
    assert evaluate("room_scan", observations) == ("fail", ["coverage_deg:0", "camera_covered"])
    verdict, reasons = evaluate("room_scan", observations, FULL)
    assert verdict == "review" and "camera_covered" in reasons and "gyro_video_disagree" in reasons, reasons


def test_a_lens_covered_for_most_of_an_honest_turn_does_not_pass(scene):
    frames = scan_frames(scene, 6)
    black = np.full_like(frames[0][1], 5)
    covered = [(at, f if i < len(frames) // 4 else black) for i, (at, f) in enumerate(frames)]
    verdict, reasons = evaluate("room_scan", observe(covered), FULL)
    assert verdict == "review", reasons


def _wall(seed=2):
    rng = np.random.default_rng(seed)
    wall = np.full((480, 5000, 3), 120, np.uint8)
    for _ in range(700):
        x, y = int(rng.integers(0, 4950)), int(rng.integers(0, 470))
        c = tuple(int(v) for v in rng.integers(0, 255, 3))
        cv2.rectangle(wall, (x, y), (x + int(rng.integers(10, 80)), y + int(rng.integers(10, 80))), c, -1)
    return wall


@pytest.mark.parametrize("step_px", [15, 30, 45])
def test_sliding_along_a_wall_with_a_full_turn_claimed_does_not_pass(step_px):
    """A modified client can claim any gyro_deg: sliding the phone along a shelf makes flow but never shows
    the first view again, so it is a person's call."""
    wall = _wall()
    frames = [(i * 166, wall[:, x:x + 270]) for i, x in enumerate(range(0, wall.shape[1] - 270, step_px))][:160]
    verdict, reasons = evaluate("room_scan", observe(frames), FULL)
    assert verdict == "review", reasons


def test_half_a_turn_and_back_with_a_full_turn_claimed_does_not_pass(scene):
    frames = scan_frames(scene, 6, duration_s=14.0, total_deg=190.0)
    back = [(frames[-1][0] + 166 * (i + 1), f) for i, (_, f) in enumerate(reversed(frames))]
    observations = observe(frames + back)
    verdict, reasons = evaluate("room_scan", observations, FULL)
    assert verdict == "review" and "gyro_video_disagree" in reasons, reasons


def test_video_turns_but_the_phone_reports_it_did_not(scene):
    observations = observe(scan_frames(scene, 6))
    verdict, reasons = evaluate("room_scan", observations, {"gyro_deg": 40})
    assert verdict == "review" and "gyro_video_disagree" in reasons, reasons


def test_motion_values_that_are_not_numbers_are_ignored():
    observations = [Observation(T0 + i * 166, 0, None if i == 0 else 1.0) for i in range(40)]
    for motion in (None, {}, {"gyro_deg": "360"}, {"gyro_deg": True}, {"gyro_deg": float("nan")}, ["gyro_deg"]):
        assert evaluate("room_scan", observations, motion) == ("fail", ["coverage_deg:39", "coverage_low"])


# ---------------------------------------------------------------- the worker: motion, sampling rate


class FakeControl:
    def __init__(self):
        self.verdicts = []

    def post_findings(self, findings):
        return {"results": []}

    def post_check_result(self, session_id, step, verdict, reasons, detector_version, *, attempt, started_at):
        self.verdicts.append((step, verdict, reasons))
        return {"state": "passed"}


class NoFaces:
    backend = "fake"

    def count(self, frame):
        return 0, 0.9


def _state(now, check_state, ended=None, motion=None):
    check = {"step": "room_scan", "state": check_state, "attempt": 1, "started_at": T0, "ended_at": ended}
    if motion is not None:
        check["motion"] = motion
    return {"status": "OPEN", "server_time": now, "sessions": [{"session_id": SESSION, "in_exam": False, "checks": [check]}]}


@pytest.mark.parametrize("motion,expected", [(FULL, "pass"), (None, "fail")])
def test_the_worker_fuses_the_motion_listed_with_the_window(scene, monkeypatch, motion, expected):
    """/worker/state lists the phone's motion (from its complete notes) with the submitted window."""
    control = FakeControl()
    worker = AiWorker(WorkerConfig(api="http://cp", token="t", exam_id="e", tier1=False), control=control)
    view = PhoneView(SESSION, "TR_phone", ScreenCodeMonitor(SESSION), PlacementMonitor(SESSION))
    view.faces = NoFaces()
    now = {"t": T0}
    monkeypatch.setattr("ai_worker.service.now_ms", lambda: now["t"])
    worker.apply_state(_state(now["t"], "in_progress"))
    frames = scan_frames(scene, 2)
    for at, frame in frames:
        worker.phone_frame(view, frame, T0 + 100 + at)
    end = T0 + 100 + frames[-1][0] + 100
    now["t"] = end
    worker.apply_state(_state(end, "submitted", end, motion))
    now["t"] += 2_000
    asyncio.run(worker.post_checks())
    [(step, verdict, reasons)] = control.verdicts
    assert (step, verdict) == ("room_scan", expected), reasons
    assert ("gyro_deg:360" in reasons) == (motion is not None)


def test_the_tracker_keeps_only_numeric_motion():
    tracker = CheckTracker()
    tracker.apply(_state(T0, "submitted", T0 + 1, {"gyro_deg": 355, "note": "x", "max_dps": None})["sessions"], T0, T0)
    assert tracker.window(SESSION, "room_scan").motion == {"gyro_deg": 355}
    tracker.apply(_state(T0, "submitted", T0 + 1, "nope")["sessions"], T0, T0)
    assert tracker.window(SESSION, "room_scan").motion is None


def test_room_scan_samples_faster_and_still_backs_off_under_load():
    worker = AiWorker(WorkerConfig(api="http://cp", token="t", exam_id="e", tier1=False), control=FakeControl())
    phone = service.TrackWork("TR_phone", SESSION, "phone:camera", run=None, closer=lambda at: [])
    laptop = service.TrackWork("TR_cam", SESSION, "laptop:camera", run=None, closer=lambda at: [])
    pacer = Pacer(1.0, 250.0)
    worker.prechecks.apply(_state(T0, "in_progress")["sessions"], T0, T0)
    assert worker._check_interval(phone, pacer) == pytest.approx(1 / 6)
    assert worker._check_interval(laptop, pacer) == pytest.approx(1 / 4)
    pacer.interval = 3.0  # the CPU budget was exceeded: the track backed off threefold
    assert worker._check_interval(phone, pacer) == pytest.approx(3 / 6)


def test_room_scan_rate_is_configurable():
    env = {"WORKER_SERVICE_TOKEN": "t", "AI_WORKER_ROOM_SCAN_FPS": "8", "AI_WORKER_CHECK_FPS": "3"}
    config = config_from(["--exam", "e"], env)
    assert (config.room_scan_fps, config.check_fps) == (8.0, 3.0)
    assert config_from(["--exam", "e"], {"WORKER_SERVICE_TOKEN": "t"}).room_scan_fps == 6.0


def test_the_video_loop_turns_phone_frames_upright_and_samples_a_room_scan_at_six_fps():
    """Frames arrive at 15/s as landscape buffers with rotation 90; inside a room scan window about six a
    second are processed, each upright (portrait)."""
    bgr = np.zeros((48, 64, 3), np.uint8)
    rgb = cv2.cvtColor(bgr, cv2.COLOR_BGR2RGB)
    count = {"n": 0}

    class Stream:
        def __init__(self, track, **kwargs):
            pass

        def __aiter__(self):
            return self

        async def __anext__(self):
            if count["n"] >= 45:
                raise StopAsyncIteration
            count["n"] += 1
            await asyncio.sleep(1 / 15)
            return types.SimpleNamespace(frame=types.SimpleNamespace(width=64, height=48, data=bytearray(rgb.tobytes())), rotation=1)

        async def aclose(self):
            pass

    rtc = types.SimpleNamespace(VideoStream=Stream, VideoBufferType=types.SimpleNamespace(RGB24="RGB24"))
    worker = AiWorker(WorkerConfig(api="http://cp", token="t", exam_id="e", tier1=False), control=FakeControl(), rtc_module=rtc)
    worker.prechecks.apply(_state(T0, "in_progress")["sessions"], service.now_ms(), service.now_ms())
    shapes = []

    async def scenario():
        work = service.TrackWork("TR_phone", SESSION, "phone:camera", run=None, closer=lambda at: [])
        await worker._video(work, object(), lambda frame, at, tier0=True: shapes.append(frame.shape) or [])
    asyncio.run(scenario())
    assert set(shapes) == {(64, 48, 3)}, "upright"
    assert 13 <= len(shapes) <= 21, f"{len(shapes)} of 45 frames (3 s) sampled"
