"""Per-model cost on one core: frames per second per core for every worker detector, plus the
cost of decoding and colour-converting the webcam stream the worker subscribes to.

    python loadtest/bench_models.py [--seconds 3] [--out out/bench-models.json]

Uses ai_worker.bench (YuNet face count at 320, YuNet 640x480, SFace, head pose, NanoDet, YOLOX)
with OpenCV pinned to one thread, and adds the Tier 0 phone checks (QR read on the badge frame,
placement comparison), VAD on 20 ms of audio, and VP8 decode + RGB24 conversion of the 640x480
webcam clip (via OpenCV's FFmpeg backend, an upper bound for libwebrtc's decoder on the same core).
"""

from __future__ import annotations

import argparse
import json
import sys
import time
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))


def timeit(fn, seconds: float) -> dict:
    for _ in range(3):
        fn()
    samples = []
    deadline = time.perf_counter() + seconds
    while time.perf_counter() < deadline or len(samples) < 5:
        t = time.perf_counter()
        fn()
        samples.append(time.perf_counter() - t)
    samples.sort()
    ms = samples[len(samples) // 2] * 1000
    return {"ms": round(ms, 2), "fps_per_core": round(1000 / ms, 1)}


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--seconds", type=float, default=3.0)
    parser.add_argument("--out", default=None)
    args = parser.parse_args()
    import cv2
    cv2.setNumThreads(1)
    from ai_worker import bench
    result = bench.run(args.seconds, 1)
    from ai_worker.screen_code import QrReader
    from ai_worker.placement import ViewComparator
    from ai_worker.vad import SpeechMonitor
    qr = cv2.QRCodeEncoder.create().encode("PPSC1:ABCDEF")
    qr = cv2.copyMakeBorder(cv2.resize(qr, None, fx=6, fy=6, interpolation=cv2.INTER_NEAREST), 24, 24, 24, 24, cv2.BORDER_CONSTANT, value=255)
    badge = np.full((480, 640), 95, np.uint8)
    y, x = (480 - qr.shape[0]) // 2, (640 - qr.shape[1]) // 2
    badge[y:y + qr.shape[0], x:x + qr.shape[1]] = qr
    badge = cv2.cvtColor(badge, cv2.COLOR_GRAY2BGR)
    desk = cv2.resize(np.random.default_rng(2).integers(0, 255, (60, 80, 3), dtype=np.uint8), (640, 480), interpolation=cv2.INTER_CUBIC)
    reader = QrReader()
    result["qr_read_with_code"] = timeit(lambda: reader.read(badge), args.seconds)
    result["qr_read_no_code"] = timeit(lambda: reader.read(desk), args.seconds)
    comparator = ViewComparator()
    comparator.set_reference(desk)
    result["placement_compare"] = timeit(lambda: comparator.changed(desk), args.seconds)
    monitor = SpeechMonitor("bench", 16_000, "TR_bench")
    chunk = (np.random.default_rng(3).normal(0, 300, 320)).astype(np.int16)
    result["vad_20ms"] = timeit(lambda: monitor.feed(0, chunk), args.seconds)
    clip = ROOT / "loadtest" / "clips" / "cam_face.ivf"
    if clip.exists():
        cap = cv2.VideoCapture(str(clip))
        frames = 0
        t = time.perf_counter()
        while frames < 600:
            ok, frame = cap.read()
            if not ok:
                cap.release()
                cap = cv2.VideoCapture(str(clip))
                continue
            cv2.cvtColor(frame, cv2.COLOR_BGR2RGB)
            frames += 1
        ms = (time.perf_counter() - t) * 1000 / frames
        result["vp8_decode_rgb_640x480"] = {"ms": round(ms, 2), "fps_per_core": round(1000 / ms, 1),
                                           "streams_per_core_at_15fps": round(1000 / ms / 15, 1)}
    out = {"opencv": cv2.__version__, "threads": cv2.getNumThreads(), "results": result}
    text = json.dumps(out, indent=1)
    print(text)
    if args.out:
        Path(args.out).parent.mkdir(parents=True, exist_ok=True)
        Path(args.out).write_text(text)


if __name__ == "__main__":
    main()
