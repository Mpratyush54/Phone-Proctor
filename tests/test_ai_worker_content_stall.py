"""#121 (round-2 red team): a camera track that keeps delivering frames whose content never changes
(a frozen or replayed still) or that are dark (a privacy shutter) raises STREAM_STALLED with its own
reason. Live cameras always carry sensor noise, so near-zero change for long is not a live scene.
The check runs on the laptop webcam and the phone's back camera only, never on the screen share,
whose idle exam page legitimately does not change."""

from __future__ import annotations

import asyncio

import numpy as np

from ai_worker.control import WorkerConfig
from ai_worker.service import AiWorker
from ai_worker.stall import CONTENT_WATCHED, DARK_MS, FROZEN_MS, ContentMonitor

SESSION = "55555555-5555-4555-8555-555555555555"
T0 = 1_700_000_000_000


def scene(seed=0, height=480, width=640):
    rng = np.random.default_rng(seed)
    base = rng.integers(40, 220, (height // 16, width // 16, 3), dtype=np.uint8)
    return np.kron(base, np.ones((16, 16, 1), np.uint8))


def live(frame, seed, noise=3.0):
    """The same scene as a live camera sees it: sensor noise on every frame."""
    rng = np.random.default_rng(seed)
    return np.clip(frame.astype(np.float32) + rng.normal(0, noise, frame.shape), 0, 255).astype(np.uint8)


def kinds(findings):
    return [(f.type, f.phase, (f.details or {}).get("reason")) for f in findings]


def test_identical_frames_for_long_raise_stream_stalled_frozen_and_end_when_the_scene_lives_again():
    monitor = ContentMonitor(SESSION, "TR_cam", "laptop:camera")
    still = scene()
    out = []
    steps = FROZEN_MS // 1000
    for i in range(steps + 1):
        out += monitor.observe(T0 + i * 1000, still, True)
    assert kinds(out) == [("STREAM_STALLED", "start", "frozen")]
    assert out[0].started_at == T0, "frozen since the first unchanged frame"
    assert out[0].evidence and out[0].evidence[0].stream == "laptop:camera"
    # Fresh noise on the same picture is no longer taken for life (#128): the scene itself has to change.
    assert monitor.observe(T0 + (steps + 1) * 1000, live(still, 1), True) == []
    end = monitor.observe(T0 + (steps + 2) * 1000, live(scene(9), 1), True)
    assert kinds(end) == [("STREAM_STALLED", "end", None)]


def test_a_live_but_motionless_scene_never_counts_as_frozen():
    monitor = ContentMonitor(SESSION, "TR_phone", "phone:camera")
    still = scene(2)
    out = []
    for i in range(3 * FROZEN_MS // 1000):
        out += monitor.observe(T0 + i * 1000, live(still, i, noise=1.5), True)
    assert out == []


def test_dark_frames_raise_stream_stalled_dark_including_noisy_black():
    for noise in (0, 4):
        monitor = ContentMonitor(SESSION, "TR_phone", "phone:camera")
        rng = np.random.default_rng(noise)
        out = []
        for i in range(DARK_MS // 1000 + 1):
            frame = rng.integers(0, noise + 1, (480, 640, 3), dtype=np.uint8) if noise else np.zeros((480, 640, 3), np.uint8)
            out += monitor.observe(T0 + i * 1000, frame, True)
        assert kinds(out) == [("STREAM_STALLED", "start", "dark")], noise
        assert kinds(monitor.observe(T0 + 60_000, live(scene(), 3), True)) == [("STREAM_STALLED", "end", None)]


def test_short_freezes_and_unauthorized_time_do_not_count():
    monitor = ContentMonitor(SESSION, "TR_cam", "laptop:camera")
    still = scene(4)
    out = []
    for i in range(FROZEN_MS // 1000 - 2):
        out += monitor.observe(T0 + i * 1000, still, True)
    # The scene changes before FROZEN_MS (a gap between samples is unchanged time since #133, so no gap here).
    out += monitor.observe(T0 + (FROZEN_MS // 1000 - 2) * 1000, scene(9), True)
    for i in range(FROZEN_MS // 1000 + 5):
        out += monitor.observe(T0 + 40_000 + i * 1000, still, False)
    assert out == []
    # Leaving the exam closes an open episode.
    for i in range(FROZEN_MS // 1000 + 1):
        out += monitor.observe(T0 + 100_000 + i * 1000, still, True)
    assert kinds(out) == [("STREAM_STALLED", "start", "frozen")]
    assert kinds(monitor.observe(T0 + 200_000, still, False)) == [("STREAM_STALLED", "end", None)]


def test_the_check_watches_the_cameras_but_never_the_screen_share():
    assert CONTENT_WATCHED == frozenset({"laptop:camera", "phone:camera"})


class Control:
    def post_findings(self, findings):
        return {"results": []}


def test_the_worker_runs_the_content_check_on_sampled_camera_frames():
    worker = AiWorker(WorkerConfig(api="http://cp", token="t", exam_id="e", tier1=False), control=Control())
    worker.in_exam = {SESSION}

    async def scenario():
        cam = worker._start("TR_cam", SESSION, "laptop:camera", lambda w: asyncio.sleep(3600), lambda at: [])
        worker._watch(cam, object())
        screen = worker._start("TR_screen", SESSION, "laptop:screen_share", lambda w: asyncio.sleep(3600), lambda at: [])
        worker._watch(screen, object())
        assert cam.content is not None and screen.content is None, "the screen share has no content check"
        still = scene(5)
        out = []
        for i in range(FROZEN_MS // 1000 + 1):
            out += worker._frame(cam, lambda frame, at, tier0: [], still, T0 + i * 1000, True)
        closed = cam.closer(T0 + 60_000)
        for work in (cam, screen):
            work.task.cancel()
        return out, closed

    out, closed = asyncio.run(scenario())
    assert kinds(out) == [("STREAM_STALLED", "start", "frozen")]
    assert ("STREAM_STALLED", "end", None) in kinds(closed), "the episode closes with the track"
