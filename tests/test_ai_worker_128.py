"""#128 (round-3 red team, redteam3/worker3.py H-J and the round-3 Python judge): the worker side.

- Repeated short mutes: the 12 s mute grace is for the phone's desk camera only (glances); the laptop
  camera, screen share and microphone get 2 s and a muted-share rule, the muted time counts as no
  face on the laptop camera, and the stall state survives a republish of the same session and stream.
- Microphone: watched like the other laptop streams, and digital silence (OS mute, hardware switch)
  for 60 s is a stall; a quiet room's noise floor is not.
- A required laptop camera, screen share or microphone that never reaches the room is reported,
  unless the server reports the loss itself (worker state `streams_lost`).
- Noisy freeze: a still with sensor-like noise or a periodic brightness blip is frozen; a looped clip
  is looped; a live, nearly motionless person is neither. A static desk view is never "frozen".
- Dark or frozen state never carries over a pause or a gap.
"""
from __future__ import annotations

import asyncio
import types

import cv2
import numpy as np

from ai_worker import service
from ai_worker.control import WorkerConfig
from ai_worker.desk_view import MISSING_MS
from ai_worker.findings import FACE_ABSENT, STREAM_STALLED
from ai_worker.service import AiWorker
from ai_worker.stall import (DARK_MS, FROZEN_MS, GAP_RESET_MS, LAPTOP_MUTE_GRACE_MS, MUTE_GRACE_MS, REPUBLISH_KEEP_MS, SILENT_MS, WATCHED, ContentMonitor,
                             SilenceMonitor, StallMonitor, mute_grace)

S = "11111111-1111-1111-1111-111111111111"
LAPTOP = "22222222-2222-2222-2222-222222222222"
T0 = 1_700_000_000_000
H, W = 480, 640


def kinds(findings):
    return [(f.type, f.phase, (f.details or {}).get("reason")) for f in findings]


# ---------------------------------------------------------------- H: repeated short mutes


def test_the_long_mute_grace_is_for_the_phone_desk_camera_only():
    assert mute_grace("phone:camera") == MUTE_GRACE_MS == 12_000
    for stream in ("laptop:camera", "laptop:screen_share", "laptop:microphone"):
        assert mute_grace(stream) == LAPTOP_MUTE_GRACE_MS == 2_000


def _toggle(monitor, seconds, muted_for=11, period=12, start=T0):
    out = []
    for sec in range(seconds):
        at = start + sec * 1000
        muted = (sec % period) < muted_for
        if not muted:
            monitor.frame(at)
        out += monitor.tick(at, True, muted)
    return out


def test_h_eleven_second_mutes_on_the_laptop_camera_are_a_stall_that_stays_open():
    monitor = StallMonitor(S, "TR", "laptop:camera")
    out = _toggle(monitor, 40 * 60)
    starts = [f for f in out if f.phase == "start"]
    assert starts, "repeated 11 s mutes evade nothing any more"
    assert any((f.details or {}).get("reason") == "muted_often" for f in starts) or monitor.stalled
    assert monitor.stalled, "one long episode while the mutes go on"
    # The start/end churn is bounded: once the muted share is high, the episode stays open.
    assert len(starts) <= 5, len(starts)


def test_h_short_mutes_under_2_s_still_add_up():
    monitor = StallMonitor(S, "TR", "laptop:screen_share")
    out = _toggle(monitor, 10 * 60, muted_for=1, period=2)  # half the time muted, each mute 1 s
    assert [f.details for f in out if f.phase == "start"][0]["reason"] == "muted_often"


def test_a_phone_glance_pattern_is_still_not_a_stall():
    monitor = StallMonitor(S, "TR", "phone:camera")
    assert [f for f in _toggle(monitor, 20 * 60, muted_for=5, period=45) if f.phase == "start"] == []


def test_a_single_long_laptop_mute_ends_when_it_is_unmuted():
    monitor = StallMonitor(S, "TR", "laptop:camera")
    out = _toggle(monitor, 120, muted_for=60, period=1000)
    assert kinds(out) == [(STREAM_STALLED, "start", "muted"), (STREAM_STALLED, "end", None)]


class _Idle:
    def __init__(self, track, **_):
        pass

    def __aiter__(self):
        return self

    async def __anext__(self):
        await asyncio.Event().wait()

    async def aclose(self):
        pass


def _worker(state):
    source = types.SimpleNamespace(SOURCE_CAMERA="CAM", SOURCE_MICROPHONE="MIC", SOURCE_SCREENSHARE="SCREEN")
    rtc = types.SimpleNamespace(TrackSource=source, VideoStream=_Idle, AudioStream=_Idle, VideoBufferType=types.SimpleNamespace(RGB24="RGB24"))
    control = types.SimpleNamespace(post_findings=lambda f: {}, state=lambda: state, check_code=lambda *a: {"valid": False})
    worker = AiWorker(WorkerConfig(api="http://x", token="t", exam_id="e", tier1=False), control=control, rtc_module=rtc)
    found = []
    worker.emit = found.extend
    worker.apply_state(state)
    return worker, found


def _state(lost=(), laptop_camera=True, screen=True, microphone=True):
    return {"status": "OPEN", "phone_camera": False, "laptop_camera": laptop_camera, "screen": screen, "microphone": microphone,
            "sessions": [{"session_id": S, "in_exam": True, "desk_view_lost": False, "streams_lost": list(lost)}]}


def _publish(worker, sid, source, muted=False):
    publication = types.SimpleNamespace(sid=sid, source=source, muted=muted, name=None)
    worker._track_subscribed(object(), publication, types.SimpleNamespace(identity=f"{S}:{LAPTOP}:laptop"))
    return publication


def test_h_muted_time_on_the_laptop_camera_is_a_stall_that_survives_a_republish(monkeypatch):
    clock = [T0]
    monkeypatch.setattr(service, "now_ms", lambda: clock[0])
    worker, found = _worker(_state())

    async def scenario():
        publication = _publish(worker, "TR_a", "CAM")
        sid = "TR_a"
        for sec in range(0, 240):
            at = clock[0] = T0 + sec * 1000
            if sec == 120:
                # Unpublish and publish again under a new SID: the stall state must not reset.
                worker._stop_track(sid)
                await asyncio.wait(set(worker.cleanups), timeout=2)
                sid = "TR_b"
                publication = _publish(worker, sid, "CAM")
            muted = (sec % 12) != 11
            publication.muted = muted
            work = worker.tasks[sid]
            if not muted:
                work.stall.frame(at)
            await worker.watch_tick(at)
        monitors = {id(w.stall) for w in worker.tasks.values() if w.kind == "laptop:camera"}
        for key in list(worker.tasks):
            worker._stop_track(key)
        await asyncio.wait(set(worker.cleanups), timeout=2)
        return monitors

    monitors = asyncio.run(scenario())
    assert len(monitors) == 1
    stalled = [f for f in found if f.type == STREAM_STALLED and f.detector == "stream_watchdog"]
    starts = [f for f in stalled if f.phase == "start"]
    assert 1 <= len(starts) <= 5, [(f.phase, (f.details or {}).get("reason")) for f in stalled]
    # Once the muted share is high the episode stays open, also across the republish.
    ends = [f for f in stalled if f.phase == "end" and f.ended_at < T0 + 239_000]
    assert not [f for f in ends if f.ended_at >= T0 + 60_000], "the republish did not reset the stall state"
    # #154 item 1: muted time is the stall's, never FACE_ABSENT (no frame was seen without a face).
    assert not any(f.type == FACE_ABSENT for f in found), "muted time is not face absence"


def test_a_laptop_camera_mute_under_the_grace_is_nothing_yet():
    # #154 item 1: a mute is never counted as no face; under the 2 s grace it is not a stall either.
    worker, found = _worker(_state())

    async def scenario():
        _publish(worker, "TR_a", "CAM", muted=True)
        work = worker.tasks["TR_a"]
        for sec in range(2):  # 0-1 s muted: under the 2 s grace, no stall yet
            await worker.watch_tick(T0 + sec * 1000)
        assert not work.stall.stalled
        for key in list(worker.tasks):
            worker._stop_track(key)
        await asyncio.wait(set(worker.cleanups), timeout=2)

    asyncio.run(scenario())
    assert [f for f in found if f.type in (FACE_ABSENT, STREAM_STALLED)] == []


def test_a_stall_on_a_track_that_never_comes_back_ends_when_it_went_away(monkeypatch):
    clock = [T0]
    monkeypatch.setattr(service, "now_ms", lambda: clock[0])
    worker, found = _worker(_state(lost=["laptop:camera"]))

    async def scenario():
        _publish(worker, "TR_a", "CAM", muted=True)
        for sec in range(0, 10):
            clock[0] = T0 + sec * 1000
            await worker.watch_tick(clock[0])
        worker._stop_track("TR_a")
        await asyncio.wait(set(worker.cleanups), timeout=2)
        for sec in range(10, 10 + REPUBLISH_KEEP_MS // 1000 + 2):
            clock[0] = T0 + sec * 1000
            await worker.watch_tick(clock[0])

    asyncio.run(scenario())
    stalled = [f for f in found if f.type == STREAM_STALLED and f.detector == "stream_watchdog"]
    assert kinds(stalled) == [(STREAM_STALLED, "start", "muted"), (STREAM_STALLED, "end", None)]
    assert stalled[1].ended_at == T0 + 9_000, "ends when the track went away"


# ---------------------------------------------------------------- microphone


def test_j_the_microphone_is_watched():
    assert "laptop:microphone" in WATCHED


def test_a_livekit_muted_microphone_stalls_after_2_s():
    monitor = StallMonitor(S, "TR_mic", "laptop:microphone")
    monitor.tick(T0, True, False)
    monitor.frame(T0, 10)
    out = []
    for sec in range(1, 5):
        out += monitor.tick(T0 + sec * 1000, True, True)
    assert kinds(out) == [(STREAM_STALLED, "start", "muted")], "while muted, the mute grace decides (#133)"


def test_digital_silence_on_the_microphone_is_a_stall_but_a_quiet_room_is_not():
    rng = np.random.default_rng(3)
    for name, make, fires in (
        ("digital zero (OS mute)", lambda: np.zeros(160, np.int16), True),
        ("near zero, no variance", lambda: rng.integers(-1, 2, 160).astype(np.int16), True),
        ("quiet room, noise floor RMS 1.5", lambda: np.round(rng.normal(0, 1.5, 160)).astype(np.int16), False),
        ("quiet room, noise floor RMS 4", lambda: np.round(rng.normal(0, 4, 160)).astype(np.int16), False),
    ):
        monitor = SilenceMonitor(S, "TR_mic")
        out = []
        for ms in range(0, SILENT_MS + 20_000, 10):  # 10 ms frames
            out += monitor.feed(T0 + ms, make(), True)
        assert bool([f for f in out if f.phase == "start"]) == fires, name
        if fires:
            assert out[0].details == {"reason": "silent"} and out[0].started_at == T0
            assert kinds(monitor.feed(T0 + 90_000, (rng.normal(0, 300, 160)).astype(np.int16), True)) == [(STREAM_STALLED, "end", None)]


def test_the_worker_watches_the_microphone_and_its_silence():
    worker, found = _worker(_state())

    async def scenario():
        _publish(worker, "TR_mic", "MIC", muted=True)
        work = worker.tasks["TR_mic"]
        assert work.stall is not None, "the microphone has a watchdog"
        for sec in range(0, 5):
            await worker.watch_tick(T0 + sec * 1000)
        for key in list(worker.tasks):
            worker._stop_track(key)
        await asyncio.wait(set(worker.cleanups), timeout=2)

    asyncio.run(scenario())
    assert any(f.type == STREAM_STALLED and f.phase == "start" and f.evidence and f.evidence[0].stream == "laptop:microphone" for f in found)


# ---------------------------------------------------------------- a required laptop stream never in the room


def _missing(found):
    return [f for f in found if f.type == STREAM_STALLED and (f.details or {}).get("reason") == "missing"]


def test_required_laptop_streams_that_never_reach_the_room_are_missing_after_20_s():
    worker, found = _worker(_state())
    asyncio.run(_ticks(worker, [T0, T0 + MISSING_MS - 1, T0 + MISSING_MS]))
    streams = sorted(f.details["stream"] for f in _missing(found) if f.phase == "start")
    assert streams == ["laptop:camera", "laptop:microphone", "laptop:screen_share"]


def test_streams_the_server_reports_lost_or_not_required_stay_quiet():
    worker, found = _worker(_state(lost=["laptop:camera", "laptop:screen_share"], microphone=False))
    asyncio.run(_ticks(worker, [T0, T0 + MISSING_MS + 5_000]))
    assert _missing(found) == [], "one source of truth: the server's STREAM_LOST"


def test_a_present_laptop_camera_is_not_missing():
    worker, found = _worker(_state(screen=False, microphone=False))

    async def scenario():
        _publish(worker, "TR_cam", "CAM")
        await _ticks(worker, [T0, T0 + MISSING_MS + 5_000], stop=False)
        for key in list(worker.tasks):
            worker._stop_track(key)
        await asyncio.wait(set(worker.cleanups), timeout=2)

    asyncio.run(scenario())
    assert _missing(found) == []


async def _ticks(worker, ticks, stop=True):
    for at in ticks:
        await worker.watch_tick(at)
    if stop:
        for key in list(worker.tasks):
            worker._stop_track(key)
        if worker.cleanups:
            await asyncio.wait(set(worker.cleanups), timeout=2)


# ---------------------------------------------------------------- I: noisy freeze, loops


def _run(frames, stream="laptop:camera", step=1000):
    monitor = ContentMonitor(S, "TR", stream)
    out = []
    for i, frame in enumerate(frames):
        out += monitor.observe(T0 + i * step, frame, True)
    return out


def _noisy(frame, rng, sigma):
    return np.clip(frame.astype(np.float32) + rng.normal(0, sigma, frame.shape), 0, 255).astype(np.uint8)


def _background(seed):
    rng = np.random.default_rng(seed)
    base = cv2.GaussianBlur(rng.integers(0, 255, (H, W, 3)).astype(np.uint8), (0, 0), 12)
    return cv2.normalize(base, None, 50, 190, cv2.NORM_MINMAX).astype(np.float32)


def _person(frame, cx, cy, blink=False):
    cv2.ellipse(frame, (int(cx), int(cy + 210)), (170, 90), 0, 180, 360, (60, 70, 120), -1, lineType=cv2.LINE_AA)
    cv2.ellipse(frame, (int(cx), int(cy)), (70, 92), 0, 0, 360, (140, 160, 200), -1, lineType=cv2.LINE_AA)
    cv2.ellipse(frame, (int(cx), int(cy - 70)), (78, 40), 0, 180, 360, (40, 40, 50), -1, lineType=cv2.LINE_AA)
    for dx in (-28, 28):
        if blink:
            cv2.line(frame, (int(cx + dx - 10), int(cy - 15)), (int(cx + dx + 10), int(cy - 15)), (60, 60, 70), 2, cv2.LINE_AA)
        else:
            cv2.circle(frame, (int(cx + dx), int(cy - 15)), 7, (40, 40, 50), -1, cv2.LINE_AA)
    cv2.ellipse(frame, (int(cx), int(cy + 40)), (22, 4), 0, 0, 360, (80, 80, 150), -1, cv2.LINE_AA)
    return frame


def _live_person(seconds, amp, seed, sigma=3.0):
    """A person sitting still as a webcam sees them: sway and breathing (rhythmic, never metronomic), blinks, sensor noise."""
    rng = np.random.default_rng(seed)
    bg = _background(seed)
    sway = breath = drift = 0.0
    frames = []
    for _ in range(seconds):
        sway += 2 * np.pi / (4.3 * rng.uniform(0.8, 1.2))
        breath += 2 * np.pi / (3.7 * rng.uniform(0.8, 1.2))
        drift = max(-3 * amp, min(3 * amp, drift + rng.normal(0, 0.15 * amp)))
        frame = _person(bg.copy(), W / 2 + amp * np.sin(sway) + drift, H / 2 - 20 + 0.6 * amp * np.sin(breath), blink=rng.random() < 0.1)
        frames.append(_noisy(frame, rng, sigma))
    return frames


def test_i_a_still_with_noise_is_frozen():
    rng = np.random.default_rng(1)
    still = rng.integers(60, 200, size=(H, W, 3)).astype(np.float32)
    photo = _person(_background(3), W / 2, H / 2 - 20)
    for frames in ([_noisy(still, rng, 3) for _ in range(40)],
                   [_noisy(photo, rng, 8) for _ in range(40)]):
        out = _run(frames)
        assert kinds(out) == [(STREAM_STALLED, "start", "frozen")]
        assert out[0].started_at == T0 and out[0].evidence[0].start == T0


def test_i2_a_still_with_a_periodic_brightness_blip_is_frozen():
    rng = np.random.default_rng(1)
    still = rng.integers(60, 200, size=(H, W, 3)).astype(np.float32)
    frames = [np.clip(still + (2 if s % 15 == 0 else 0), 0, 255).astype(np.uint8) for s in range(40)]
    assert kinds(_run(frames)) == [(STREAM_STALLED, "start", "frozen")]


def test_a_still_with_an_exposure_flicker_is_frozen():
    # A global brightness change (auto-exposure, or a blip added on purpose) is not a change of the scene.
    rng = np.random.default_rng(4)
    photo = _person(_background(4), W / 2, H / 2 - 20)
    frames = [_noisy(photo + (15 if (s // 3) % 2 else 0), rng, 3) for s in range(40)]
    assert kinds(_run(frames)) == [(STREAM_STALLED, "start", "frozen")]


def test_a_slow_change_is_not_frozen():
    # A person drifting slowly: too little to tell from one sample to the next, but plain against the reference
    # from 5-10 s before. (Light changing slowly on a flat part of an otherwise still scene is not a change since
    # #148: the photometric match explains it as light, and a still under changing light is frozen.)
    rng = np.random.default_rng(6)
    bg = _background(6)
    assert _run([_noisy(_person(bg.copy(), W / 2 + 0.25 * s, H / 2 - 20), rng, 3) for s in range(60)]) == []


def test_a_live_person_sitting_still_is_never_frozen_or_looped():
    for amp, seed in ((0.5, 0), (1.0, 1), (2.0, 2), (1.0, 3)):
        assert _run(_live_person(120, amp, seed)) == [], (amp, seed)


def test_a_looped_clip_is_looped():
    clip = _live_person(10, 25.0, 11)
    out = _run([clip[i % 10] for i in range(70)])
    assert kinds(out) == [(STREAM_STALLED, "start", "looped")]


def test_a_static_desk_view_is_never_frozen_but_a_dark_one_is_dark():
    # A static desk at a low bitrate decodes to (almost) identical frames: a content test cannot tell it
    # from a still, so the desk view relies on its rotating screen code (judge round 3, frozen_enc.py).
    desk = _background(5).astype(np.uint8)
    assert _run([desk] * 120, stream="phone:camera") == []
    dark = np.zeros((H, W, 3), np.uint8)
    assert kinds(_run([dark] * (DARK_MS // 1000 + 1), stream="phone:camera")) == [(STREAM_STALLED, "start", "dark")]


# ---------------------------------------------------------------- dark or frozen state over a pause (judge round 3)


def test_dark_time_does_not_carry_over_a_pause_or_a_gap():
    dark = np.zeros((H, W, 3), np.uint8)
    monitor = ContentMonitor(S, "TR", "phone:camera")
    for i in range(DARK_MS // 1000 - 2):
        assert monitor.observe(T0 + i * 1000, dark, True) == []
    monitor.close(T0 + 7_500)  # the session left the exam (_close_work)
    for i in range(3):
        assert monitor.observe(T0 + 8_000 + i * 1000, dark, True) == [], "no backdated episode on resume"
    # A gap in the samples starts over too.
    for i in range(3):
        assert monitor.observe(T0 + 120_000 + i * 1000, dark, True) == []
    out = []
    for i in range(3, DARK_MS // 1000 + 1):
        out += monitor.observe(T0 + 120_000 + i * 1000, dark, True)
    assert kinds(out) == [(STREAM_STALLED, "start", "dark")] and out[0].started_at == T0 + 120_000


def test_frozen_time_does_not_carry_over_a_gap():
    rng = np.random.default_rng(2)
    still = rng.integers(60, 200, size=(H, W, 3)).astype(np.uint8)
    monitor = ContentMonitor(S, "TR", "laptop:camera")
    out = []
    for i in range(FROZEN_MS // 1000 - 3):
        out += monitor.observe(T0 + i * 1000, still, True)
    for i in range(5):  # a gap over GAP_RESET_MS (shorter gaps are unchanged time since #133)
        out += monitor.observe(T0 + (FROZEN_MS // 1000 - 4) * 1000 + GAP_RESET_MS + 1_000 + i * 1000, still, True)
    assert out == [], "17 s + 5 s across a long gap is not 20 s frozen"
