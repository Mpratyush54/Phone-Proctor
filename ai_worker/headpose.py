"""Coarse head pose from YuNet's five landmarks, and the LOOKING_AWAY_PATTERN state machine (Tier 1).

``head_pose`` solves a perspective-n-point problem (cv2.solvePnP, SQPnP) between the five 2D
landmarks (right eye, left eye, nose tip, right and left mouth corner, as YuNet orders them) and
a generic 3D face, with a pinhole camera whose focal length is the frame width. It returns yaw
and pitch in degrees: yaw > 0 when the candidate turns to their right (the nose moves to the
image's left), pitch > 0 when they look down. A generic face and an unknown camera make the
absolute angles rough; only changes against the candidate's own baseline are used.

``Baseline`` is the per-session mean and spread of yaw/pitch while the candidate looked at the
nine dots of the pre-exam ``gaze_calibration`` step (they look at their screen).

``LookingAwayMonitor`` flags a pattern, never a glance: an excursion is a run of samples beyond
mean + K x std (std floored at MIN_STD_DEG) towards one direction (left, right or down) lasting at
least EXCURSION_MIN_MS. A turn far enough that the detector loses the face still counts: when the
face is lost after a sustained turn (at least two samples beyond, SUSTAINED_TURN_MS apart) and
comes back within LOST_MAX_MS, the excursion lasted until it came back (longer losses are face
absence, a Tier 0 finding). LOOKING_AWAY_PATTERN is reported once at least PATTERN_MIN excursions
towards the same direction fall within PATTERN_WINDOW_MS. The excursions used are then consumed,
so the next report needs a fresh pattern. Without a baseline nothing is flagged.
"""

from __future__ import annotations

import math
from collections import deque
from typing import NamedTuple, Sequence

import numpy as np

from ai_worker.findings import LOOKING_AWAY_PATTERN, Episode, Evidence, Finding

DETECTOR = "head_pose"

#: Generic face, millimetres, camera-aligned for a frontal face: x right (image), y down, z away
#: from the camera. Order matches YuNet: right eye, left eye, nose tip, right / left mouth corner
#: (the candidate's right eye appears on the image's left).
FACE_3D = np.array([
    [-32.0, -33.0, 0.0],
    [32.0, -33.0, 0.0],
    [0.0, 0.0, -28.0],
    [-25.0, 30.0, -6.0],
    [25.0, 30.0, -6.0],
], dtype=np.float64)

K_STD = 2.5
MIN_STD_DEG = 4.0
MIN_BASELINE_SAMPLES = 5
EXCURSION_MIN_MS = 1_500
PATTERN_MIN = 4
PATTERN_WINDOW_MS = 120_000
#: Samples further apart than this break an excursion (its length is unknown). This is the floor:
#: with many triggered sessions Tier 1 samples a track less often, and the monitor's limit follows
#: the actual sampling interval (``max_gap_ms_for``).
MAX_GAP_MS = 3_000
#: The limit is this many sampling intervals (one skipped sample is tolerated).
GAP_INTERVALS = 2.5
#: A turn this long (first to last sample beyond) before the face is lost counts as sustained.
SUSTAINED_TURN_MS = 500
#: A face lost for longer than this ends the excursion uncounted (that is face absence).
LOST_MAX_MS = 10_000


class Pose(NamedTuple):
    yaw: float
    pitch: float


def camera_matrix(width: int, height: int) -> np.ndarray:
    return np.array([[width, 0, width / 2], [0, width, height / 2], [0, 0, 1]], dtype=np.float64)


def head_pose(landmarks: Sequence[Sequence[float]], width: int, height: int) -> Pose | None:
    """Yaw and pitch (degrees) from five 2D landmarks, or None if the solver fails."""
    import cv2
    points = np.asarray(landmarks, dtype=np.float64).reshape(5, 2)
    if not np.isfinite(points).all() or float(points.std(0).max()) < 1.0:
        return None  # degenerate landmarks (all in one spot)
    try:
        ok, rvec, _tvec = cv2.solvePnP(FACE_3D, points, camera_matrix(width, height), None, flags=cv2.SOLVEPNP_SQPNP)
    except cv2.error:
        return None
    if not ok:
        return None
    rotation, _ = cv2.Rodrigues(rvec)
    # The direction the face points to (its -z axis) in camera coordinates.
    facing = rotation @ np.array([0.0, 0.0, -1.0])
    yaw = math.degrees(math.atan2(-facing[0], -facing[2]))
    pitch = math.degrees(math.atan2(facing[1], math.hypot(facing[0], facing[2])))
    return Pose(yaw, pitch)


def landmarks_of(face_row: Sequence[float]) -> list[tuple[float, float]]:
    """YuNet row (x, y, w, h, 5 x (x, y), score) -> the five landmarks."""
    return [(float(face_row[4 + 2 * i]), float(face_row[5 + 2 * i])) for i in range(5)]


class Baseline(NamedTuple):
    yaw: float
    pitch: float
    yaw_std: float
    pitch_std: float
    samples: int

    @classmethod
    def from_poses(cls, poses: Sequence[Pose]) -> "Baseline | None":
        if len(poses) < MIN_BASELINE_SAMPLES:
            return None
        yaws = np.array([p.yaw for p in poses])
        pitches = np.array([p.pitch for p in poses])
        return cls(float(np.median(yaws)), float(np.median(pitches)), max(MIN_STD_DEG, float(yaws.std())),
                   max(MIN_STD_DEG, float(pitches.std())), len(poses))

    def direction(self, pose: Pose, k: float = K_STD) -> str | None:
        """'left' / 'right' (the candidate's) / 'down' when beyond the baseline, else None."""
        dyaw = (pose.yaw - self.yaw) / self.yaw_std
        dpitch = (pose.pitch - self.pitch) / self.pitch_std
        candidates = []
        if dyaw > k:
            candidates.append((dyaw, "right"))
        if dyaw < -k:
            candidates.append((-dyaw, "left"))
        if dpitch > k:
            candidates.append((dpitch, "down"))
        return max(candidates)[1] if candidates else None


class Excursion(NamedTuple):
    direction: str
    start: int
    end: int


class LookingAwayMonitor:
    """Counts excursions per direction; reports a pattern of them (one laptop camera)."""

    def __init__(self, session_id: str, track_sid: str = "", stream: str = "laptop:camera", version: str | None = None) -> None:
        self.session_id = session_id
        self.track_sid = track_sid
        self.stream = stream
        self.baseline: Baseline | None = None
        self.episode = Episode(session_id, LOOKING_AWAY_PATTERN, DETECTOR, version)
        self.excursions: dict[str, deque[Excursion]] = {d: deque() for d in ("left", "right", "down")}
        #: The excursion in progress: (direction, first sample beyond, last sample beyond).
        self.current: tuple[str, int, int] | None = None
        #: The face was lost during the current excursion at this time (after a sustained turn).
        self.lost_since: int | None = None
        self.last_at = 0
        #: Samples further apart break an excursion; set from the track's sampling interval.
        self.max_gap_ms = MAX_GAP_MS

    @staticmethod
    def max_gap_ms_for(interval_s: float) -> int:
        """The gap limit for a track sampled every `interval_s` seconds."""
        return max(MAX_GAP_MS, int(GAP_INTERVALS * interval_s * 1000))

    def _drop(self) -> None:
        self.current = None
        self.lost_since = None

    def observe(self, at: int, pose: Pose | None) -> list[Finding]:
        """One sample (None: no face). A lost face ends an excursion uncounted unless the turn was
        sustained first; then the excursion lasts until the face comes back (within LOST_MAX_MS)."""
        out: list[Finding] = []
        gap = at - self.last_at if self.last_at else 0
        self.last_at = at
        if self.baseline is None:
            return out
        direction = self.baseline.direction(pose) if pose is not None else None
        if self.current is not None:
            current_dir, start, last = self.current
            lost_too_long = self.lost_since is not None and at - self.lost_since > LOST_MAX_MS
            if gap > self.max_gap_ms or lost_too_long:
                self._drop()  # unknown length, or face absence rather than a glance: not counted
            elif pose is None:
                if self.lost_since is None:
                    if last - start < SUSTAINED_TURN_MS:
                        self._drop()  # a single sample beyond, then nothing: not counted
                        return out
                    self.lost_since = at  # turned far enough that the face was lost
                return out
            elif direction == current_dir:
                self.current = (current_dir, start, at)
                self.lost_since = None
                return out
            else:
                # Back (or turned elsewhere): the excursion lasted until this sample.
                self._drop()
                if at - start >= EXCURSION_MIN_MS:
                    out += self._add(Excursion(current_dir, start, at))
        if direction is not None and self.current is None:
            self.current = (direction, at, at)
        return out

    def _add(self, excursion: Excursion) -> list[Finding]:
        rows = self.excursions[excursion.direction]
        rows.append(excursion)
        while rows and excursion.end - rows[0].start > PATTERN_WINDOW_MS:
            rows.popleft()
        if len(rows) < PATTERN_MIN:
            return []
        first, last = rows[0], rows[-1]
        count = len(rows)
        total = sum(e.end - e.start for e in rows)
        rows.clear()
        confidence = min(0.95, 0.5 + 0.1 * (count - PATTERN_MIN) + total / 120_000)
        evidence = [Evidence(self.track_sid, self.stream, first.start, last.end)] if self.track_sid else []
        return [self.episode.instant(first.start, confidence, evidence, ended_at=last.end,
                                     details={"direction": excursion.direction, "excursions": count, "total_ms": int(total)})]

    def close(self, at: int | None = None) -> list[Finding]:
        self._drop()
        for rows in self.excursions.values():
            rows.clear()
        return []
