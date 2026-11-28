"""Run the AI worker under measurement, optionally as one shard of several (load tests only).

    WORKER_SERVICE_TOKEN=... python loadtest/worker_shard.py --api URL --exam EXAM_ID \
        [--shard 0/1] [--sample-fps 1] [--stats out/worker-0.jsonl] [--tier1 1]

The product worker (ai_worker/service.py) joins the exam room once and subscribes to every
candidate track. Sharding is not a product feature yet; here a thin wrapper around the LiveKit
module turns auto-subscribe off and subscribes only to the participants whose session id hashes
to this shard, which is the change the capacity report recommends for more than one worker core.

Every --stats-every s (default 10) one JSON line: process CPU % (all threads, including WebRTC
decoding), RSS, tracks by kind, samples, findings, and per detector the calls and milliseconds
spent (YuNet face count, QR read, placement comparison, VAD, NanoDet, SFace, head pose).
"""

from __future__ import annotations

import argparse
import asyncio
import functools
import hashlib
import json
import logging
import os
import sys
import threading
import time
import types
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

TIMES: dict[str, list[float]] = {}
LOCK = threading.Lock()


def timed(owner, name: str, label: str) -> None:
    original = getattr(owner, name)

    @functools.wraps(original)
    def wrapper(*args, **kwargs):
        started = time.perf_counter()
        try:
            return original(*args, **kwargs)
        finally:
            ms = (time.perf_counter() - started) * 1000
            with LOCK:
                slot = TIMES.setdefault(label, [0, 0.0])
                slot[0] += 1
                slot[1] += ms
    setattr(owner, name, wrapper)


def instrument() -> None:
    from ai_worker import faces, identity, objects, placement, screen_code, vad, headpose, tier1
    timed(faces.FaceCounter, "count", "tier0_face_count")
    timed(screen_code.QrReader, "read", "qr_read")
    timed(placement.ViewComparator, "changed", "placement_compare")
    timed(vad.SpeechMonitor, "feed", "vad_feed")
    timed(objects.ObjectDetector, "detect", "objects_detect")
    timed(identity.FaceAnalyzer, "faces", "yunet_faces")
    timed(identity.FaceAnalyzer, "embed", "sface_embed")
    # head_pose is imported by name into tier1; patch it there.
    original = tier1.head_pose if hasattr(tier1, "head_pose") else headpose.head_pose

    def head_pose(*a, **k):
        started = time.perf_counter()
        try:
            return original(*a, **k)
        finally:
            with LOCK:
                slot = TIMES.setdefault("head_pose", [0, 0.0])
                slot[0] += 1
                slot[1] += (time.perf_counter() - started) * 1000
    if hasattr(tier1, "head_pose"):
        tier1.head_pose = head_pose


def shard_rtc(index: int, total: int):
    """livekit.rtc with Room.connect subscribing only to this shard's candidates."""
    from livekit import rtc

    def mine(identity: str) -> bool:
        session = identity.split(":")[0]
        return int(hashlib.sha1(session.encode()).hexdigest()[:8], 16) % total == index

    class ShardRoom(rtc.Room):
        async def connect(self, url, token, options=None):
            def take(publication, participant):
                if mine(participant.identity):
                    publication.set_subscribed(True)
            self.on("track_published", take)
            await super().connect(url, token, rtc.RoomOptions(auto_subscribe=False))
            for participant in self.remote_participants.values():
                for publication in participant.track_publications.values():
                    take(publication, participant)

    module = types.SimpleNamespace(**{k: getattr(rtc, k) for k in dir(rtc) if not k.startswith("__")})
    module.Room = ShardRoom
    return module


async def stats_loop(worker, path: str, every: float, stop: asyncio.Event) -> None:
    import psutil
    me = psutil.Process()
    me.cpu_percent()
    last_times: dict[str, list[float]] = {}
    last_counters = dict(worker.counters)
    Path(path).parent.mkdir(parents=True, exist_ok=True)
    with open(path, "a") as out:
        while not stop.is_set():
            try:
                await asyncio.wait_for(stop.wait(), timeout=every)
            except asyncio.TimeoutError:
                pass
            with LOCK:
                snapshot = {k: list(v) for k, v in TIMES.items()}
            detectors = {}
            for label, (calls, ms) in snapshot.items():
                pc, pm = last_times.get(label, [0, 0.0])
                if calls - pc:
                    detectors[label] = {"calls_per_s": round((calls - pc) / every, 2), "ms_per_call": round((ms - pm) / (calls - pc), 2),
                                        "busy_pct": round((ms - pm) / every / 10, 1)}
            last_times = snapshot
            counters = dict(worker.counters)
            delta = {k: v - last_counters.get(k, 0) for k, v in counters.items() if v - last_counters.get(k, 0)}
            last_counters = counters
            kinds = {}
            for work in worker.tasks.values():
                kinds[work.kind] = kinds.get(work.kind, 0) + 1
            out.write(json.dumps({"t": int(time.time() * 1000), "cpu_pct": me.cpu_percent(), "rss_mb": round(me.memory_info().rss / 1048576),
                                  "threads": me.num_threads(), "tracks": kinds, "in_exam": len(worker.in_exam), "delta": delta,
                                  "outbox": {"sent": worker.outbox.sent, "dropped": worker.outbox.dropped}, "detectors": detectors}) + "\n")
            out.flush()


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--api", required=True)
    parser.add_argument("--exam", required=True)
    parser.add_argument("--shard", default="0/1")
    parser.add_argument("--sample-fps", type=float, default=1.0)
    parser.add_argument("--tier1", default="1")
    parser.add_argument("--stats", default="out/worker.jsonl")
    parser.add_argument("--stats-every", type=float, default=10.0)
    parser.add_argument("--livekit-url", default=None)
    parser.add_argument("--duration", type=float, default=1e9)
    args = parser.parse_args()
    logging.basicConfig(level=os.environ.get("AI_WORKER_LOG_LEVEL", "WARNING"))
    from ai_worker.control import WorkerConfig
    from ai_worker.service import AiWorker
    instrument()
    # OpenCV sizes its thread pool to every core of the host; with one process per core that
    # oversubscribes the CPU many times over. The product worker does not set this (see the report).
    import cv2
    cv2.setNumThreads(int(os.environ.get("AI_WORKER_CV_THREADS", "1")))
    index, total = (int(x) for x in args.shard.split("/"))
    config = WorkerConfig(api=args.api, token=os.environ["WORKER_SERVICE_TOKEN"], exam_id=args.exam, sample_fps=args.sample_fps,
                          livekit_url=args.livekit_url, tier1=args.tier1 != "0", stats_interval_s=60.0)
    worker = AiWorker(config, rtc_module=shard_rtc(index, total) if total > 1 else None)

    async def run() -> None:
        stop = asyncio.Event()
        loop = asyncio.get_running_loop()
        try:
            import signal
            for sig in (signal.SIGINT, signal.SIGTERM):
                loop.add_signal_handler(sig, stop.set)
        except (NotImplementedError, RuntimeError):
            pass
        loop.call_later(args.duration, stop.set)
        stats = asyncio.create_task(stats_loop(worker, args.stats, args.stats_every, stop))
        await worker.run(stop)
        stop.set()
        await stats

    asyncio.run(run())


if __name__ == "__main__":
    main()
