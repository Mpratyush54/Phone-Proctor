"""Automatic verification of pre-exam checks (#101, docs/prechecks-contract.md).

The control plane's /worker/state lists, per session, the worker-verified steps whose evidence
window is open (``in_progress``) or closed (``submitted``), with server times. While a window
is open the worker samples the relevant track faster and records cheap observations; once the
step is submitted it evaluates the observations inside the window and posts a verdict to
``/worker/check-results``. The worker never passes anything a person cannot overturn: staff
approve or ask for a redo, and anything doubtful goes to ``review``.

* ``id_face`` (laptop camera): Tier 0 face count is exactly one during the window (with Tier 1,
  the ID card's printed photo is not counted), then Tier 1 compares the ID photo with the selfie
  (identity.py) and can only turn a pass into ``review``. With Tier 1 only its analysed frames
  count (never the raw Tier 0 count, which includes the card's photo). ``fail`` for multiple
  faces needs two faces of similar size; a much smaller extra face not on a detected card (the
  card's photo with a faint outline, or someone far behind) is ``unverified``: ``review`` (#126).
* ``gaze_calibration`` (laptop camera, #118): ``pass`` needs a face in at least 60 % of the
  window's frames, enough Tier 1 head-pose samples and real head movement (raw yaw or pitch
  standard deviation of at least 2 degrees: a printed photo or a frozen frame stays near 0);
  anything else is ``review``, never ``fail``. The same window gives Tier 1 the candidate's
  head-pose baseline (headpose.py), tracked separately from the verdict.
* ``voice_sample`` (laptop microphone, #118): voice activity (vad.py) on the laptop mic while the
  window is open; ``pass`` needs at least 1 s of speech inside it, else ``review`` (never ``fail``).
* ``room_scan`` (phone camera): the horizontal panning accumulated from frame-to-frame optical
  flow covers at least 300 degrees, and no frame shows more than one face (YuNet faces stand in
  for a person detector for now). Low coverage is ``fail`` only when the pan was measured over most
  of the window; frames too sparse for a reliable estimate give ``review`` (``sparse_frames``, #131).
  Flow alone cannot tell a turn from sliding the phone along a wall, so a pass also needs loop
  closure (#151): after the claimed turn the first view comes back, reached through a chain of
  overlapping frames; otherwise ``review`` (``no_loop_closure``).
* ``placement`` (phone camera): in one and the same frame the screen-code QR decodes to the
  session's current code and at least one face is visible.

Observations carry the worker's clock; windows are converted with the offset to the server time
reported in the state.
"""

from __future__ import annotations

import math
import threading
from collections import deque
from dataclasses import dataclass, field
from typing import Any, NamedTuple

import numpy as np

from ai_worker import DETECTOR_VERSION

CHECK_DETECTOR = f"prechecks@{DETECTOR_VERSION}"
WORKER_STEPS = ("id_face", "room_scan", "placement", "gaze_calibration", "voice_sample")
#: Windows that also give Tier 1 a baseline (tracked apart from the verdict).
CALIBRATION_STEPS = ("gaze_calibration",)
#: Which camera each step watches.
STEP_STREAM = {"id_face": "laptop:camera", "room_scan": "phone:camera", "placement": "phone:camera",
               "gaze_calibration": "laptop:camera", "voice_sample": "laptop:microphone"}

ROOM_SCAN_MIN_DEG = 300.0
#: Horizontal field of view assumed for a phone's main back camera.
PHONE_HFOV_DEG = 66.0
#: Frames further apart than this are not integrated (the pan between them is unknown).
MAX_FLOW_GAP_MS = 1500
#: How long observations are kept per stream.
KEEP_MS = 180_000
#: After the window closes, frames already in flight may still arrive.
SETTLE_MS = 1_000
MIN_ID_FACE_SAMPLES = 3
MIN_ROOM_SCAN_SAMPLES = 5
#: room_scan loop closure (#151): the flow's degrees cannot tell a turn from sliding the phone along a
#: wall, so a pass also needs the first view back after at least this much measured turning (loop_closed).
LOOP_MIN_NET_DEG = 270.0
#: The first few frames of the window, any of which may close the loop.
LOOP_START_VIEWS = 3
#: View signatures (thumbnails) are this wide; two overlap when a strip of one (this share of its width and
#: of its height: a little tilt still matches) is found in the other with at least this normalised correlation.
VIEW_WIDTH = 96
OVERLAP_MIN_NCC = 0.6
OVERLAP_TEMPLATE_WIDTH = 0.4
OVERLAP_TEMPLATE_HEIGHT = 0.8
#: Gray-level standard deviation below which a strip of a thumbnail is featureless and matches nothing.
MIN_VIEW_TEXTURE = 4.0
#: room_scan: share of the window's time (first to last frame) the pan must have been measured over
#: before low coverage counts as a failure; below it frames were too sparse (#131).
ROOM_SCAN_MIN_MEASURED_SHARE = 0.75
#: gaze_calibration: share of frames with a face, and the head movement a live person shows.
GAZE_MIN_FACE_SHARE = 0.6
GAZE_MIN_POSE_STD_DEG = 2.0
#: voice_sample: speech needed inside the window.
VOICE_MIN_SPEECH_MS = 1_000


class Observation(NamedTuple):
    at: int
    faces: int
    #: Horizontal shift since the previous sampled frame, in degrees (phone camera only).
    pan_deg: float | None = None
    #: Screen-code QR decoded in this frame and checked by the server as current.
    code_valid: bool | None = None
    #: Laptop microphone only: speech in this 30 ms VAD frame (30) or not (0).
    speech_ms: int | None = None
    #: id_face (Tier 1): extra faces much smaller than the candidate's and not on a detected card.
    unverified: int = 0
    #: room_scan: a small grayscale thumbnail of the frame (view_signature) for loop closure (#151).
    view: np.ndarray | None = None
    #: Laptop microphone only: the frame's peak sample (int16 scale), for the voice_sample reasons.
    peak: int | None = None


class PanEstimator:
    """Horizontal camera rotation between consecutive frames from sparse optical flow."""

    def __init__(self, hfov_deg: float = PHONE_HFOV_DEG, width: int = 320) -> None:
        import cv2
        self._cv2 = cv2
        self.hfov = hfov_deg
        self.width = width
        self.prev: np.ndarray | None = None
        self.prev_at = 0

    def _gray(self, frame: np.ndarray) -> np.ndarray:
        cv2 = self._cv2
        gray = frame if frame.ndim == 2 else cv2.cvtColor(frame, cv2.COLOR_BGR2GRAY)
        h, w = gray.shape[:2]
        if w != self.width:
            gray = cv2.resize(gray, (self.width, max(1, int(h * self.width / w))), interpolation=cv2.INTER_AREA)
        return gray

    def shift_px(self, prev: np.ndarray, cur: np.ndarray) -> float | None:
        """Horizontal displacement (pixels at `width`), or None when it cannot be measured.

        Global phase correlation gives a coarse shift that survives fast turns; sparse
        Lucas-Kanade optical flow, seeded with it, refines it on tracked features (median)."""
        cv2 = self._cv2
        a, b = np.float32(prev), np.float32(cur)
        window = cv2.createHanningWindow((a.shape[1], a.shape[0]), cv2.CV_32F)
        (dx0, dy0), response = cv2.phaseCorrelate(a, b, window)
        coarse = float(dx0) if response > 0.05 else None
        points = cv2.goodFeaturesToTrack(prev, maxCorners=200, qualityLevel=0.01, minDistance=7)
        if points is None or len(points) < 12:
            return coarse
        guess = (points + np.float32([dx0, dy0])) if coarse is not None else points.copy()
        moved, status, _ = cv2.calcOpticalFlowPyrLK(prev, cur, points, guess, winSize=(21, 21), maxLevel=3,
                                                    flags=cv2.OPTFLOW_USE_INITIAL_FLOW)
        ok = status.reshape(-1) == 1
        if ok.sum() < 8:
            return coarse
        refined = float(np.median((moved.reshape(-1, 2) - points.reshape(-1, 2))[ok][:, 0]))
        # Features that slid onto the wrong texture disagree with the global shift: keep the coarse one.
        if coarse is not None and abs(refined - coarse) > 0.05 * self.width:
            return coarse
        return refined

    def update(self, frame: np.ndarray, at: int) -> float | None:
        """Degrees panned since the previous frame (None for the first frame or after a gap)."""
        gray = self._gray(frame)
        prev, prev_at = self.prev, self.prev_at
        self.prev, self.prev_at = gray, at
        if prev is None or prev.shape != gray.shape or at - prev_at > MAX_FLOW_GAP_MS:
            return None
        shift = self.shift_px(prev, gray)
        return None if shift is None else shift / self.width * self.hfov


def view_signature(frame: np.ndarray) -> np.ndarray:
    """A small grayscale thumbnail (VIEW_WIDTH wide) of a room-scan frame, for loop closure (#151), projected
    onto a cylinder around the camera (PHONE_HFOV_DEG assumed): turning the phone then shifts the picture
    sideways without the perspective stretch at the edges, so views far apart in a turn still match."""
    import cv2
    gray = frame if frame.ndim == 2 else cv2.cvtColor(frame, cv2.COLOR_BGR2GRAY)
    h, w = gray.shape[:2]
    small = cv2.resize(gray, (VIEW_WIDTH, max(8, int(round(h * VIEW_WIDTH / max(w, 1))))), interpolation=cv2.INTER_AREA)
    map_x, map_y = _cylinder_maps(small.shape[0], small.shape[1])
    return cv2.remap(small, map_x, map_y, cv2.INTER_LINEAR, borderMode=cv2.BORDER_REPLICATE)


_CYLINDER_MAPS: dict[tuple[int, int], tuple[np.ndarray, np.ndarray]] = {}


def _cylinder_maps(h: int, w: int) -> tuple[np.ndarray, np.ndarray]:
    """remap() maps from a pinhole image (h x w) to a cylindrical one of the same size, cached per size."""
    maps = _CYLINDER_MAPS.get((h, w))
    if maps is None:
        half = math.radians(PHONE_HFOV_DEG) / 2
        focal = (w / 2) / math.tan(half)
        theta = (np.arange(w, dtype=np.float32) - (w - 1) / 2) / ((w - 1) / 2) * half
        rows = np.arange(h, dtype=np.float32) - (h - 1) / 2
        map_x = np.tile((w - 1) / 2 + focal * np.tan(theta), (h, 1)).astype(np.float32)
        map_y = ((h - 1) / 2 + rows[:, None] / np.cos(theta)[None, :]).astype(np.float32)
        maps = _CYLINDER_MAPS.setdefault((h, w), (map_x, map_y))
    return maps


def views_overlap(a: np.ndarray, b: np.ndarray) -> bool:
    """Two view signatures show overlapping parts of one scene: one of the vertical strips of `a`
    (OVERLAP_TEMPLATE_WIDTH of its width, most of its height, half a strip apart) is found in `b` with a
    normalised correlation of at least OVERLAP_MIN_NCC, so a sideways shift of more than half the width (and
    a little tilt) still matches. Featureless strips never match."""
    import cv2
    if a is None or b is None or a.shape != b.shape:
        return False
    h, w = a.shape[:2]
    top, height = int(h * (1 - OVERLAP_TEMPLATE_HEIGHT) / 2), int(h * OVERLAP_TEMPLATE_HEIGHT)
    part = max(8, int(w * OVERLAP_TEMPLATE_WIDTH))
    for x0 in range(0, w - part + 1, max(1, part // 2)):
        template = a[top:top + height, x0:x0 + part]
        if float(template.std()) < MIN_VIEW_TEXTURE:
            continue
        score = cv2.matchTemplate(b, template, cv2.TM_CCOEFF_NORMED)
        if float(np.nanmax(score)) >= OVERLAP_MIN_NCC:
            return True
    return False


def loop_closed(observations: list[Observation]) -> bool | None:
    """room_scan loop closure (#151): after at least LOOP_MIN_NET_DEG of measured turning in one direction,
    a frame shows one of the first views again, and that frame is reached from the first one through a chain
    of frames each overlapping the one before (frames that match nothing are skipped; the next must still
    overlap the last one kept). Sliding the phone along a wall never comes back to the first view; a jump
    back to it (between two frames, with the lens covered or blurred) breaks the chain.
    None when no observation carries a view signature."""
    seen: list[tuple[float, np.ndarray]] = []
    net = 0.0
    for o in observations:
        if o.pan_deg is not None:
            net += o.pan_deg
        if o.view is not None:
            seen.append((net, o.view))
    if not seen:
        return None
    starts = [view for _, view in seen[:LOOP_START_VIEWS]]
    anchor = seen[0][1]
    for turned, view in seen[1:]:
        if not views_overlap(anchor, view):
            continue
        anchor = view
        if abs(turned) >= LOOP_MIN_NET_DEG and any(views_overlap(start, view) for start in starts):
            return True
    return False


def coverage_deg(observations: list[Observation]) -> float:
    """Angle swept: the span (max - min) of the accumulated signed pan, capped at 360."""
    total = low = high = 0.0
    for o in observations:
        if o.pan_deg is None:
            continue
        total += o.pan_deg
        low, high = min(low, total), max(high, total)
    return min(360.0, high - low)


def sparse_pan(observations: list[Observation]) -> bool:
    """Too few measured pans for a reliable estimate (#131): frames arrived too far apart (a gap of more
    than MAX_FLOW_GAP_MS, or a turn too large between two frames to match), so pan went unmeasured over
    much of the window and a low coverage may only mean the turn was not seen."""
    measured = [o for o in observations if o.pan_deg is not None]
    if len(measured) < MIN_ROOM_SCAN_SAMPLES:
        return True
    span = observations[-1].at - observations[0].at
    covered = sum(cur.at - prev.at for prev, cur in zip(observations, observations[1:]) if cur.pan_deg is not None)
    return span > 0 and covered < ROOM_SCAN_MIN_MEASURED_SHARE * span


def _multiple(observations: list[Observation]) -> bool:
    """Two or more faces in at least two samples (a single frame may be a misdetection)."""
    return sum(1 for o in observations if o.faces >= 2) >= 2


def evaluate_gaze(observations: list[Observation], poses: list | None) -> tuple[str, list[str]]:
    """gaze_calibration: a face on the webcam and real head movement during the dots. Never 'fail'.

    `observations` are the window's laptop-camera frames (Tier 0 face counts), `poses` the Tier 1
    head poses in the window (None when Tier 1 is unavailable)."""
    from ai_worker.headpose import MIN_BASELINE_SAMPLES
    with_face = sum(1 for o in observations if o.faces >= 1)
    if not observations or with_face / len(observations) < GAZE_MIN_FACE_SHARE:
        return "review", ["no_face", f"face_frames:{with_face}"]
    if poses is None:
        return "review", ["pose_unavailable"]
    if len(poses) < MIN_BASELINE_SAMPLES:
        return "review", ["too_few_pose_samples", f"pose_samples:{len(poses)}"]
    spread = max(float(np.std([p.yaw for p in poses])), float(np.std([p.pitch for p in poses])))
    reasons = [f"pose_samples:{len(poses)}", f"pose_std:{spread:.1f}"]
    if spread < GAZE_MIN_POSE_STD_DEG:
        return "review", ["no_head_movement"] + reasons
    return "pass", ["head_movement"] + reasons


def evaluate(step: str, observations: list[Observation]) -> tuple[str, list[str]]:
    """Verdict ("pass" | "review" | "fail") and reasons for one step's window."""
    if step == "voice_sample":
        heard = [o for o in observations if o.speech_ms is not None]
        if not heard:
            return "review", ["no_audio"]
        spoken = sum(o.speech_ms or 0 for o in heard)
        level = voice_level(heard)
        if spoken >= VOICE_MIN_SPEECH_MS:
            return "pass", ["speech_present", f"speech_ms:{spoken}", *level]
        return "review", ["no_speech", f"speech_ms:{spoken}", *level]
    if step == "gaze_calibration":
        return evaluate_gaze(observations, None)
    if not observations:
        return "review", ["no_frames"]
    if step == "id_face":
        if len(observations) < MIN_ID_FACE_SAMPLES:
            return "review", ["too_few_frames"]
        if _multiple(observations):
            return "fail", ["multiple_faces"]
        if sum(1 for o in observations if o.unverified) >= 2:
            return "review", ["second_face_unverified"]
        one = sum(1 for o in observations if o.faces == 1) / len(observations)
        if one >= 0.6:
            return "pass", ["one_face"]
        if all(o.faces == 0 for o in observations):
            return "fail", ["no_face"]
        return "review", [f"one_face_pct:{int(one * 100)}"]
    if step == "room_scan":
        if len(observations) < MIN_ROOM_SCAN_SAMPLES:
            return "review", ["too_few_frames"]
        covered = coverage_deg(observations)
        reasons = [f"coverage_deg:{int(covered)}"]
        if _multiple(observations):
            return "fail", reasons + ["multiple_people"]
        if covered >= ROOM_SCAN_MIN_DEG:
            # Degrees of flow are not proof of a turn (#151): the first view must come back.
            if loop_closed(observations) is False:
                return "review", reasons + ["no_loop_closure"]
            return "pass", reasons
        # Missed frames can only hide panning: with too few measured pans a person looks again.
        if sparse_pan(observations):
            return "review", reasons + ["sparse_frames"]
        return "fail", reasons + ["coverage_low"]
    if step == "placement":
        if any(o.code_valid and o.faces >= 1 for o in observations):
            return "pass", ["screen_code_and_face"]
        if any(o.code_valid is False for o in observations):
            return "fail", ["screen_code_mismatch"]
        seen_code = any(o.code_valid for o in observations)
        seen_face = any(o.faces >= 1 for o in observations)
        if seen_code and seen_face:
            return "review", ["not_in_same_frame"]
        return "fail", ["screen_code_not_seen" if not seen_code else "no_face"]
    return "review", ["unsupported_step"]


#: voice_sample: a window whose loudest sample is at most this (int16) carried digital silence only.
VOICE_SILENT_PEAK = 2


def voice_level(heard: list[Observation]) -> list[str]:
    """Why a voice sample heard what it heard, for staff and support: ``mic_silent`` when the track
    carried only digital silence (the laptop sent no sound: device muted, blocked by the OS privacy
    setting, or not opened; a published track is then filled with zeros), else the loudest frame's
    peak in dBFS (a raw laptop microphone with a quiet voice sits far below a headset's level)."""
    peaks = [o.peak for o in heard if o.peak is not None]
    if not peaks:
        return []
    loudest = max(peaks)
    if loudest <= VOICE_SILENT_PEAK:
        return ["mic_silent"]
    return [f"peak_dbfs:{round(20 * math.log10(loudest / 32768))}"]


def _number(value: Any) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value)


@dataclass
class Window:
    session_id: str
    step: str
    attempt: int
    state: str
    started_at: int  # local (worker) clock
    ended_at: int | None  # local clock, once submitted
    #: The window start exactly as the server listed it (server clock): sent back with the verdict.
    server_started_at: int = 0

    @property
    def key(self) -> tuple[str, str, int]:
        return (self.session_id, self.step, self.attempt)


@dataclass
class CheckTracker:
    """Windows from the control plane and observations per (session, stream). Thread-safe."""
    windows: dict[tuple[str, str, int], Window] = field(default_factory=dict)
    observations: dict[tuple[str, str], deque] = field(default_factory=dict)
    posted: set[tuple[str, str, int]] = field(default_factory=set)
    #: Calibration windows already used for a Tier 1 baseline (independent of the verdict).
    calibrated: set[tuple[str, str, int]] = field(default_factory=set)
    _lock: threading.Lock = field(default_factory=threading.Lock)

    def apply(self, sessions: list[dict[str, Any]], server_time: int | None, local_now: int) -> None:
        """Replace the known windows with the state's (converting server to local time).
        Malformed checks are skipped one by one: they never stop the rest of the state applying."""
        offset = (server_time - local_now) if _number(server_time) else 0
        windows: dict[tuple[str, str, int], Window] = {}
        for row in sessions:
            session_id = row.get("session_id") if isinstance(row, dict) else None
            checks = row.get("checks") if isinstance(session_id, str) else None
            for check in checks if isinstance(checks, list) else []:
                if not isinstance(check, dict):
                    continue
                step, started, ended, attempt = check.get("step"), check.get("started_at"), check.get("ended_at"), check.get("attempt", 1)
                if (not isinstance(step, str) or step not in STEP_STREAM or not _number(started)
                        or (ended is not None and not _number(ended))
                        or (attempt is not None and (type(attempt) is not int or attempt < 1))):
                    continue
                window = Window(session_id, step, attempt or 1, str(check.get("state")),
                                int(started - offset), int(ended - offset) if ended is not None else None, int(started))
                windows[window.key] = window
        with self._lock:
            self.windows = windows
            # Forget posted verdicts the control plane no longer lists (decided, redone).
            self.posted &= set(windows)
            self.calibrated &= set(windows)

    @staticmethod
    def _pending(w: Window) -> bool:
        """Still collecting or awaiting evaluation (a decided window, e.g. a listed passed calibration, is not)."""
        return w.state in ("in_progress", "submitted")

    def watching(self, session_id: str, stream: str) -> bool:
        """A window for this stream is open (or just closed and not yet evaluated)."""
        with self._lock:
            return any(w.session_id == session_id and STEP_STREAM[w.step] == stream and w.key not in self.posted
                       and self._pending(w) for w in self.windows.values())

    def steps(self, session_id: str, stream: str) -> set[str]:
        with self._lock:
            return {w.step for w in self.windows.values() if w.session_id == session_id and STEP_STREAM[w.step] == stream}

    def open_steps(self, session_id: str, stream: str) -> set[str]:
        """Steps on this stream whose window is open or closed but not yet evaluated."""
        with self._lock:
            return {w.step for w in self.windows.values()
                    if w.session_id == session_id and STEP_STREAM[w.step] == stream and w.key not in self.posted
                    and self._pending(w)}

    def window(self, session_id: str, step: str) -> Window | None:
        """The latest window of a step for a session."""
        with self._lock:
            rows = [w for w in self.windows.values() if w.session_id == session_id and w.step == step]
        return max(rows, key=lambda w: w.attempt) if rows else None

    def calibrations_due(self, local_now: int) -> list[Window]:
        """Closed calibration windows (submitted or already passed by the server) not yet used."""
        with self._lock:
            return [w for w in self.windows.values()
                    if w.step in CALIBRATION_STEPS and w.state in ("submitted", "passed") and w.ended_at is not None
                    and w.key not in self.calibrated and local_now >= w.ended_at + SETTLE_MS]

    @property
    def active(self) -> bool:
        with self._lock:
            return bool(self.windows)

    def record(self, session_id: str, stream: str, observation: Observation) -> None:
        with self._lock:
            rows = self.observations.setdefault((session_id, stream), deque())
            rows.append(observation)
            while rows and observation.at - rows[0].at > KEEP_MS:
                rows.popleft()

    def due(self, local_now: int) -> list[tuple[Window, list[Observation]]]:
        """Submitted windows ready to evaluate, with the observations inside them."""
        out = []
        with self._lock:
            for window in self.windows.values():
                if window.step not in WORKER_STEPS or window.state != "submitted" or window.ended_at is None or window.key in self.posted:
                    continue
                if local_now < window.ended_at + SETTLE_MS:
                    continue
                rows = self.observations.get((window.session_id, STEP_STREAM[window.step]), ())
                inside = [o for o in rows if window.started_at <= o.at <= window.ended_at]
                # Pan is measured between frames: the first frame in the window has no predecessor in it.
                if inside and inside[0].pan_deg is not None:
                    inside[0] = inside[0]._replace(pan_deg=None)
                out.append((window, inside))
        return out

    def mark_calibrated(self, window: Window) -> None:
        with self._lock:
            self.calibrated.add(window.key)

    def mark_posted(self, window: Window) -> None:
        with self._lock:
            self.posted.add(window.key)
