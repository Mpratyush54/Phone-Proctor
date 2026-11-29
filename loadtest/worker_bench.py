"""Local synthetic AI worker benchmark: CPU per candidate and candidates per core (#127).

    python loadtest/worker_bench.py [--candidates 6] [--seconds 30] [--fps 15] [--sample-fps 1]
        [--code ai_worker parent dir] [--out result.json]

Runs the real AiWorker (Tier 0, the per-sample detectors that set the per-candidate cost) on N
synthetic candidates, each with a 640x480 webcam (a drawn face) and a 640x480 phone desk view (a
keyboard and the screen code), every track delivering --fps frames per second. A stand-in for the
LiveKit SDK delivers each frame the way the SDK does for the format the worker asks for: the
decoder's I420 picture is converted (RGB24: a colour conversion; I420: a plane copy) and copied
into Python, for every frame, sampled or not. WebRTC's VP8 decoding is the same for both and is
not in the loop; --decode-clip measures it separately with ffmpeg (libvpx, one thread) so the
total per candidate can be stated.

--code points at a directory holding another version of the `ai_worker` package (for example a
`git archive` of an older commit), so the same benchmark measures before and after. The process's
CPU time (all threads) over the measured wall time gives cores in use; samples per second shows
whether the worker kept up (if not, the pacer backed off and the run is saturated: use fewer
candidates). Synthetic images only.

--tier1 (#154 item 4) also runs Tier 1, with every session's risk above its trigger as in the AWS
runs ("Tier 1 busy on every candidate"), and --cores N pins the process to N logical cores (one
shard per vCPU on AWS; unpinned, Tier 1's threads spread over the machine and nothing saturates).
The result then says whether the light checks kept their rate: Tier 0 samples (`tier0_ratio`),
face counts, frozen/dark checks and screen-code reads per second against one per track per
second, watchdog (stall) ticks per second, the event loop's lag, Tier 1 frames per second, and
the worker's own health signal (`AiWorker.health()`, when the measured code has one).
"""

from __future__ import annotations

import argparse
import asyncio
import json
import os
import subprocess
import sys
import tempfile
import time
import types
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parents[1]


def frames(n: int) -> tuple[list[np.ndarray], list[np.ndarray]]:
    import cv2
    sys.path.insert(0, str(ROOT / "loadtest"))
    from gen_clips import phone, webcam
    cams = list(webcam(1, n))
    qr = cv2.QRCodeEncoder.create().encode("PPSC1:ABCDEF")
    qr = cv2.cvtColor(cv2.resize(qr, None, fx=5, fy=5, interpolation=cv2.INTER_NEAREST), cv2.COLOR_GRAY2BGR)
    desks = []
    for frame in phone(n):
        y, x = 60, 320 - qr.shape[1] // 2
        frame[y:y + qr.shape[0], x:x + qr.shape[1]] = qr  # the screen code on the laptop screen
        desks.append(frame)
    return cams, desks


class Decoder:
    """Stand-in for WebRTC's VP8 decoding (#154): `ms` of OpenCV work per delivered frame on a thread
    of its own, outside the GIL like the SDK's decoder threads, so a pinned run carries the decode
    load an AWS shard carries (1.30-1.35 ms per 640x480 frame, §12). Frames the worker never reads
    are decoded too: the SFU sends every frame."""

    def __init__(self, ms: float) -> None:
        import threading
        import cv2
        self.ms, self.pending, self.cond = ms, 0, threading.Condition()
        self.image = np.random.default_rng(3).integers(0, 255, (480, 640, 3), dtype=np.uint8)
        started = time.perf_counter()
        for _ in range(20):
            cv2.GaussianBlur(self.image, (5, 5), 0)
        self.reps = max(1, round(ms / ((time.perf_counter() - started) * 1000 / 20))) if ms > 0 else 0
        if self.reps:
            threading.Thread(target=self.run, daemon=True).start()

    def frames(self, n: int) -> None:
        if self.reps:
            with self.cond:
                self.pending += n
                self.cond.notify()

    def run(self) -> None:
        import cv2
        while True:
            with self.cond:
                while not self.pending:
                    self.cond.wait()
                self.pending -= 1
            for _ in range(self.reps):
                cv2.GaussianBlur(self.image, (5, 5), 0)


def fake_rtc(cams: list[np.ndarray], desks: list[np.ndarray], fps: float, stats: dict, decoder: "Decoder | None" = None):
    import cv2
    I420, RGB24 = 5, 4
    i420 = {"cam": [cv2.cvtColor(f, cv2.COLOR_BGR2YUV_I420) for f in cams], "desk": [cv2.cvtColor(f, cv2.COLOR_BGR2YUV_I420) for f in desks]}

    class VideoStream:
        def __init__(self, track, format=None, capacity=0, **_):
            self.track, self.format, self.k = track, format, 0
            self.next_at = time.monotonic()

        def __aiter__(self):
            return self

        async def __anext__(self):
            self.next_at += 1.0 / fps
            delay = self.next_at - time.monotonic()
            if delay > 0:
                await asyncio.sleep(delay)
            elif decoder is not None and delay < -2.0 / fps:
                # The SDK's queue keeps the newest two frames: frames the worker was too busy to read
                # were decoded and dropped, not delivered late (only with --decode-ms; older runs unchanged).
                missed = int(-delay * fps)
                decoder.frames(missed)
                self.next_at += missed / fps
            if decoder is not None:
                decoder.frames(1)
            planes = i420[self.track][self.k % len(i420[self.track])]
            self.k += 1
            stats["frames"] += 1
            # What the SDK does for every frame: convert from the decoder's I420 in the FFI, then
            # copy the result into a Python bytearray (VideoFrame._from_owned_info).
            if self.format == RGB24:
                data = bytearray(cv2.cvtColor(planes, cv2.COLOR_YUV2RGB_I420).tobytes())
                kind, = (RGB24,)
            else:
                data = bytearray(np.copy(planes).tobytes())
                kind = I420
            return types.SimpleNamespace(frame=types.SimpleNamespace(type=kind, width=640, height=480, data=data))

        async def aclose(self):
            pass

    return types.SimpleNamespace(
        TrackSource=types.SimpleNamespace(SOURCE_CAMERA="CAM", SOURCE_MICROPHONE="MIC", SOURCE_SCREENSHARE="SCREEN"),
        VideoBufferType=types.SimpleNamespace(RGB24=RGB24, I420=I420, NV12=10),
        VideoQuality=types.SimpleNamespace(VIDEO_QUALITY_LOW=0), VideoStream=VideoStream, AudioStream=VideoStream)


def decode_ms(seconds: int = 20) -> float | None:
    """VP8 decode time per 640x480 frame (ffmpeg/libvpx, one thread) on a synthetic webcam clip."""
    import shutil
    ffmpeg = shutil.which("ffmpeg")
    if not ffmpeg:
        return None
    sys.path.insert(0, str(ROOT / "loadtest"))
    from gen_clips import encode, webcam
    with tempfile.TemporaryDirectory() as tmp:
        clip = Path(tmp) / "cam.ivf"
        encode(webcam(1, 15 * seconds), 640, 480, 15, 600, 30, clip, ffmpeg)
        out = subprocess.run([ffmpeg, "-hide_banner", "-benchmark", "-threads", "1", "-c:v", "libvpx", "-i", str(clip), "-f", "null", "-"],
                             capture_output=True, text=True)
        for line in out.stderr.splitlines():
            if line.startswith("bench:") and "utime=" in line:
                utime = float(line.split("utime=")[1].split("s")[0])
                return round(utime * 1000 / (15 * seconds), 3)
    return None


async def lag_probe(stop: asyncio.Event, out: list[float]) -> None:
    """Event loop lag: how late a 100 ms sleep wakes (the watchdog and every frame loop share this loop)."""
    while not stop.is_set():
        started = time.monotonic()
        await asyncio.sleep(0.1)
        out.append(max(0.0, time.monotonic() - started - 0.1))


async def run(args) -> dict:
    import psutil
    from ai_worker.control import WorkerConfig
    from ai_worker.service import AiWorker
    if args.tier1:
        sys.path.insert(0, str(ROOT / "loadtest"))
        import worker_shard
        worker_shard.instrument()  # per-detector calls and milliseconds, as in the AWS runs
    cams, desks = frames(30)
    stats = {"frames": 0}
    rtc = fake_rtc(cams, desks, args.fps, stats, Decoder(args.decode_ms) if args.decode_ms > 0 else None)
    control = types.SimpleNamespace(post_findings=lambda f: {}, state=lambda: {}, check_code=lambda *a, **k: {"valid": True, "stale": False},
                                    post_still=lambda *a, **k: {})
    fields = {"api": "http://bench", "token": "t", "exam_id": "bench", "tier1": bool(args.tier1), "sample_fps": args.sample_fps}
    if "cv_threads" in WorkerConfig.__dataclass_fields__:
        fields["cv_threads"] = args.cv_threads
    worker = AiWorker(WorkerConfig(**fields), control=control, rtc_module=rtc)
    sessions = [f"00000000-0000-4000-8000-{i:012x}" for i in range(args.candidates)]
    # --tier1: every session's risk is above the trigger, so Tier 1 runs on every candidate.
    risk = 10.0 if args.tier1 else 0.0
    worker.apply_state({"status": "OPEN", "sessions": [{"session_id": s, "in_exam": True, "risk": risk} for s in sessions]})
    device = "22222222-2222-2222-2222-222222222222"
    for i, session in enumerate(sessions):
        for kind, track, sid in (("laptop", "cam", f"TR_cam_{i}"), ("phone", "desk", f"TR_desk_{i}")):
            publication = types.SimpleNamespace(sid=sid, source="CAM", muted=False, name="phone-back" if kind == "phone" else None,
                                                set_video_quality=lambda q: None, set_subscribed=lambda v: None)
            worker._track_subscribed(track, publication, types.SimpleNamespace(identity=f"{session}:{device}:{kind}"))
    me = psutil.Process()
    ticks = {"n": 0}
    original_tick = worker.watch_tick

    async def counted_tick(at):
        ticks["n"] += 1
        return await original_tick(at)
    worker.watch_tick = counted_tick
    stop = asyncio.Event()
    lags: list[float] = []
    health: list[dict] = []

    async def health_loop():
        while not stop.is_set():
            await asyncio.sleep(1.0)
            if hasattr(worker, "health"):
                health.append(dict(worker.health()))
    side = [asyncio.create_task(worker._watchdog(stop)), asyncio.create_task(lag_probe(stop, lags)), asyncio.create_task(health_loop())]
    await asyncio.sleep(args.warmup)
    times0 = snapshot_times()
    lags.clear()
    health.clear()
    ticks0, t1_0 = ticks["n"], worker.counters["tier1_samples"]
    cpu0, wall0, samples0, frames0 = sum(me.cpu_times()[:2]), time.monotonic(), worker.counters["samples"], stats["frames"]
    await asyncio.sleep(args.seconds)
    cpu1, wall1, samples1, frames1 = sum(me.cpu_times()[:2]), time.monotonic(), worker.counters["samples"], stats["frames"]
    ticks1, t1_1, times1 = ticks["n"], worker.counters["tier1_samples"], snapshot_times()
    stop.set()
    for task in side:
        task.cancel()
    for key in list(worker.tasks):
        worker._stop_track(key)
    if worker.cleanups:
        await asyncio.wait(set(worker.cleanups), timeout=5)
    worker.outbox.shutdown()
    wall = wall1 - wall0
    cores = (cpu1 - cpu0) / wall
    expected = 2 * args.candidates * args.sample_fps
    import cv2
    detectors = {}
    for label, (calls, ms) in times1.items():
        c0, m0 = times0.get(label, (0, 0.0))
        if calls - c0:
            detectors[label] = {"calls_per_s": round((calls - c0) / wall, 2), "ms_per_call": round((ms - m0) / (calls - c0), 1)}
    lags.sort()
    extra: dict = {}
    if args.tier1 or health:
        rate = lambda label: detectors.get(label, {}).get("calls_per_s", 0.0)  # noqa: E731
        extra = {
            "tier0_ratio": round((samples1 - samples0) / wall / expected, 3) if expected else None,
            # Each light check's rate against one sample per track per second (sample_fps).
            "light_checks_per_s": {"face_count": rate("tier0_face_count"), "frozen_dark": rate("frozen_check"), "qr_read": rate("qr_read"),
                                   "expected_each": args.candidates * args.sample_fps, "stall_ticks": round((ticks1 - ticks0) / wall, 2)},
            "tier1_frames_per_s": round((t1_1 - t1_0) / wall, 2),
            "loop_lag_ms": {"p50": round(1000 * lags[len(lags) // 2], 1) if lags else None, "max": round(1000 * lags[-1], 1) if lags else None},
            "detectors": detectors}
        if health:
            extra["health"] = {"last": health[-1], "behind_share": round(sum(1 for h in health if h.get("behind")) / len(health), 2),
                               "first_behind_s": next((i + 1 for i, h in enumerate(health) if h.get("behind")), None)}
    return {"candidates": args.candidates, "fps": args.fps, "sample_fps": args.sample_fps, "opencv_threads": cv2.getNumThreads(),
            "seconds": round(wall, 1), "cores": round(cores, 3), "frames_per_s": round((frames1 - frames0) / wall, 1),
            "samples_per_s": round((samples1 - samples0) / wall, 2), "samples_expected_per_s": expected,
            "cpu_ms_per_candidate_s": round(cores * 1000 / args.candidates, 1),
            "candidates_per_core_excl_decode": round(args.candidates / cores, 1) if cores else None,
            "tier1": bool(args.tier1), "cores_pinned": args.cores, "decode_ms_simulated": args.decode_ms, **extra}


def snapshot_times() -> dict:
    """worker_shard.py's per-detector [calls, ms] (empty when not instrumented)."""
    module = sys.modules.get("worker_shard")
    if module is None:
        return {}
    with module.LOCK:
        return {k: tuple(v) for k, v in module.TIMES.items()}


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--candidates", type=int, default=6)
    parser.add_argument("--seconds", type=float, default=30)
    parser.add_argument("--warmup", type=float, default=8)
    parser.add_argument("--fps", type=float, default=15)
    parser.add_argument("--sample-fps", type=float, default=1.0)
    parser.add_argument("--cv-threads", type=int, default=1)
    parser.add_argument("--tier1", action="store_true", help="run Tier 1 on every candidate (risk above the trigger)")
    parser.add_argument("--cores", type=int, default=0, help="pin the process to this many logical cores (0: all)")
    parser.add_argument("--decode-ms", type=float, default=0.0, help="simulated VP8 decode per delivered frame, on its own thread (0: none)")
    parser.add_argument("--code", default=None, help="directory containing the ai_worker package to measure")
    parser.add_argument("--decode-clip", action="store_true", help="also measure VP8 decode per frame with ffmpeg")
    parser.add_argument("--out", default=None)
    args = parser.parse_args()
    if args.cores:
        import psutil
        # The last cores: core 0 takes most interrupts and system work.
        count = psutil.cpu_count() or args.cores
        psutil.Process().cpu_affinity(list(range(max(0, count - args.cores), count)))
    sys.path.insert(0, str(ROOT))
    if args.code:
        sys.path.insert(0, os.path.abspath(args.code))
    import logging
    logging.basicConfig(level=logging.ERROR)
    result = asyncio.run(run(args))
    import ai_worker
    result["code"] = str(Path(ai_worker.__file__).resolve().parent)
    if args.decode_clip:
        ms = decode_ms()
        result["vp8_decode_ms_per_frame"] = ms
        if ms:
            # Decoding every frame of both tracks happens in WebRTC whatever the worker samples.
            decode_cores = ms * args.fps * 2 / 1000
            per_candidate = result["cores"] / args.candidates + decode_cores
            result["candidates_per_core_incl_decode"] = round(1 / per_candidate, 1)
    print(json.dumps(result, indent=1))
    if args.out:
        Path(args.out).write_text(json.dumps(result, indent=1))


if __name__ == "__main__":
    main()
