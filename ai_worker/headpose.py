"""Coarse head pose from YuNet's five landmarks, gaze, and the looking-away state machines.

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

Gaze (master gaze/gaze_estimator.py): when the face mesh reads the eyes (facemesh.py), a sample also
carries the gaze angles, head pose plus the eyes' turn in the head. A baseline calibrated with them
(``gaze_*`` fields, from the same gaze_calibration window) judges those instead of the head pose:
an eyes-only glance at notes then counts, and a head turned while the eyes stay on the screen does
not. Samples without an eye reading (a blink, a far turn) fall back to the head pose. Each pattern
says which cue carried most of its excursions (``details.cue``: ``eyes`` when the head stayed
within its own baseline, else ``head``).

The monitors are fed by every Tier 0 sample of the laptop camera (YuNet at 320 px), so looking away
is watched continuously, and by Tier 1's closer samples while Tier 1 runs.

``GlanceTargetMonitor`` (master fusion/gaze_triangulation.py, in part) looks at a longer history:
every glance beyond the baseline, even one sample long, with its peak offset. When at least
TARGET_MIN glances within TARGET_WINDOW_MS aim at the same spot (within TARGET_RADIUS_DEG of each
other) and spread over at least TARGET_MIN_SPAN_MS, it reports GLANCE_TARGET_PATTERN: the candidate
keeps looking at one place away from the screen (a phone beside the laptop, notes on the desk).
Where that place is in the room is not known: full triangulation with the phone's side view needs
the phone's pose relative to the laptop (docs/detection-limits.md).
"""

from __future__ import annotations

import math
from collections import deque
from typing import NamedTuple, Sequence

import numpy as np

from ai_worker.findings import GLANCE_TARGET_PATTERN, LOOKING_AWAY_PATTERN, Episode, Evidence, Finding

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
#: Spread floor of the gaze angles (head plus eyes), which are noisier than the head alone.
MIN_GAZE_STD_DEG = 5.0
#: GlanceTargetMonitor: glances kept this long, ...
TARGET_WINDOW_MS = 600_000
#: ... this many aimed within TARGET_RADIUS_DEG of one another (peak offsets from the baseline) ...
TARGET_MIN = 6
TARGET_RADIUS_DEG = 12.0
#: ... and spread over at least this long (shorter bursts are LOOKING_AWAY_PATTERN's).
TARGET_MIN_SPAN_MS = 180_000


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


def _side(dyaw: float, dpitch: float, k: float = K_STD) -> str | None:
    """'left' / 'right' (the candidate's) / 'down' for offsets in spreads beyond k, else None."""
    candidates = []
    if dyaw > k:
        candidates.append((dyaw, "right"))
    if dyaw < -k:
        candidates.append((-dyaw, "left"))
    if dpitch > k:
        candidates.append((dpitch, "down"))
    return max(candidates)[1] if candidates else None


class Offset(NamedTuple):
    """A sample against the baseline: degrees, spreads, and which cue was judged."""
    yaw: float
    pitch: float
    yaw_k: float
    pitch_k: float
    gaze: bool


class Baseline(NamedTuple):
    yaw: float
    pitch: float
    yaw_std: float
    pitch_std: float
    samples: int
    #: Gaze angles (head plus eyes, facemesh.gaze_angles) over the same window, when the eyes were read.
    gaze_yaw: float | None = None
    gaze_pitch: float | None = None
    gaze_yaw_std: float | None = None
    gaze_pitch_std: float | None = None
    gaze_samples: int = 0

    @classmethod
    def from_poses(cls, poses: Sequence[Pose], gazes: Sequence[Sequence[float]] = ()) -> "Baseline | None":
        if len(poses) < MIN_BASELINE_SAMPLES:
            return None
        yaws = np.array([p.yaw for p in poses])
        pitches = np.array([p.pitch for p in poses])
        extra: dict = {}
        if len(gazes) >= MIN_BASELINE_SAMPLES:
            gy = np.array([g[0] for g in gazes])
            gp = np.array([g[1] for g in gazes])
            extra = {"gaze_yaw": float(np.median(gy)), "gaze_pitch": float(np.median(gp)),
                     "gaze_yaw_std": max(MIN_GAZE_STD_DEG, float(gy.std())),
                     "gaze_pitch_std": max(MIN_GAZE_STD_DEG, float(gp.std())), "gaze_samples": len(gazes)}
        return cls(float(np.median(yaws)), float(np.median(pitches)), max(MIN_STD_DEG, float(yaws.std())),
                   max(MIN_STD_DEG, float(pitches.std())), len(poses), **extra)

    @property
    def has_gaze(self) -> bool:
        return (self.gaze_yaw is not None and self.gaze_pitch is not None and bool(self.gaze_yaw_std)
                and bool(self.gaze_pitch_std))

    def offset(self, pose: Pose, gaze: Sequence[float] | None = None) -> Offset:
        """The sample against the baseline: the gaze angles when both they and the baseline have
        them, else the head pose."""
        if gaze is not None and self.has_gaze:
            dyaw, dpitch = gaze[0] - self.gaze_yaw, gaze[1] - self.gaze_pitch  # type: ignore[operator]
            return Offset(dyaw, dpitch, dyaw / self.gaze_yaw_std, dpitch / self.gaze_pitch_std, True)  # type: ignore[operator]
        dyaw, dpitch = pose.yaw - self.yaw, pose.pitch - self.pitch
        return Offset(dyaw, dpitch, dyaw / self.yaw_std, dpitch / self.pitch_std, False)

    def direction(self, pose: Pose, k: float = K_STD, gaze: Sequence[float] | None = None) -> str | None:
        """'left' / 'right' (the candidate's) / 'down' when beyond the baseline, else None."""
        o = self.offset(pose, gaze)
        return _side(o.yaw_k, o.pitch_k, k)

    def head_direction(self, pose: Pose, k: float = K_STD) -> str | None:
        return _side((pose.yaw - self.yaw) / self.yaw_std, (pose.pitch - self.pitch) / self.pitch_std, k)


class Excursion(NamedTuple):
    direction: str
    start: int
    end: int
    #: The eyes carried it: the gaze was beyond the baseline while the head stayed within its own.
    eyes_only: bool = False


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
        #: Samples of the current excursion where only the eyes were beyond, and all its samples.
        self._eyes = 0
        self._beyond = 0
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
        self._eyes = self._beyond = 0

    def observe(self, at: int, pose: Pose | None, gaze: Sequence[float] | None = None) -> list[Finding]:
        """One sample (None: no face), with the gaze angles when the eyes were read. A lost face ends
        an excursion uncounted unless the turn was sustained first; then the excursion lasts until
        the face comes back (within LOST_MAX_MS). Samples older than the last one are ignored."""
        out: list[Finding] = []
        if self.last_at and at < self.last_at:
            return out
        gap = at - self.last_at if self.last_at else 0
        self.last_at = at
        if self.baseline is None:
            return out
        direction = self.baseline.direction(pose, gaze=gaze) if pose is not None else None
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
                self._count(pose, direction)
                self.lost_since = None
                return out
            else:
                # Back (or turned elsewhere): the excursion lasted until this sample.
                eyes_only = self._beyond > 0 and self._eyes * 2 > self._beyond
                self._drop()
                if at - start >= EXCURSION_MIN_MS:
                    out += self._add(Excursion(current_dir, start, at, eyes_only))
        if direction is not None and self.current is None:
            self.current = (direction, at, at)
            self._count(pose, direction)  # type: ignore[arg-type]
        return out

    def _count(self, pose: Pose, direction: str) -> None:
        self._beyond += 1
        if self.baseline is not None and self.baseline.head_direction(pose) != direction:
            self._eyes += 1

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
        eyes = sum(1 for e in rows if e.eyes_only)
        rows.clear()
        confidence = min(0.95, 0.5 + 0.1 * (count - PATTERN_MIN) + total / 120_000)
        evidence = [Evidence(self.track_sid, self.stream, first.start, last.end)] if self.track_sid else []
        details = {"direction": excursion.direction, "excursions": count, "total_ms": int(total)}
        if eyes:
            details["cue"] = "eyes" if eyes * 2 > count else "head"
        return [self.episode.instant(first.start, confidence, evidence, ended_at=last.end, details=details)]

    def close(self, at: int | None = None) -> list[Finding]:
        self._drop()
        for rows in self.excursions.values():
            rows.clear()
        return []


class Glance(NamedTuple):
    direction: str
    start: int
    end: int
    #: Offset from the baseline (degrees) at the sample furthest beyond it.
    yaw: float
    pitch: float


class GlanceTargetMonitor:
    """Repeated glances at one spot away from the screen, over minutes (one laptop camera)."""

    def __init__(self, session_id: str, track_sid: str = "", stream: str = "laptop:camera", version: str | None = None) -> None:
        self.track_sid = track_sid
        self.stream = stream
        self.baseline: Baseline | None = None
        self.episode = Episode(session_id, GLANCE_TARGET_PATTERN, DETECTOR, version)
        self.glances: deque[Glance] = deque()
        #: The glance in progress: [direction, start, last, peak score, peak yaw, peak pitch].
        self.current: list | None = None
        self.last_at = 0
        self.max_gap_ms = MAX_GAP_MS

    def observe(self, at: int, pose: Pose | None, gaze: Sequence[float] | None = None) -> list[Finding]:
        out: list[Finding] = []
        if self.last_at and at < self.last_at:
            return out
        gap = at - self.last_at if self.last_at else 0
        self.last_at = at
        if self.baseline is None:
            return out
        if self.current is not None and (pose is None or gap > self.max_gap_ms):
            out += self._finish()
        if pose is None:
            return out
        offset = self.baseline.offset(pose, gaze)
        direction = _side(offset.yaw_k, offset.pitch_k)
        if self.current is not None and direction != self.current[0]:
            out += self._finish()
        if direction is None:
            return out
        strength = math.hypot(offset.yaw_k, offset.pitch_k)
        if self.current is None:
            self.current = [direction, at, at, strength, offset.yaw, offset.pitch]
        else:
            self.current[2] = at
            if strength > self.current[3]:
                self.current[3:] = [strength, offset.yaw, offset.pitch]
        return out

    def _finish(self) -> list[Finding]:
        direction, start, end, _strength, yaw, pitch = self.current  # type: ignore[misc]
        self.current = None
        glance = Glance(direction, start, end, yaw, pitch)
        self.glances.append(glance)
        while self.glances and glance.end - self.glances[0].start > TARGET_WINDOW_MS:
            self.glances.popleft()
        near = [g for g in self.glances if math.hypot(g.yaw - glance.yaw, g.pitch - glance.pitch) <= TARGET_RADIUS_DEG]
        if len(near) < TARGET_MIN or near[-1].end - near[0].start < TARGET_MIN_SPAN_MS:
            return []
        used = {id(g) for g in near}
        self.glances = deque(g for g in self.glances if id(g) not in used)
        yaw = float(np.mean([g.yaw for g in near]))
        pitch = float(np.mean([g.pitch for g in near]))
        span = near[-1].end - near[0].start
        confidence = min(0.9, 0.5 + 0.05 * (len(near) - TARGET_MIN))
        evidence = [Evidence(self.track_sid, self.stream, near[0].start, near[-1].end)] if self.track_sid else []
        return [self.episode.instant(near[0].start, confidence, evidence, ended_at=near[-1].end,
                                     details={"direction": direction, "glances": len(near), "yaw_deg": round(yaw, 1),
                                              "pitch_deg": round(pitch, 1), "span_s": int(span // 1000)})]

    def close(self, at: int | None = None) -> list[Finding]:
        self.current = None
        self.glances.clear()
        return []
