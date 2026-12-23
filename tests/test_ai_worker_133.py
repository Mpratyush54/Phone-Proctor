"""#133 / #134 (round-4 red team, redteam4/worker4.py, n3.py, n4.py; judge j4/content_probe.py): the worker side.

- Frame starvation: one frame every 2-14 s on the laptop camera, the microphone, the screen share or the
  desk camera kept every arrival limit happy (15 s for all), reset the frozen check at every sample
  (GAP_RESET_MS 5 s) and fed no face absence. Now each stream has its own arrival limit, a low frame
  rate is a stall (`low_rate`), any laptop camera gap over 2 s counts as no face, and a gap between
  samples is unchanged time (only a gap over GAP_RESET_MS, or leaving the exam, starts over). Honest
  network jitter, a CPU-starved 5 fps webcam, phone glances and a busy worker stay quiet.
- Loops: a replay through noise (sigma 1-3), a shift of up to 2 px, JPEG (q70-q90) or VP8 is looped;
  honest people (swaying, breathing, blinking, moving a lot, under drifting light) and an oscillating
  fan behind a still person are not.
- Sparse sampling (a backed-off Pacer, MAX_INTERVAL_S 5 s) still finds frozen and looped content and
  says so (`sample_gap_ms`).
"""
from __future__ import annotations

import asyncio
import os
import shutil
import subprocess
import tempfile
import types

import cv2
import numpy as np
import pytest

from ai_worker import service
from ai_worker.findings import FACE_ABSENT, STREAM_STALLED
from ai_worker.stall import (FROZEN_MS, GAP_RESET_MS, LOW_RATE_MIN, LOW_RATE_WINDOW_MS, ContentMonitor, StallMonitor,
                             stall_limit)
from test_ai_worker_128 import _publish, _state, _worker

S = "11111111-1111-1111-1111-111111111111"
T0 = 1_700_000_000_000
H, W = 480, 640


def kinds(findings):
    return [(f.type, f.phase, (f.details or {}).get("reason")) for f in findings]


def starts(findings, type_=STREAM_STALLED):
    return [(f.details or {}).get("reason") for f in findings if f.type == type_ and f.phase == "start"]


# ---------------------------------------------------------------- arrival patterns (StallMonitor alone)


def _arrive(stream, times, seconds, muted=lambda ms: False, units=1, busy=()):
    """Frame arrivals at `times` (ms from T0, sorted), a watchdog tick every second (skipped while the worker
    is busy with a frame of this track, as watch_tick skips a locked track)."""
    monitor = StallMonitor(S, "TR", stream)
    out = []
    times = list(times)
    i = 0
    for start, end in busy:
        monitor.busy(T0 + start, T0 + end)
    for tick in range(0, seconds * 1000 + 1, 1000):
        while i < len(times) and times[i] <= tick:
            if not muted(times[i]):
                monitor.frame(T0 + times[i], units)
            i += 1
        if any(start <= tick < end for start, end in busy):
            continue
        out += monitor.tick(T0 + tick, True, muted(tick))
    return out, monitor


def _every(period_ms, seconds, offset=0):
    return range(offset, seconds * 1000, period_ms)


def _jittery(fps, seconds, seed, freeze=(1_000, 2_000), freeze_every_s=10):
    """An honest stream: inter-arrival times around 1/fps (+-50 %), and a network freeze of 1-2 s about every 10 s."""
    rng = np.random.default_rng(seed)
    at, out = 0.0, []
    while at < seconds * 1000:
        out.append(int(at))
        at += 1000 / fps * rng.uniform(0.5, 1.5)
        if rng.random() < 1 / (fps * freeze_every_s):
            at += rng.uniform(*freeze)
    return out


def test_each_stream_has_its_own_arrival_limit():
    assert stall_limit("laptop:camera") <= 3_000
    assert 1_000 <= stall_limit("laptop:microphone") <= 2_000
    assert stall_limit("phone:camera") == 15_000, "glances and the mute grace: as before"
    assert stall_limit("laptop:screen_share") == 15_000, "an idle page may legitimately send about 1 fps"
    for stream, limit in (("laptop:camera", 3_000), ("laptop:microphone", 2_000)):
        monitor = StallMonitor(S, "TR", stream)
        monitor.tick(T0 - 10_000, True, False)
        for ms in range(-10_000, 1, 10):
            monitor.frame(T0 + ms, 10)
        assert monitor.tick(T0 + limit - 1, True, False) == []
        assert kinds(monitor.tick(T0 + limit, True, False)) == [(STREAM_STALLED, "start", "no_frames")], stream


@pytest.mark.parametrize("period", [2_900, 5_000, 5_100, 9_000, 14_000])
def test_k_a_laptop_camera_sending_one_frame_every_few_seconds_is_stalled(period):
    out, monitor = _arrive("laptop:camera", _every(period, 600), 600)
    assert starts(out), period
    assert set(starts(out)) <= {"no_frames", "low_rate"}
    assert len(starts(out)) <= 3, "one long episode, not one per frame"
    assert monitor.stalled


@pytest.mark.parametrize("stream,period", [("laptop:screen_share", 5_000), ("laptop:screen_share", 14_000),
                                           ("phone:camera", 5_000), ("phone:camera", 14_000)])
def test_p_a_screen_share_or_desk_camera_sending_one_frame_every_5_to_14_s_is_stalled(stream, period):
    out, monitor = _arrive(stream, _every(period, 600), 600)
    assert "low_rate" in starts(out) and monitor.stalled, (stream, period)


@pytest.mark.parametrize("period", [1_900, 5_000, 14_000])
def test_o2_a_microphone_delivering_one_audio_frame_every_few_seconds_is_stalled(period):
    out, monitor = _arrive("laptop:microphone", _every(period, 600), 600, units=10)
    assert starts(out) and monitor.stalled, period


def test_the_microphone_rate_is_counted_in_audio_time_not_frames():
    # 100 ms of audio every 100 ms (large frames) is a full rate; 10 ms every 100 ms is not.
    out, _ = _arrive("laptop:microphone", _every(100, 120), 120, units=100)
    assert out == []
    out, _ = _arrive("laptop:microphone", _every(100, 120), 120, units=10)
    assert starts(out) == ["low_rate"]


@pytest.mark.parametrize("seed", range(5))
def test_honest_network_jitter_with_brief_freezes_is_not_a_stall(seed):
    for stream, fps in (("laptop:camera", 15), ("laptop:camera", 30), ("phone:camera", 10), ("laptop:screen_share", 5)):
        out, _ = _arrive(stream, _jittery(fps, 600, seed), 600)
        assert out == [], (stream, fps, kinds(out))


def test_a_cpu_starved_5_fps_webcam_is_not_a_stall():
    for seed in range(5):
        rng = np.random.default_rng(seed)
        times = np.cumsum(rng.uniform(100, 400, 3000)).astype(int)  # 2.5-10 fps, about 4 on average
        out, _ = _arrive("laptop:camera", times[times < 600_000], 600)
        assert out == [], seed


def test_an_idle_screen_share_at_1_fps_or_less_is_not_a_stall():
    for period in (1_000, 2_000):  # 0.5-1 fps, each frame +-50 % late
        out, _ = _arrive("laptop:screen_share", _jittery(1000 / period, 600, period, freeze_every_s=60), 600)
        assert out == [], period


def test_a_bursty_microphone_is_not_a_stall():
    # The event loop is busy now and then: 10 ms frames arrive 50 at a time every 500 ms, or after a 1.5 s hiccup.
    times = [t for t in range(0, 600_000, 500) for _ in range(50)]
    out, _ = _arrive("laptop:microphone", times, 600, units=10)
    assert out == []
    times = [t for t in range(0, 600_000, 1_500) for _ in range(150)]
    out, _ = _arrive("laptop:microphone", times, 600, units=10)
    assert out == []


def test_the_phone_glance_pattern_is_not_a_stall():
    # A phone in switching mode mutes the desk camera for 3-5 s every 45-120 s; frames resume a moment after.
    for seed in range(5):
        rng = np.random.default_rng(seed)
        mutes, at = [], 20_000
        while at < 1_200_000:
            mutes.append((at, at + int(rng.uniform(3_000, 5_000))))
            at += int(rng.uniform(45_000, 120_000))

        def muted(ms):
            return any(a <= ms < b for a, b in mutes)
        frames = [t for t in _jittery(10, 1_200, seed) if not any(a <= t < b + 300 for a, b in mutes)]
        out, _ = _arrive("phone:camera", frames, 1_200, muted=muted)
        assert out == [], (seed, kinds(out))


def test_a_busy_worker_is_not_the_candidates_low_rate():
    # The worker spends 8 s on a frame (a starved worker): frames queued meanwhile are dropped but the
    # last 2 (the stream's capacity) and the frames of the 0.3 s between are read: about 6 a cycle.
    busy, times = [], []
    for start in range(0, 600_000, 8_300):
        busy.append((start, start + 8_000))
        times += [start + 8_000] * 2 + list(range(start + 8_000, start + 8_300, 66))
    out, _ = _arrive("laptop:camera", times, 600, busy=busy)
    assert out == [], kinds(out)


def test_muted_time_is_left_out_of_the_rate():
    monitor = StallMonitor(S, "TR", "phone:camera")
    for ms in range(0, 20_000, 100):
        monitor.frame(T0 + ms)
        if ms % 1000 == 0:
            monitor.tick(T0 + ms, True, False)
    for ms in range(20_000, 24_001, 1000):  # a 4 s glance: no frames
        monitor.tick(T0 + ms, True, ms < 24_000)
    monitor.frame(T0 + 25_000)
    arrived, minimum, start = monitor.rate(T0 + 25_000)
    # (15 s, 25 s] less the mute and its restart slack (20-24.5 s): 5.5 s observed.
    assert start == T0 + 15_000 and arrived == 50  # 15.1-19.9 s and 25 s
    assert minimum == pytest.approx(LOW_RATE_MIN["phone:camera"] * 5_500 / LOW_RATE_WINDOW_MS)


def test_a_new_track_gets_a_moment_for_its_first_frame():
    out, _ = _arrive("laptop:camera", _every(66, 60, offset=4_000), 60)
    assert out == [], "the first frame 4 s after the subscription"
    out, _ = _arrive("laptop:camera", _every(66, 60, offset=6_000), 60)
    assert starts(out) == ["no_frames"]


def test_frames_that_stop_altogether_are_the_arrival_limits_case():
    # The desk camera keeps its 15 s limit: the low-rate rule judges the 10 s up to the latest frame, so a stop is not a low rate.
    out, _ = _arrive("phone:camera", _every(100, 30), 60)
    assert [(f.details["reason"], f.started_at) for f in out if f.phase == "start"] == [("no_frames", T0 + 29_900)]
    assert out[0].evidence[0].end == T0 + 29_900 + 15_100


def test_a_low_rate_episode_ends_when_frames_flow_again():
    times = list(_every(5_000, 60)) + list(_every(66, 120, offset=60_000))
    out, monitor = _arrive("laptop:camera", times, 120)
    assert [f.phase for f in out if f.type == STREAM_STALLED] == ["start", "end"] and not monitor.stalled
    assert out[-1].ended_at >= T0 + 60_000


def test_low_rate_details_say_what_arrived():
    out, _ = _arrive("laptop:camera", _every(2_000, 60), 60)
    [start] = [f for f in out if f.phase == "start"]
    assert start.details["reason"] == "low_rate" and start.details["received"] < start.details["expected_min"] <= LOW_RATE_MIN["laptop:camera"]
    assert start.evidence[0].start == start.started_at and start.evidence[0].end - start.started_at <= LOW_RATE_WINDOW_MS


# ---------------------------------------------------------------- the worker: face absence for gaps, content over gaps


def _photo():
    return _person(_background(3), W / 2, H / 2 - 20)


def _laptop_camera(monkeypatch, frame_at, image, seconds, faces=1, authorized=lambda ms: True):
    """Drive the worker's laptop camera like service.py does (a frame arrival watchdog, Tier 0 samples at most once a
    second, a watch_tick every second) with a fake clock; returns the findings."""
    clock = [T0]
    monkeypatch.setattr(service, "now_ms", lambda: clock[0])
    views = []

    class View(service.LaptopView):
        def __init__(self, *args, **kwargs):
            super().__init__(*args, **kwargs)
            views.append(self)
    monkeypatch.setattr(service, "LaptopView", View)
    worker, found = _worker(_state())

    async def scenario():
        _publish(worker, "TR_a", "CAM")
        work = worker.tasks["TR_a"]
        last = -10 ** 9
        for ms in range(0, seconds * 1000, 100):
            at = clock[0] = T0 + ms
            inside = authorized(ms)
            worker.in_exam = {S} if inside else set()
            if frame_at(ms):
                work.stall.frame(at)
                if ms - last >= 1000 and inside:
                    last = ms
                    found.extend(views[0].monitor.observe(at, faces, 1.0))
                    found.extend(work.content.observe(at, image(ms), True))
            if ms % 1000 == 0:
                await worker.watch_tick(at)
        for key in list(worker.tasks):
            worker._stop_track(key)
        await asyncio.wait(set(worker.cleanups), timeout=2)

    asyncio.run(scenario())
    return found


def test_k_a_face_every_14_s_is_a_stalled_camera_not_face_absence(monkeypatch):
    # #154 item 1: the time between frames was not seen; the trickle is the stall's finding (#133 K).
    found = _laptop_camera(monkeypatch, lambda ms: ms % 14_000 == 0, lambda ms: _photo(), 120)
    assert FACE_ABSENT not in [f.type for f in found if f.phase == "start"]
    assert starts(found), "the camera is stalled"


def test_honest_brief_freezes_feed_no_face_absence(monkeypatch):
    times = set(t - t % 100 for t in _jittery(15, 120, 3))
    found = _laptop_camera(monkeypatch, lambda ms: ms in times, lambda ms: _photo(), 120)
    assert [f for f in found if f.type == FACE_ABSENT] == []
    assert [f for f in found if f.detector == "stream_watchdog"] == []


def test_a_laptop_camera_gap_under_the_stall_limit_is_nothing():
    # #154 item 1: a 2-3 s gap is neither a stall (3 s limit) nor face absence (no frame was seen).
    worker, found = _worker(_state())

    async def scenario():
        _publish(worker, "TR_a", "CAM")
        work = worker.tasks["TR_a"]
        await worker.watch_tick(T0)
        work.stall.frame(T0)
        for ms in (1_000, 2_000, 2_500, 2_900):
            await worker.watch_tick(T0 + ms)
        stalled = work.stall.stalled
        for key in list(worker.tasks):
            worker._stop_track(key)
        await asyncio.wait(set(worker.cleanups), timeout=2)
        return stalled

    assert asyncio.run(scenario()) is False, "not stalled yet (3 s)"
    assert [f for f in found if f.type in (FACE_ABSENT, STREAM_STALLED)] == []


def test_l_a_still_photo_one_frame_every_5_1_s_is_frozen(monkeypatch):
    rng = np.random.default_rng(5)
    photo = _photo()
    found = _laptop_camera(monkeypatch, lambda ms: ms % 5_100 == 0, lambda ms: _noisy(photo, rng, 3), 120)
    assert "frozen" in starts(found)
    frozen = [f for f in found if (f.details or {}).get("reason") == "frozen"][0]
    assert frozen.details["sample_gap_ms"] == 5_100, "a sampling shortfall is reported with the finding"


def test_leaving_the_exam_starts_the_content_check_over(monkeypatch):
    # 15 s of a still, a 20 s pause (out of the exam: no samples), 15 s more: never 20 s frozen in the exam.
    rng = np.random.default_rng(6)
    photo = _photo()
    found = _laptop_camera(monkeypatch, lambda ms: True, lambda ms: _noisy(photo, rng, 3), 50, faces=1,
                           authorized=lambda ms: not 15_000 <= ms < 35_000)
    assert "frozen" not in starts(found)


def test_a_gap_between_samples_is_unchanged_time_but_a_long_one_starts_over():
    rng = np.random.default_rng(2)
    still = rng.integers(60, 200, size=(H, W, 3)).astype(np.uint8)
    monitor = ContentMonitor(S, "TR", "laptop:camera")
    out = []
    for i in range(FROZEN_MS // 1000 - 6):
        out += monitor.observe(T0 + i * 1000, still, True)
    out += monitor.observe(T0 + 40_000, still, True)  # a 26 s gap
    assert kinds(out) == [(STREAM_STALLED, "start", "frozen")] and out[0].started_at == T0
    monitor = ContentMonitor(S, "TR", "laptop:camera")
    out = []
    for i in range(FROZEN_MS // 1000 - 3):
        out += monitor.observe(T0 + i * 1000, still, True)
    for i in range(5):
        out += monitor.observe(T0 + GAP_RESET_MS + 20_000 + i * 1000, still, True)
    assert out == [], "a gap over GAP_RESET_MS starts over"


def test_the_gap_reset_is_well_above_the_slowest_sampling():
    assert GAP_RESET_MS >= 4 * service.MAX_INTERVAL_S * 1000


@pytest.mark.parametrize("step", [3_375, 4_999, 5_000, 5_033, 5_067])
def test_a_fully_backed_off_worker_still_finds_a_frozen_photo(step):
    # content_probe.py gap: the Pacer's MAX_INTERVAL_S is 5 s.
    rng = np.random.default_rng(1)
    photo = _photo()
    monitor = ContentMonitor(S, "TR", "laptop:camera")
    out = []
    for i in range(30):
        out += monitor.observe(T0 + i * step, _noisy(photo, rng, 3), True)
    assert starts(out) == ["frozen"], step
    assert out[0].details["sample_gap_ms"] == step


def test_a_fully_backed_off_worker_still_finds_a_loop():
    clip = list(_person_frames(10, 25.0, 11))
    monitor = ContentMonitor(S, "TR", "laptop:camera")
    out = []
    rng = np.random.default_rng(3)
    for i in range(60):  # a sample every 5 s of a 10 s loop shown through noise
        out += monitor.observe(T0 + i * 5_000, _noisy(clip[(i * 5) % 10], rng, 2), True)
    assert starts(out) == ["looped"]


def test_the_worker_counts_backed_off_samples_and_busy_time(monkeypatch):
    # _process tells the watchdog how long the worker was busy with a frame (its queue was not read).
    clock = [T0]
    monkeypatch.setattr(service, "now_ms", lambda: clock[0])
    worker, _found = _worker(_state())

    def slow(*_args):
        clock[0] += 4_000
        return []

    async def scenario():
        _publish(worker, "TR_a", "CAM")
        work = worker.tasks["TR_a"]
        await worker._process(work, slow, None, T0, False)
        spans = list(work.stall.busy_spans)
        for key in list(worker.tasks):
            worker._stop_track(key)
        await asyncio.wait(set(worker.cleanups), timeout=2)
        return spans

    assert asyncio.run(scenario()) == [(T0, T0 + 4_000)]


def test_the_worker_counts_microphone_arrivals_in_audio_milliseconds(monkeypatch):
    from ai_worker.vad import SpeechMonitor
    worker, _found = _worker(_state())
    clock = [T0]
    monkeypatch.setattr(service, "now_ms", lambda: clock[0])

    class Frames:
        def __init__(self, track, **_):
            self.left = 5

        def __aiter__(self):
            return self

        async def __anext__(self):
            if not self.left:
                raise StopAsyncIteration
            self.left -= 1
            clock[0] += 40
            data = np.zeros(640, np.int16).tobytes()  # 40 ms at 16 kHz
            return types.SimpleNamespace(frame=types.SimpleNamespace(data=data, samples_per_channel=640, sample_rate=16_000))

        async def aclose(self):
            pass

    worker.rtc.AudioStream = Frames
    work = types.SimpleNamespace(session_id=S, stall=StallMonitor(S, "TR_mic", "laptop:microphone"), lock=asyncio.Lock())
    asyncio.run(worker._audio(work, object(), SpeechMonitor(S, service.AUDIO_RATE, "TR_mic")))
    assert sum(units for _, units in work.stall.arrivals) == 200


# ---------------------------------------------------------------- loops through noise, JPEG, VP8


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


def _noisy(frame, rng, sigma):
    return np.clip(frame.astype(np.float32) + rng.normal(0, sigma, frame.shape), 0, 255).astype(np.uint8)


def _jpeg(frame, quality):
    return cv2.imdecode(cv2.imencode(".jpg", frame, [cv2.IMWRITE_JPEG_QUALITY, quality])[1], cv2.IMREAD_COLOR)


def _person_frames(seconds, amp, seed, sigma=3.0, fan=None, light=False, jpeg=None, per_second=1, rock=None, still_after=None):
    """An honest person (tune128.py / content_probe.py): sway and breathing (rhythmic, never metronomic), drift,
    blinks, sensor noise; optionally an oscillating fan behind them (period s, sweep px, radius px), rocking
    (period s, amplitude px, each cycle up to +-jitter longer or shorter; stopping after `still_after` s),
    light drifting over minutes, or a JPEG round trip. A generator: a long sequence never sits in memory."""
    rng = np.random.default_rng(seed)
    bg = _background(seed)
    sway = breath = drift = rocking = 0.0
    for s in range(seconds * per_second):
        sway += 2 * np.pi / (4.3 * per_second * rng.uniform(0.8, 1.2))
        breath += 2 * np.pi / (3.7 * per_second * rng.uniform(0.8, 1.2))
        drift = max(-3 * amp, min(3 * amp, drift + rng.normal(0, 0.15 * amp / per_second)))
        frame = bg * (1 + 0.15 * np.sin(2 * np.pi * s / per_second / 40)) if light else bg.copy()
        if fan is not None:
            period, sweep, radius = fan
            cv2.circle(frame, (int(120 + sweep * (1 + np.sin(2 * np.pi * s / per_second / period)) / 2), 140), radius, (30, 30, 30), -1, cv2.LINE_AA)
        dx = 0.0
        if rock is not None and (still_after is None or s < still_after):
            period, swing, jitter = rock
            rocking += 2 * np.pi / (period * (1 + jitter * rng.uniform(-1, 1)))
            dx = swing * np.sin(rocking)
        frame = _person(frame, W / 2 + amp * np.sin(sway) + drift + dx, H / 2 - 20 + 0.6 * amp * np.sin(breath), blink=rng.random() < 0.1 / per_second)
        frame = _noisy(frame, rng, sigma)
        yield _jpeg(frame, jpeg) if jpeg else frame


def _replay(clip, seconds, seed, sigma=0.0, shift=0.0, jpeg=None):
    rng = np.random.default_rng(seed)
    for s in range(seconds):
        frame = clip[s % len(clip)]
        if shift:
            move = np.float32([[1, 0, rng.uniform(-shift, shift)], [0, 1, rng.uniform(-shift, shift)]])
            frame = cv2.warpAffine(frame, move, (W, H), borderMode=cv2.BORDER_REFLECT)
        if sigma:
            frame = _noisy(frame, rng, sigma)
        yield _jpeg(frame, jpeg) if jpeg else frame


def _run(frames, step=1000):
    monitor = ContentMonitor(S, "TR", "laptop:camera")
    out = []
    for i, frame in enumerate(frames):
        out += monitor.observe(T0 + i * step, frame, True)
    return out


CLIP = None


def _clip():
    global CLIP
    if CLIP is None:
        CLIP = list(_person_frames(10, 25.0, 11))
    return CLIP


@pytest.mark.parametrize("variant", [
    {"sigma": 1}, {"sigma": 3},                                  # n4.py: fresh noise on every replayed frame
    {"sigma": 1, "jpeg": 90}, {"sigma": 1, "jpeg": 70},          # n4.py: through JPEG
    {"sigma": 3, "shift": 0.25}, {"sigma": 3, "shift": 2.0},     # n3.py: a random shift on every frame
    {"sigma": 3, "shift": 2.0, "jpeg": 70},
])
def test_a_replay_through_noise_shifts_and_jpeg_is_looped(variant):
    out = _run(_replay(_clip(), 120, 7, **variant))
    assert starts(out) == ["looped"], variant
    assert out[0].started_at <= T0 + 70_000


def test_a_23_s_replay_through_noise_and_jpeg_is_looped():
    clip = list(_person_frames(23, 25.0, 12))
    assert starts(_run(_replay(clip, 150, 8, sigma=3, shift=1.0, jpeg=80))) == ["looped"]


def _vp8(frames, fps, bitrate):
    """Encode `frames` (at `fps`) with VP8 through ffmpeg and decode them; one frame a second comes back."""
    work = tempfile.mkdtemp()
    path = os.path.join(work, "loop.webm")
    try:
        encoder = subprocess.Popen(["ffmpeg", "-y", "-loglevel", "error", "-f", "rawvideo", "-pix_fmt", "bgr24", "-s", f"{W}x{H}", "-r", str(fps),
                                    "-i", "-", "-c:v", "libvpx", "-b:v", bitrate, "-deadline", "realtime", "-cpu-used", "8", path],
                                   stdin=subprocess.PIPE)
        for frame in frames:
            encoder.stdin.write(np.ascontiguousarray(frame).tobytes())
        encoder.stdin.close()
        assert encoder.wait(timeout=120) == 0
        capture = cv2.VideoCapture(path)
        index = 0
        while True:
            ok, frame = capture.read()
            if not ok:
                break
            if index % fps == 0:
                yield frame
            index += 1
        capture.release()
    finally:
        shutil.rmtree(work, ignore_errors=True)


@pytest.mark.skipif(shutil.which("ffmpeg") is None, reason="ffmpeg (VP8) not installed")
def test_a_replay_through_vp8_is_looped_and_an_honest_person_through_vp8_is_not():
    clip = _clip()
    fps = 10
    replay = _vp8((_noisy(clip[(i // fps) % 10], np.random.default_rng(i), 2) for i in range(100 * fps)), fps, "250k")
    assert starts(_run(replay)) == ["looped"]
    honest = _vp8(_person_frames(100, 25.0, 24, per_second=fps), fps, "250k")  # moving a lot: the loop check runs
    assert starts(_run(honest)) == []


@pytest.mark.parametrize("amp,seed", [(0.5, 0), (2.0, 1), (8.0, 2), (25.0, 13)])
def test_honest_people_are_never_looped_or_frozen(amp, seed):
    assert starts(_run(_person_frames(180, amp, seed))) == [], (amp, seed)


def test_honest_people_under_drifting_light_or_jpeg_are_never_looped():
    assert starts(_run(_person_frames(180, 1.0, 21, light=True))) == []
    assert starts(_run(_person_frames(150, 25.0, 23, jpeg=75))) == []


def _smooth_clip(seconds, fps):
    """A clip of a person moving smoothly, recorded at `fps`: replayed, its period is not a whole number of samples."""
    bg = _background(0)
    clip = []
    for i in range(int(seconds * fps)):
        t = i / fps
        cx = W / 2 + 25 * np.sin(2 * np.pi * t / 4.3) + 10 * np.sin(2 * np.pi * t / 7.1)
        clip.append(_person(bg.copy(), cx, H / 2 - 20 + 6 * np.sin(2 * np.pi * t / 3.7), blink=(i % 50) < 3).astype(np.uint8))
    return clip


def test_a_replay_sampled_off_its_own_frame_grid_is_looped():
    # A 10.4 s clip at 15 fps, sampled about once a second (+-70 ms, as the Pacer takes the next frame).
    clip = _smooth_clip(10.4, 15)
    rng = np.random.default_rng(2)
    frames = (_noisy(clip[int((s * 1000 + rng.uniform(-70, 70)) * 15 / 1000) % len(clip)], rng, 2) for s in range(150))
    assert starts(_run(frames)) == ["looped"]


@pytest.mark.parametrize("period,swing", [(4, 15), (4, 30), (6, 30)])
def test_a_person_who_rocks_and_then_sits_still_is_not_a_loop(period, swing):
    # content_probe.py rock_then_still (strictly periodic for 30 s): a still person matches themselves at any
    # lag, so a loop being followed ends when the candidate stops moving.
    assert starts(_run(_person_frames(150, 0.5, 3, rock=(period, swing, 0.0), still_after=30))) == []


@pytest.mark.parametrize("period,swing,seed", [(4, 15, 6), (4, 30, 6), (6, 30, 6), (4, 30, 12), (8, 30, 4)])
def test_a_person_rocking_rhythmically_but_not_like_a_metronome_is_not_a_loop(period, swing, seed):
    # Each cycle up to 15 % longer or shorter: some poses recur closely, but not sample after sample at one lag.
    assert starts(_run(_person_frames(150, 0.5, seed, rock=(period, swing, 0.15)))) == []


def _two_fans(seconds, seed, period, sweep, radius):
    """A still person between two things swinging at the sides behind them (a fan each side, a pendulum clock...)."""
    rng = np.random.default_rng(seed)
    bg = _background(seed)
    sway = breath = 0.0
    for s in range(seconds):
        sway += 2 * np.pi / (4.3 * rng.uniform(0.8, 1.2))
        breath += 2 * np.pi / (3.7 * rng.uniform(0.8, 1.2))
        frame = bg.copy()
        x = 150 + sweep * (1 + np.sin(2 * np.pi * s / period)) / 2
        cv2.circle(frame, (int(x), 200), radius, (30, 30, 30), -1, cv2.LINE_AA)
        cv2.circle(frame, (int(W - x), 280), radius, (220, 220, 220), -1, cv2.LINE_AA)
        frame = _person(frame, W / 2 + np.sin(sway), H / 2 - 20 + 0.6 * np.sin(breath), blink=rng.random() < 0.1)
        yield _noisy(frame, rng, 3)


@pytest.mark.parametrize("fan", [(12, 200, 80), (8, 160, 70)])
def test_134_things_swinging_at_both_sides_of_a_still_person_are_not_a_loop(fan):
    # Most of the central area moves and repeats, but not its centre column, where the candidate sits.
    assert starts(_run(_two_fans(150, 0, *fan))) == [], fan


@pytest.mark.parametrize("fan,seed", [((10, 160, 60), 0), ((12, 160, 60), 1), ((16, 160, 60), 2), ((8, 100, 40), 3)])
def test_134_an_oscillating_fan_behind_a_still_person_is_not_a_loop(fan, seed):
    # content_probe.py fan: the background repeats, the person in front of it does not.
    assert starts(_run(_person_frames(180, 1.0, seed, fan=fan))) == [], fan
