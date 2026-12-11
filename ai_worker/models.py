"""Pinned models for the worker's detectors.

Every model comes from a pinned commit of its source repository (opencv/opencv_zoo for the ONNX
models; google-ai-edge/mediapipe for the face-landmark TFLite model, Apache-2.0), is stored outside
the repository (AI_WORKER_MODEL_DIR, else ``.local/models`` in this or a parent directory) and is
used only when its SHA-256 matches the Git LFS object id pinned here. A missing or altered file
disables the detector that needs it (it never falls back to an unverified file). See
ai_worker/README.md for the download commands.
"""

from __future__ import annotations

import hashlib
import logging
import os
import threading
from pathlib import Path
from typing import NamedTuple

log = logging.getLogger("ai_worker.models")

ZOO_COMMIT = "f12e12798e8314f7c074a6656816c048dcc95b7a"
#: google-ai-edge/mediapipe tag v0.8.9.
MEDIAPIPE_COMMIT = "e6c19885c6d3c6f410c730952aeed2852790d306"


class Model(NamedTuple):
    file: str
    sha256: str
    #: Path in opencv_zoo, for the download URL.
    zoo_path: str
    #: Short tag reported with findings (detector version), e.g. "nanodet-int8".
    tag: str
    #: Full download URL at a pinned commit when the model is not from opencv_zoo.
    url: str | None = None


MODELS: dict[str, Model] = {
    "yunet": Model("face_detection_yunet_2023mar.onnx", "8f2383e4dd3cfbb4553ea8718107fc0423210dc964f9f4280604804ed2552fa4",
                   "models/face_detection_yunet", "yunet-2023mar"),
    "sface": Model("face_recognition_sface_2021dec.onnx", "0ba9fbfa01b5270c96627c4ef784da859931e02f04419c829e83484087c34e79",
                   "models/face_recognition_sface", "sface-2021dec"),
    "nanodet": Model("object_detection_nanodet_2022nov_int8.onnx", "8dd32b85f2d273e9047f1d6b59e0b2fd008b1076338107bb547ac28942cdf90b",
                     "models/object_detection_nanodet", "nanodet-int8"),
    # The int8 YOLOX export loads in OpenCV 5.1 but returns all-zero scores: use the fp32 one.
    "yolox": Model("object_detection_yolox_2022nov.onnx", "c5c2d13e59ae883e6af3b45daea64af4833a4951c92d116ec270d9ddbe998063",
                   "models/object_detection_yolox", "yolox-s"),
    # MediaPipe Face Mesh (468 landmarks, 192x192 input, Apache-2.0) at the v0.8.9 tag's commit, read with
    # cv2.dnn.readNetFromTFLite: mouth opening (lips.py) and eye-region gaze (facemesh.py). The attention
    # variant with refined iris points uses custom TFLite ops OpenCV cannot load.
    "facemesh": Model("face_landmark.tflite", "c603fa6149219a3e9487dc9abd7a0c24474c77263273d24868378cdf40aa26d1",
                      "mediapipe/modules/face_landmark", "facemesh-mp089",
                      f"https://raw.githubusercontent.com/google-ai-edge/mediapipe/{MEDIAPIPE_COMMIT}/mediapipe/modules/face_landmark/face_landmark.tflite"),
}

_verified: dict[tuple[str, int, int], bool] = {}
_lock = threading.Lock()


def download_url(name: str) -> str:
    model = MODELS[name]
    if model.url:
        return model.url
    return f"https://media.githubusercontent.com/media/opencv/opencv_zoo/{ZOO_COMMIT}/{model.zoo_path}/{model.file}"


def _intact(path: Path, sha256: str) -> bool:
    stat = path.stat()
    key = (str(path), stat.st_size, stat.st_mtime_ns)
    with _lock:
        if key in _verified:
            return _verified[key]
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1 << 20), b""):
            digest.update(chunk)
    ok = digest.hexdigest() == sha256
    with _lock:
        _verified[key] = ok
    return ok


def find(name: str, model_dir: str | None = None) -> Path | None:
    """The named model if present and intact, else None."""
    model = MODELS[name]
    model_dir = model_dir if model_dir is not None else os.environ.get("AI_WORKER_MODEL_DIR")
    candidates: list[Path] = []
    if model_dir:
        candidates.append(Path(model_dir) / model.file)
    for parent in Path(__file__).resolve().parents:
        candidates.append(parent / ".local" / "models" / model.file)
    for path in candidates:
        if path.is_file():
            if _intact(path, model.sha256):
                return path
            log.warning("model checksum mismatch; ignoring", extra={"model": name, "path": str(path)})
    return None
