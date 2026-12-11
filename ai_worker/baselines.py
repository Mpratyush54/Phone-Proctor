"""Per-session baselines kept by the control plane, so a restarted worker can recover them (#113).

What the worker derives from a session's pre-exam checks and needs for the rest of the exam:

* ``identity_template``   the enrolled SFace template (id_face selfie window), biometric data;
* ``head_pose``           the head-pose baseline (gaze_calibration window);
* ``placement_reference`` a phone camera's reference view (first in-exam frame, and again after
                          an invigilator accepts a new placement), with the screen-code badge box.
                          One per view (#115): the main view (slot ``placement_reference``) and the
                          room view (``camera: "front"``, slot ``placement_reference:front``). The
                          ``camera`` names predate the 2026-12-11 role swap: they name the slot, not
                          the lens (the main view is now the front camera, the room view the back).

The control plane is the source of truth (server/src/worker-baselines.ts): the worker PUTs a
baseline once it has derived it and, after a restart or for a session it has not seen, GETs it
back with its exam-scoped credential. The control plane encrypts baselines at rest and deletes
them when the session ends or the exam closes. The worker never writes them to disk or logs.

Uploads go through a small queue flushed on the state poll: a refusal that retrying cannot fix
(400/404/409: the step was redone, the exam started, the session ended, a newer placement) drops
the upload; other failures are retried on the next poll.
"""

from __future__ import annotations

import base64
import logging
import threading
from collections import Counter
from dataclasses import dataclass
from typing import Any, Iterable

import numpy as np

from ai_worker import DETECTOR_VERSION
from ai_worker.headpose import Baseline

log = logging.getLogger("ai_worker.baselines")

KINDS = ("identity_template", "head_pose", "placement_reference")
#: Where the control plane keeps each baseline: its kind, and a slot of its own for the room view's reference.
SLOTS = KINDS + ("placement_reference:front",)
TEMPLATE_DIM = 128


@dataclass
class PlacementReference:
    """A phone camera reference view (ViewComparator's prepared image) and what it belongs to."""
    image: np.ndarray
    ignore_box: tuple[int, int, int, int] | None
    frame_width: int
    #: The placement acceptance (control-plane time) this view was taken for; 0 = the initial view.
    accepted_at: int


def slot_of(kind: str, camera: str | None = None) -> str:
    """`placement_reference:front` for the room view's reference (`camera` "front", a legacy slot name), else the
    kind (the main view is the default)."""
    return f"{kind}:front" if kind == "placement_reference" and camera == "front" else kind


# ---------------------------------------------------------------- encoding


def encode_template(vector: np.ndarray) -> str:
    v = np.asarray(vector, dtype="<f4").reshape(-1)
    if v.size != TEMPLATE_DIM:
        raise ValueError("template must have 128 values")
    v = v / (float(np.linalg.norm(v)) or 1.0)
    return base64.b64encode(v.astype("<f4").tobytes()).decode("ascii")


def decode_template(data: Any) -> np.ndarray | None:
    try:
        raw = base64.b64decode(data, validate=True)
    except (TypeError, ValueError):
        return None
    if len(raw) != TEMPLATE_DIM * 4:
        return None
    v = np.frombuffer(raw, dtype="<f4").astype(np.float32)
    norm = float(np.linalg.norm(v))
    if not np.isfinite(v).all() or norm == 0:
        return None
    return v / norm


def encode_pose(baseline: Baseline) -> dict[str, Any]:
    out = {"yaw": float(baseline.yaw), "pitch": float(baseline.pitch), "yaw_std": float(baseline.yaw_std),
           "pitch_std": float(baseline.pitch_std), "samples": int(baseline.samples)}
    if baseline.has_gaze:
        # Gaze angles (head plus eyes, facemesh.py) from the same window, when the eyes were read.
        out.update({"gaze_yaw": float(baseline.gaze_yaw), "gaze_pitch": float(baseline.gaze_pitch),  # type: ignore[arg-type]
                    "gaze_yaw_std": float(baseline.gaze_yaw_std), "gaze_pitch_std": float(baseline.gaze_pitch_std),  # type: ignore[arg-type]
                    "gaze_samples": int(baseline.gaze_samples)})
    return out


def decode_pose(data: Any) -> Baseline | None:
    try:
        baseline = Baseline(float(data["yaw"]), float(data["pitch"]), float(data["yaw_std"]), float(data["pitch_std"]),
                            int(data["samples"]))
    except (KeyError, TypeError, ValueError):
        return None
    if not all(np.isfinite(baseline[:4])) or baseline.yaw_std <= 0 or baseline.pitch_std <= 0:
        return None
    try:
        gaze = (float(data["gaze_yaw"]), float(data["gaze_pitch"]), float(data["gaze_yaw_std"]), float(data["gaze_pitch_std"]))
        samples = int(data.get("gaze_samples", 0))
    except (KeyError, TypeError, ValueError):
        return baseline  # stored before gaze (or without an eye reading): head pose only
    if all(np.isfinite(gaze)) and gaze[2] > 0 and gaze[3] > 0:
        baseline = baseline._replace(gaze_yaw=gaze[0], gaze_pitch=gaze[1], gaze_yaw_std=gaze[2], gaze_pitch_std=gaze[3],
                                     gaze_samples=samples)
    return baseline


def encode_reference(reference: PlacementReference) -> dict[str, Any]:
    import cv2
    ok, png = cv2.imencode(".png", np.ascontiguousarray(reference.image, dtype=np.uint8), [cv2.IMWRITE_PNG_COMPRESSION, 9])
    if not ok:
        raise ValueError("reference could not be encoded")
    box = [int(v) for v in reference.ignore_box] if reference.ignore_box is not None else None
    return {"png_base64": base64.b64encode(png.tobytes()).decode("ascii"), "frame_width": int(reference.frame_width), "ignore_box": box}


def decode_reference(data: Any, accepted_at: Any) -> PlacementReference | None:
    import cv2
    try:
        raw = base64.b64decode(data["png_base64"], validate=True)
        width = int(data["frame_width"])
        box = data.get("ignore_box")
        box = tuple(int(v) for v in box) if box is not None else None
    except (KeyError, TypeError, ValueError, AttributeError):
        return None
    image = cv2.imdecode(np.frombuffer(raw, np.uint8), cv2.IMREAD_GRAYSCALE)
    if image is None or width <= 0 or (box is not None and len(box) != 4):
        return None
    return PlacementReference(image, box, width, int(accepted_at or 0))


# ---------------------------------------------------------------- sync


class BaselineSync:
    """Upload queue and restore bookkeeping. Thread-safe: frames queue uploads from worker threads."""

    def __init__(self, control, counters: Counter | None = None) -> None:
        self.control = control
        self.counters: Counter = counters if counters is not None else Counter()
        self._pending: dict[tuple[str, str], dict[str, Any]] = {}
        #: Kinds this worker holds for each session (derived here or restored), so it fetches only what it lacks.
        self._known: dict[str, set[str]] = {}
        self._lock = threading.Lock()

    def queue(self, session_id: str, kind: str, data: Any, detector_version: str = DETECTOR_VERSION,
              accepted_at: int | None = None, camera: str | None = None) -> None:
        body: dict[str, Any] = {"session_id": session_id, "kind": kind, "data": data, "detector_version": detector_version}
        if accepted_at is not None:
            body["accepted_at"] = int(accepted_at)
        if camera == "front":
            body["camera"] = "front"  # the room view's slot; absent means the main view, which control planes before #115 also accept
        slot = slot_of(kind, camera)
        with self._lock:
            self._pending[(session_id, slot)] = body  # a newer baseline for the same slot replaces a queued one
            self._known.setdefault(session_id, set()).add(slot)

    @property
    def pending(self) -> int:
        with self._lock:
            return len(self._pending)

    def flush(self) -> None:
        """Send queued uploads (blocking; run in a thread). Raises ExamClosed."""
        from ai_worker.control import ControlError, ExamClosed
        with self._lock:
            batch = list(self._pending.items())
        for key, body in batch:
            try:
                self.control.put_baseline(body)
                self.counters[f"baseline.stored.{key[1]}"] += 1
                done = True
            except ExamClosed:
                raise
            except ControlError as error:
                done = error.status in (400, 404, 409)
                self.counters[f"baseline.refused.{key[1]}" if done else "baseline.store_failures"] += 1
                log.debug("baseline upload refused", extra={"status": error.status, "kind": body["kind"]})
            except Exception as error:  # network
                done = False
                self.counters["baseline.store_failures"] += 1
                log.debug("baseline upload failed", extra={"error": type(error).__name__})
            if done:
                with self._lock:
                    if self._pending.get(key) is body:
                        del self._pending[key]

    def missing(self, rows: Iterable[dict[str, Any]]) -> list[str]:
        """Sessions for which the control plane lists baselines (slots) this worker does not hold."""
        out = []
        with self._lock:
            for row in rows:
                session_id = row.get("session_id")
                listed = row.get("baselines")
                if not isinstance(session_id, str) or not isinstance(listed, list):
                    continue
                if {k for k in listed if k in SLOTS} - self._known.get(session_id, set()):
                    out.append(session_id)
        return out

    def fetch(self, session_id: str) -> list[dict[str, Any]]:
        """A session's baselines from the control plane (blocking). Marks every listed slot as held,
        including ones that do not decode, so a bad row is not fetched again on every poll."""
        result = self.control.get_baselines(session_id)
        rows = [row for row in (result.get("baselines") or []) if isinstance(row, dict) and row.get("kind") in KINDS]
        with self._lock:
            known = self._known.setdefault(session_id, set())
            known.update(slot_of(row["kind"], row.get("camera")) for row in rows)
            known.update(k for k in (result.get("unreadable") or []) if k in SLOTS)
        self.counters["baseline.fetches"] += 1
        return rows

    def held(self, session_id: str, slot: str) -> bool:
        with self._lock:
            return slot in self._known.get(session_id, set())

    def forget(self, keep: set[str]) -> None:
        """Sessions no longer listed (ended): drop their bookkeeping and queued uploads."""
        with self._lock:
            for session_id in [s for s in self._known if s not in keep]:
                del self._known[session_id]
            for key in [k for k in self._pending if k[0] not in keep]:
                del self._pending[key]

    def clear(self) -> None:
        with self._lock:
            self._known.clear()
            self._pending.clear()
