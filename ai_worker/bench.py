"""Frames per second of each Tier 1 detector on this CPU (synthetic 640x480 frame).

    python -m ai_worker.bench [--threads N] [--seconds S]

Each detector runs on the same frame repeatedly for about S seconds after a warm-up; the result
is the median time per frame and frames per second. Use it to set AI_WORKER_TIER1_FPS: a frame
admitted by the budget runs the object detector, and on the webcam also YuNet + head pose (and
SFace on identity re-checks).
"""

from __future__ import annotations

import argparse
import json
import statistics
import time

import numpy as np


def _frame() -> np.ndarray:
    import cv2
    rng = np.random.default_rng(1)
    frame = cv2.resize(rng.integers(0, 255, (60, 80, 3), dtype=np.uint8), (640, 480), interpolation=cv2.INTER_CUBIC)
    try:
        from tests.synthetic_face import draw_face
        draw_face(frame, 320, 220, 90)
    except ImportError:
        pass
    return frame


def _time(fn, seconds: float) -> dict[str, float]:
    for _ in range(3):
        fn()
    samples = []
    deadline = time.perf_counter() + seconds
    while time.perf_counter() < deadline or len(samples) < 5:
        started = time.perf_counter()
        fn()
        samples.append(time.perf_counter() - started)
    ms = statistics.median(samples) * 1000
    return {"ms": round(ms, 2), "fps": round(1000 / ms, 1), "runs": len(samples)}


def run(seconds: float = 2.0, threads: int | None = None) -> dict[str, dict[str, float]]:
    import cv2
    from ai_worker.faces import FaceCounter
    from ai_worker.headpose import head_pose, landmarks_of
    from ai_worker.identity import FaceAnalyzer
    from ai_worker.models import find
    from ai_worker.objects import ObjectDetector
    if threads:
        cv2.setNumThreads(threads)
    frame = _frame()
    out: dict[str, dict[str, float]] = {}
    counter = FaceCounter()
    out[f"tier0_face_count_{counter.backend}_320"] = _time(lambda: counter.count(frame), seconds)
    if find("yunet") and find("sface"):
        analyzer = FaceAnalyzer()
        out["yunet_640x480"] = _time(lambda: analyzer.faces(frame), seconds)
        faces = analyzer.faces(frame)
        if faces:
            out["sface_embed"] = _time(lambda: analyzer.embed(frame, faces[0]), seconds)
            landmarks = landmarks_of(faces[0])
            out["head_pose_solvepnp"] = _time(lambda: head_pose(landmarks, 640, 480), seconds)
    if find("facemesh") and counter.backend == "yunet":
        from ai_worker.facemesh import FaceMesh, eye_gaze, mouth_opening
        mesh = FaceMesh()
        _count, _score, rows = counter.detect(frame)
        if rows:
            row = rows[0]
            out["facemesh_192"] = _time(lambda: mesh.landmarks(frame, row), seconds)
            result = mesh.landmarks(frame, row)
            if result is not None:
                out["eyes_and_mouth"] = _time(lambda: (eye_gaze(frame, result.points), mouth_opening(result.points)), seconds)
            height, width = frame.shape[:2]

            def tier0(with_mesh: bool):
                _c, _s, found = counter.detect(frame)
                pose = head_pose(landmarks_of(found[0]), width, height) if found else None
                if with_mesh and found and pose is not None:
                    landmarks = mesh.landmarks(frame, found[0])
                    if landmarks is not None:
                        eye_gaze(frame, landmarks.points)
                        mouth_opening(landmarks.points)
            # A whole Tier 0 laptop-camera sample: face count + head pose, and with the mesh (eyes, lips).
            out["tier0_laptop_sample_head_pose"] = _time(lambda: tier0(False), seconds)
            out["tier0_laptop_sample_with_mesh"] = _time(lambda: tier0(True), seconds)
    for kind in ("nanodet", "yolox"):
        if find(kind):
            detector = ObjectDetector(kind)
            out[f"objects_{kind}"] = _time(lambda: detector.detect(frame), seconds)
    return out


def main() -> None:
    parser = argparse.ArgumentParser(prog="python -m ai_worker.bench")
    parser.add_argument("--seconds", type=float, default=2.0)
    parser.add_argument("--threads", type=int, default=None, help="cv2.setNumThreads (default: OpenCV's choice)")
    args = parser.parse_args()
    import cv2
    result = run(args.seconds, args.threads)
    print(json.dumps({"opencv": cv2.__version__, "threads": cv2.getNumThreads(), "results": result}, indent=2))


if __name__ == "__main__":
    main()
