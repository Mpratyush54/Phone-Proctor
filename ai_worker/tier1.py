"""Tier 1: when the expensive detectors run, and how much CPU they may use.

Tier 0 (face count, screen code, placement, speech) runs on every sampled frame. Tier 1 (objects,
identity, head pose) runs on a session's tracks only while one of these triggers holds:

* ``episode``  a Tier 0 episode is open for the session,
* ``risk``     the control plane's risk score for the session (``/worker/state``) is at or above
               ``risk_threshold``,
* ``audit``    a random audit picked the session: every ``audit_period_s`` each session in the exam
               is picked with probability ``audit_rate`` and watched for ``audit_duration_s``,
* ``precheck`` a pre-exam check window that Tier 1 evaluates is open (id_face, gaze_calibration).

Identity re-checks run on their own schedule (identity.py) through the same budget: random
10-20 minute intervals, 30-60 s after a miss, and at once when the Tier 0 face count changes or a
face comes back after an absence (``TrackTier1.note_faces``, #118).

Budget: two token buckets, each shared fairly (with n tracks asking a bucket, one track gets at
most one frame every n / budget seconds, and never more than ``track_fps``):

* ``objects`` (``fps_budget``): the COCO object detector, on phone and laptop frames;
* ``pose``: YuNet faces, head pose and identity, on laptop frames only. Its budget scales with
  the expected number of laptop tracks (sessions in the state): ``pose_fps_per_track`` each, at
  least ``pose_fps_budget`` and at most ``pose_fps_max`` (AI_WORKER_POSE_FPS,
  AI_WORKER_POSE_FPS_PER_TRACK, AI_WORKER_POSE_FPS_MAX). A fixed 4 fps left a 10 s gaze
  calibration window fewer than 5 samples above about 8 tracks (#126).

An open pre-exam window (id_face, gaze_calibration) has priority in the pose bucket: its track
shares only with other open windows and may borrow up to a second of budget, which routine
sampling then waits for. A calibration window that still has fewer than MIN_BASELINE_SAMPLES head
poses when it closes keeps collecting for up to CALIBRATION_EXTEND_MS (``calibration_end``).
A session that still enters the exam without a head-pose baseline is calibrated from its first
minutes in the exam (``BASELINE_RETRY_MS``, ``TrackTier1``), and its check says so.

Head pose needs closely spaced samples (an excursion spans a few seconds, headpose.py), so it
has its own share: phone tracks never consume it, and a laptop frame admitted for pose runs the
object detector only if the objects bucket admits it too. A frame that is not admitted is
skipped, never queued, so a busy worker falls behind on coverage, not on latency.

Tier 0 first (#154 item 4): the worker's load governor (health.py) sets ``Tier1Scheduler.scale``
from how well Tier 0 keeps its sampling rate. Both buckets refill at ``scale`` times their budget,
and at 0 routine Tier 1 is off; an open pre-exam window is never shed.

Continuous checks that live here because they need Tier 1's baselines and models:

* Looking away on every Tier 0 sample of the laptop camera (``TrackTier1.tier0``): head pose from
  the Tier 0 face count's YuNet landmarks (free), and, when the session's baseline has gaze angles
  or speech was heard in the last seconds, the face mesh (facemesh.py, about 6 ms) for the eyes and
  the mouth (lips.py). The mesh is the first thing shed after Tier 1: it stops while the governor
  holds Tier 1 at 0, and the head-pose check goes on.
* The phone's desk view gets a routine object pass every ``desk_objects_s`` (default 30 s) from the
  objects bucket, also when nothing triggers Tier 1; a pass that sees something asks for a few
  closer samples (``CONFIRM_MS``) so the 3-of-5 rule decides in seconds, not minutes. Its object
  episodes then end through that rule, not when a trigger ends. A muted desk view (the phone shows
  its room camera for a moment) gets no object pass.
"""

from __future__ import annotations

import logging
import math
import random
import threading
import time
from collections import Counter, deque
from dataclasses import dataclass, field
from typing import Callable

import numpy as np

from ai_worker.facemesh import FaceMesh, GazeAngles, eye_gaze, gaze_angles, mouth_opening
from ai_worker.findings import Finding
from ai_worker.headpose import Baseline, GlanceTargetMonitor, LookingAwayMonitor, Pose, head_pose, landmarks_of
from ai_worker.identity import (ID_FACE_AREA_RATIO, MAX_CHECK_FACES, MIN_LIVE_FRAMES, FaceAnalyzer, IdentityMonitor, IdVerdict,
                                TemplateStore, card_regions, cosine, face_area, id_face_verdict, split_id_faces, template)
from ai_worker.lips import MAX_YAW_DEG, WINDOW_MS as LIP_WINDOW_MS, LipSyncMonitor, SpeechTimeline
from ai_worker.objects import Counts, ObjectDetector, ObjectMonitor, summarize

log = logging.getLogger("ai_worker.tier1")

#: Pre-exam windows Tier 1 works on (laptop camera).
PRECHECK_STEPS = frozenset({"id_face", "gaze_calibration"})
#: Kept per session while a pre-exam window may still need them.
KEEP_SAMPLES = 400
#: A calibration window short of head poses keeps collecting this long after it closes.
CALIBRATION_EXTEND_MS = 30_000
#: No baseline at the exam start: calibrate from the session's first minutes in the exam ...
BASELINE_RETRY_MS = 180_000
#: ... once this many head poses are in.
BASELINE_RETRY_SAMPLES = 20
#: A routine desk-view object pass that sees something asks for closer samples this long.
CONFIRM_MS = 20_000

@dataclass
class Tier1Config:
    #: Object-detector frames per second across all sessions (phone and laptop tracks).
    fps_budget: float = 4.0
    #: Face / head-pose / identity frames per second across all laptop tracks (cheap: YuNet + PnP):
    #: at least this, ...
    pose_fps_budget: float = 4.0
    #: ... or this much per expected laptop track (sessions in the state), ...
    pose_fps_per_track: float = 0.75
    #: ... but never more than this.
    pose_fps_max: float = 48.0
    #: Per-track ceiling, so one triggered session cannot use the whole budget when alone.
    track_fps: float = 2.0
    risk_threshold: float = 4.0
    audit_period_s: float = 300.0
    audit_rate: float = 0.05
    audit_duration_s: float = 60.0
    #: A track that has not asked for this long no longer counts for the fair share.
    active_window_s: float = 3.0
    #: Routine object pass on the phone's desk view every this many seconds (0: only when triggered).
    desk_objects_s: float = 30.0
    #: Face mesh (mouth and eyes) on the laptop camera; off: head pose only.
    mesh: bool = True


POOL_OBJECTS = "objects"
POOL_POSE = "pose"


def pool_of(key: str) -> str:
    """The bucket a track draws from by default: laptop webcams sample for head pose."""
    return POOL_POSE if key.endswith(":laptop:camera") else POOL_OBJECTS


@dataclass
class _Bucket:
    """One token bucket and its fair-share bookkeeping."""
    budget: float
    tokens: float = 0.0
    refilled: float | None = None
    last: dict[str, float] = field(default_factory=dict)
    asked: dict[str, float] = field(default_factory=dict)
    #: Tracks asking for an open pre-exam window (priority), a subset of `asked`.
    priority: dict[str, float] = field(default_factory=dict)


@dataclass
class Tier1Scheduler:
    config: Tier1Config = field(default_factory=Tier1Config)
    rng: random.Random = field(default_factory=random.Random)
    risks: dict[str, float] = field(default_factory=dict)
    audits: dict[str, float] = field(default_factory=dict)
    _round: int | None = None
    _buckets: dict[str, _Bucket] = field(default_factory=dict)
    #: Laptop tracks the worker expects (sessions listed in the state): scales the pose budget.
    expected_tracks: int = 0
    #: Tier 1's share of its budgets, set by the load governor (health.py, #154): 1 all, 0 off (pre-exam windows excepted).
    scale: float = 1.0
    admitted: int = 0
    skipped: int = 0
    _lock: threading.Lock = field(default_factory=threading.Lock, repr=False)

    # ------------------------------------------------------------ triggers

    def update(self, risks: dict[str, float], in_exam: set[str], now: float) -> None:
        """Apply a state poll: risk scores, and the random audit lottery once per period."""
        self.risks = {s: float(r) for s, r in risks.items()}
        self.audits = {s: until for s, until in self.audits.items() if until > now and s in in_exam}
        current = math.floor(now / max(self.config.audit_period_s, 1.0))
        if self._round != current:
            self._round = current
            for session_id in sorted(in_exam):
                if self.rng.random() < self.config.audit_rate:
                    self.audits[session_id] = now + self.config.audit_duration_s

    def reasons(self, session_id: str, now: float, episode_open: bool = False, precheck: bool = False) -> list[str]:
        out = []
        if episode_open:
            out.append("episode")
        if self.risks.get(session_id, 0.0) >= self.config.risk_threshold:
            out.append("risk")
        if self.audits.get(session_id, 0.0) > now:
            out.append("audit")
        if precheck:
            out.append("precheck")
        return out

    # ------------------------------------------------------------ budget

    def pose_budget(self) -> float:
        """The pose bucket's budget: scaled with the expected laptop tracks, within its bounds."""
        c = self.config
        scaled = max(c.pose_fps_budget, c.pose_fps_per_track * max(0, self.expected_tracks))
        return max(0.01, min(scaled, max(c.pose_fps_max, c.pose_fps_budget)))

    def _bucket(self, pool: str) -> _Bucket:
        bucket = self._buckets.get(pool)
        if bucket is None:
            budget = self.config.pose_fps_budget if pool == POOL_POSE else self.config.fps_budget
            bucket = self._buckets[pool] = _Bucket(max(budget, 0.01))
        if pool == POOL_POSE:
            bucket.budget = self.pose_budget()
        return bucket

    def admit(self, key: str, now: float, pool: str | None = None, priority: bool = False) -> bool:
        """May track `key` run Tier 1 on a frame now (from `pool`, by default the track's own)?
        `priority`: an open pre-exam window, served before routine sampling. Skips (returns False)
        rather than queueing. Thread-safe: tracks are processed in worker threads."""
        with self._lock:
            return self._admit(self._bucket(pool or pool_of(key)), key, now, priority)

    def _admit(self, bucket: _Bucket, key: str, now: float, priority: bool = False) -> bool:
        bucket.asked[key] = now
        if priority:
            bucket.priority[key] = now
        else:
            bucket.priority.pop(key, None)
        for other in [k for k, at in bucket.asked.items() if now - at > self.config.active_window_s]:
            del bucket.asked[other]
            bucket.last.pop(other, None)
            bucket.priority.pop(other, None)
        # Tier 0 first (#154): routine sampling gets the governor's share of the budget, none at 0.
        scale = 1.0 if priority else max(0.0, min(1.0, self.scale))
        if scale <= 0.0:
            self.skipped += 1
            return False
        budget = max(bucket.budget * scale, 0.01)
        ceiling = max(1.0, budget)
        if bucket.refilled is None:
            bucket.tokens = min(1.0, budget)
        else:
            bucket.tokens = min(ceiling, bucket.tokens + (now - bucket.refilled) * budget)
        bucket.refilled = now
        floor = 1.0 / max(self.config.track_fps, 0.01)
        if priority:
            # Shares only with other open windows, and may borrow up to a second of budget.
            share = max(len(bucket.priority) / budget, floor)
            enough = bucket.tokens >= 1.0 - ceiling
        else:
            share = max(len(bucket.asked) / budget, floor)
            enough = bucket.tokens >= 1.0
        last = bucket.last.get(key)
        if (last is not None and now - last < share) or not enough:
            self.skipped += 1
            return False
        bucket.tokens -= 1.0
        bucket.last[key] = now
        self.admitted += 1
        return True

    def interval(self, key: str, pool: str | None = None, priority: bool = False) -> float:
        """Sampling interval a triggered track should use (its fair share of its pool)."""
        with self._lock:
            bucket = self._bucket(pool or pool_of(key))
            askers = bucket.priority if priority else bucket.asked
            n = max(1, len(askers) or 1)
            scale = 1.0 if priority else max(0.0, min(1.0, self.scale))
            if scale <= 0.0:
                return float("inf")  # shed (#154): no routine Tier 1 sampling until Tier 0 keeps up again
            return max(n / (bucket.budget * scale), 1.0 / max(self.config.track_fps, 0.01))


# ---------------------------------------------------------------- runtime


class SharedModel:
    """One model instance for every track of the worker, with its calls serialized.

    OpenCV DNN nets are not re-entrant, which is why each track used to load its own NanoDet,
    YuNet and SFace nets (about 80 MB per triggered track). Tier 1 runs inside one frame budget
    for the whole worker (``Tier1Config.fps_budget``), so a lock costs nothing measurable while
    memory no longer grows with the number of tracks that were ever triggered."""

    def __init__(self, target) -> None:
        object.__setattr__(self, "_target", target)
        object.__setattr__(self, "_call_lock", threading.Lock())

    def __getattr__(self, name: str):
        value = getattr(self._target, name)
        if not callable(value):
            return value
        lock = self._call_lock

        def call(*args, **kwargs):
            with lock:
                return value(*args, **kwargs)
        return call


class Tier1Runtime:
    """Everything Tier 1 keeps for the worker: scheduler, per-session baselines, selfie embeddings
    of an open id_face window, enrolled templates (memory only) and the models' availability."""

    def __init__(self, config: Tier1Config | None = None, model_dir: str | None = None, object_model: str = "nanodet",
                 counters: Counter | None = None, rng: random.Random | None = None,
                 clock: Callable[[], float] = time.monotonic) -> None:
        self.scheduler = Tier1Scheduler(config or Tier1Config(), rng or random.Random())
        self.model_dir = model_dir
        self.object_model = object_model
        self.counters: Counter = counters if counters is not None else Counter()
        self.clock = clock
        self.templates = TemplateStore()
        self.baselines: dict[str, Baseline] = {}
        self.selfies: dict[str, deque[tuple[int, np.ndarray]]] = {}
        #: Head poses (and gaze angles when the eyes were read) for calibration windows.
        self.poses: dict[str, deque[tuple[int, Pose, GazeAngles | None]]] = {}
        self.open_episodes: dict[str, set[str]] = {}
        #: When each session's laptop microphone heard speech (lips.py), written by its SpeechMonitor.
        self.timelines: dict[str, SpeechTimeline] = {}
        #: Models found missing (or altered): their detectors stay off.
        self.unavailable: set[str] = set()
        self._still_analyzer: FaceAnalyzer | None = None
        #: Called with (session_id, baseline) for a baseline derived in the exam (to store it).
        self.on_baseline: Callable[[str, Baseline], None] | None = None
        self._lock = threading.Lock()
        #: Models are loaded once and shared by every track (see SharedModel).
        self._models_lock = threading.Lock()
        self._shared_detector: SharedModel | None = None
        self._shared_analyzer: SharedModel | None = None
        self._shared_mesh: SharedModel | None = None
        if not self.scheduler.config.mesh:
            self.unavailable.add("mesh")

    # ------------------------------------------------------------ state

    def note(self, findings: list[Finding]) -> None:
        """Track open episodes (any tier): an open one triggers Tier 1 for its session."""
        for finding in findings:
            rows = self.open_episodes.setdefault(finding.session_id, set())
            if finding.phase == "start":
                rows.add(finding.episode_id)
            elif finding.phase == "end":
                rows.discard(finding.episode_id)

    def update(self, risks: dict[str, float], in_exam: set[str], listed: set[str]) -> None:
        """A state poll. Sessions no longer listed (ended) lose their biometric template and baseline."""
        self.scheduler.update(risks, in_exam, self.clock())
        self.scheduler.expected_tracks = len(listed)
        with self._lock:
            self.templates.keep_only(listed)
            for store in (self.baselines, self.selfies, self.poses, self.open_episodes, self.timelines):
                for session_id in [s for s in store if s not in listed]:
                    del store[session_id]

    def clear(self) -> None:
        """Exam closed or worker stopping: drop every template and baseline."""
        with self._lock:
            self.templates.keep_only(set())
            self.baselines.clear()
            self.selfies.clear()
            self.poses.clear()
            self.open_episodes.clear()
            self.timelines.clear()

    def timeline(self, session_id: str, track_sid: str | None = None) -> SpeechTimeline:
        """The session's speech timeline (created by its microphone track; `track_sid` names it)."""
        with self._lock:
            timeline = self.timelines.get(session_id)
            if timeline is None:
                timeline = self.timelines[session_id] = SpeechTimeline(track_sid or "")
            elif track_sid:
                timeline.track_sid = track_sid
            return timeline

    def mesh_allowed(self) -> bool:
        """The face mesh runs on Tier 0 samples unless the governor has shed all of Tier 1 (#154)."""
        return "mesh" not in self.unavailable and self.scheduler.scale > 0.0

    def reasons(self, session_id: str, precheck: bool = False) -> list[str]:
        return self.scheduler.reasons(session_id, self.clock(), bool(self.open_episodes.get(session_id)), precheck)

    # ------------------------------------------------------------ models

    def object_detector(self) -> ObjectDetector | None:
        """The worker's one object detector (shared by every track), loaded on first use."""
        with self._models_lock:
            if self._shared_detector is None and "objects" not in self.unavailable:
                detector = self._load_object_detector()
                self._shared_detector = SharedModel(detector) if detector is not None else None
            return self._shared_detector  # type: ignore[return-value]

    def face_analyzer(self) -> FaceAnalyzer | None:
        """The worker's one face analyzer (YuNet landmarks + SFace), shared by every track."""
        with self._models_lock:
            if self._shared_analyzer is None and "faces" not in self.unavailable:
                analyzer = self._load_face_analyzer()
                self._shared_analyzer = SharedModel(analyzer) if analyzer is not None else None
            return self._shared_analyzer  # type: ignore[return-value]

    def face_mesh(self) -> FaceMesh | None:
        """The worker's one face-mesh model (mouth and eyes), shared by every laptop track."""
        with self._models_lock:
            if self._shared_mesh is None and "mesh" not in self.unavailable:
                try:
                    self._shared_mesh = SharedModel(FaceMesh(self.model_dir))
                except (FileNotFoundError, ValueError) as error:
                    self.unavailable.add("mesh")
                    log.warning("face mesh unavailable", extra={"error": str(error)})
                except Exception as error:  # cv2.error: an OpenCV that cannot read the model
                    self.unavailable.add("mesh")
                    log.warning("face mesh unavailable", extra={"error": type(error).__name__})
            return self._shared_mesh  # type: ignore[return-value]

    def _load_object_detector(self) -> ObjectDetector | None:
        if "objects" in self.unavailable:
            return None
        try:
            return ObjectDetector(self.object_model, self.model_dir)
        except (FileNotFoundError, ValueError) as error:
            self.unavailable.add("objects")
            log.warning("object detector unavailable", extra={"error": str(error)})
            return None

    def _load_face_analyzer(self) -> FaceAnalyzer | None:
        if "faces" in self.unavailable:
            return None
        try:
            return FaceAnalyzer(self.model_dir, need_sface="identity" not in self.unavailable)
        except FileNotFoundError as error:
            if "identity" not in self.unavailable and "sface" in str(error):
                # Head pose only needs YuNet.
                self.unavailable.add("identity")
                log.warning("identity model unavailable", extra={"error": str(error)})
                return self._load_face_analyzer()
            self.unavailable.add("faces")
            log.warning("face analyzer unavailable", extra={"error": str(error)})
            return None

    # ------------------------------------------------------------ pre-exam windows

    def record_selfie(self, session_id: str, at: int, embedding: np.ndarray) -> None:
        with self._lock:
            rows = self.selfies.setdefault(session_id, deque(maxlen=KEEP_SAMPLES))
            rows.append((at, embedding))

    def record_pose(self, session_id: str, at: int, pose: Pose, gaze: GazeAngles | None = None) -> None:
        with self._lock:
            rows = self.poses.setdefault(session_id, deque(maxlen=KEEP_SAMPLES))
            rows.append((at, pose, gaze))

    def window_poses(self, session_id: str, started_at: int, ended_at: int) -> list[Pose]:
        """Head poses recorded in a gaze_calibration window (worker clock), for its verdict."""
        with self._lock:
            return [p for at, p, _g in self.poses.get(session_id, ()) if started_at <= at <= ended_at]

    def _window(self, session_id: str, started_at: int, ended_at: int) -> tuple[list[Pose], list[GazeAngles]]:
        rows = [(p, g) for at, p, g in self.poses.get(session_id, ()) if started_at <= at <= ended_at]
        return [p for p, _g in rows], [g for _p, g in rows if g is not None]

    def calibration_end(self, session_id: str, started_at: int, ended_at: int, now: int) -> int | None:
        """Effective end of a gaze_calibration window: its end when it holds MIN_BASELINE_SAMPLES head
        poses, else the time of the pose that completes them after it, at most CALIBRATION_EXTEND_MS
        later. None while still collecting."""
        from ai_worker.headpose import MIN_BASELINE_SAMPLES
        with self._lock:
            times = sorted(at for at, _p, _g in self.poses.get(session_id, ()) if started_at <= at <= ended_at + CALIBRATION_EXTEND_MS)
        if sum(1 for at in times if at <= ended_at) >= MIN_BASELINE_SAMPLES:
            return ended_at
        if len(times) >= MIN_BASELINE_SAMPLES:
            return times[MIN_BASELINE_SAMPLES - 1]
        if now >= ended_at + CALIBRATION_EXTEND_MS:
            return ended_at + CALIBRATION_EXTEND_MS
        return None

    def calibrate_in_exam(self, session_id: str, started_at: int, now: int, final: bool = False) -> Baseline | None:
        """No baseline at the exam start: one from the head poses of the session's first minutes in
        the exam, once BASELINE_RETRY_SAMPLES are in (or, `final`, MIN_BASELINE_SAMPLES)."""
        from ai_worker.headpose import MIN_BASELINE_SAMPLES
        with self._lock:
            if session_id in self.baselines:
                return None
            poses, gazes = self._window(session_id, started_at, now)
            if len(poses) < (MIN_BASELINE_SAMPLES if final else BASELINE_RETRY_SAMPLES):
                return None
            baseline = Baseline.from_poses(poses, gazes)
            if baseline is None:
                return None
            self.baselines[session_id] = baseline
            self.poses.pop(session_id, None)
        self.counters["tier1.calibrated_in_exam"] += 1
        if self.on_baseline is not None:
            self.on_baseline(session_id, baseline)
        return baseline

    def calibrate(self, session_id: str, started_at: int, ended_at: int) -> Baseline | None:
        """Head-pose baseline from the gaze_calibration window (worker clock)."""
        with self._lock:
            poses, gazes = self._window(session_id, started_at, ended_at)
        baseline = Baseline.from_poses(poses, gazes)
        if baseline is not None:
            self.baselines[session_id] = baseline
            self.counters["tier1.calibrated"] += 1
        else:
            self.counters["tier1.calibration_too_few"] += 1
        return baseline

    def id_face(self, session_id: str, started_at: int, ended_at: int, still: bytes | None) -> IdVerdict | None:
        """Identity part of the id_face verdict, and enrolment of the selfie template.
        None when identity is unavailable (models missing)."""
        import cv2
        with self._lock:
            live = [e for at, e in self.selfies.get(session_id, ()) if started_at <= at <= ended_at]
            self.selfies.pop(session_id, None)
        if "identity" in self.unavailable or "faces" in self.unavailable:
            return None
        if self._still_analyzer is None:
            self._still_analyzer = self.face_analyzer()
        analyzer = self._still_analyzer
        if analyzer is None or not analyzer.can_embed:
            return None
        if len(live) >= MIN_LIVE_FRAMES:
            self.templates.enroll(session_id, template(live))
            self.counters["tier1.enrolled"] += 1
        if still is None:
            return IdVerdict("review", ["id_still_unavailable"], None)
        image = cv2.imdecode(np.frombuffer(still, np.uint8), cv2.IMREAD_COLOR)
        if image is None:
            return IdVerdict("review", ["id_still_unreadable"], None)
        photos, _live_faces = split_id_faces(analyzer.faces(image), image.shape[0])
        id_embedding = analyzer.embed(image, min(photos, key=face_area)) if photos else None
        verdict = id_face_verdict(id_embedding, live)
        self.counters[f"tier1.id_face.{verdict.verdict}"] += 1
        return verdict


class TrackTier1:
    """Tier 1 for one camera track: objects on both cameras; head pose and identity on the webcam."""

    def __init__(self, runtime: Tier1Runtime, session_id: str, track_sid: str, stream: str) -> None:
        self.runtime = runtime
        self.session_id = session_id
        self.track_sid = track_sid
        self.stream = stream
        self.key = f"{session_id}:{stream}"
        self.laptop = stream == "laptop:camera"
        self.objects = ObjectMonitor(session_id, track_sid, stream)
        self.gaze = LookingAwayMonitor(session_id, track_sid, stream) if self.laptop else None
        self.targets = GlanceTargetMonitor(session_id, track_sid, stream) if self.laptop else None
        self.lips = LipSyncMonitor(session_id, track_sid, stream) if self.laptop else None
        self.identity = IdentityMonitor(session_id, track_sid, stream, rng=runtime.scheduler.rng) if self.laptop else None
        self._detector: ObjectDetector | None = None
        self._analyzer: FaceAnalyzer | None = None
        self._mesh: FaceMesh | None = None
        #: Routine object passes (phone desk view): the last one, and closer samples asked for until then.
        self.desk = stream == "phone:camera" and runtime.scheduler.config.desk_objects_s > 0
        self.last_routine: int | None = None
        self.confirm_until = 0
        #: Tier 0's sampling interval (seconds), which bounds the gap between looking-away samples.
        self.tier0_interval: float | None = None
        self._loaded: set[str] = set()
        #: id_face window: faces in the last analysed frame much smaller than the candidate's and not
        #: on a detected card. The card's photo with a faint outline, or someone far behind: review.
        self.unverified_faces = 0
        #: First frame of this session in the exam (in-exam calibration retry).
        self.exam_since: int | None = None
        #: Seconds spent in frame() so far (#154): the worker charges them to Tier 1, not to the Tier 0 pacer.
        self.spent = 0.0
        #: Seconds spent in tier0() (looking away, face mesh): Tier 0's, measured for the benchmark and stats.
        self.tier0_spent = 0.0

    def note_faces(self, at: int, count: int) -> None:
        """Tier 0 face count of a sampled frame: a face reappearing after an absence, or the number
        of faces changing, makes an identity re-check due at once (a seat swap takes seconds;
        IdentityMonitor.faces_seen rate limits it)."""
        if self.identity is not None:
            self.identity.faces_seen(at, count)

    #: The #119 name for the same hook.
    faces_seen = note_faces

    def _pre(self, steps: set[str]) -> set[str]:
        return set(steps) & PRECHECK_STEPS if self.laptop else set()

    def _calibrating(self, authorized: bool, at: int) -> bool:
        """In the exam without a head-pose baseline, within its first BASELINE_RETRY_MS: collect poses."""
        if not (self.laptop and authorized) or "faces" in self.runtime.unavailable:
            if not authorized:
                self.exam_since = None
            return False
        if self.exam_since is None:
            self.exam_since = at
        return self.session_id not in self.runtime.baselines and at - self.exam_since <= BASELINE_RETRY_MS

    def _identity_due(self, authorized: bool, at: int) -> bool:
        return (self.identity is not None and authorized and self.session_id in self.runtime.templates
                and self.identity.due(at))

    def _routine_due(self, authorized: bool, at: int, muted: bool = False) -> bool:
        """The desk view's routine object pass, or the closer samples one asked for, is due."""
        if not (self.desk and authorized) or muted:
            return False
        if at < self.confirm_until:
            return True
        return self.last_routine is None or at - self.last_routine >= self.runtime.scheduler.config.desk_objects_s * 1000

    def wanted(self, authorized: bool, steps: set[str], at: int, muted: bool = False) -> bool:
        """Should this track sample frames for Tier 1 now (before the budget decides)?"""
        if self._pre(steps):
            return True
        return authorized and (bool(self.runtime.reasons(self.session_id)) or self._identity_due(authorized, at)
                               or self._calibrating(authorized, at) or self._routine_due(authorized, at, muted))

    def interval(self, steps: set[str] | None = None) -> float:
        return self.runtime.scheduler.interval(self.key, priority=bool(self._pre(steps or set())))

    def _models(self) -> tuple[ObjectDetector | None, FaceAnalyzer | None]:
        if "objects" not in self._loaded:
            self._loaded.add("objects")
            self._detector = self.runtime.object_detector()
            if self._detector is not None:
                self.objects = ObjectMonitor(self.session_id, self.track_sid, self.stream, self._detector.version)
        if self.laptop and "faces" not in self._loaded:
            self._loaded.add("faces")
            self._analyzer = self.runtime.face_analyzer()
            if self._analyzer is not None and self.gaze is not None and self.identity is not None:
                self.gaze.episode.version = self._analyzer.pose_version
                self.identity.episode.version = self._analyzer.version
                if self.targets is not None:
                    self.targets.episode.version = self._analyzer.pose_version
        return self._detector, self._analyzer

    def _face_mesh(self) -> FaceMesh | None:
        if not self.laptop:
            return None
        if "mesh" not in self._loaded:
            self._loaded.add("mesh")
            self._mesh = self.runtime.face_mesh()
            if self._mesh is not None and self.lips is not None:
                self.lips.episode.version = self._mesh.version
        return self._mesh

    def mesh_features(self, frame: np.ndarray, row, pose: Pose | None) -> tuple[GazeAngles | None, float | None]:
        """Gaze angles (head pose plus the eyes) and the mouth opening of the face in `row`, from the
        face mesh. (None, None) when the mesh is unavailable or does not see a face."""
        mesh = self._face_mesh()
        if mesh is None or row is None:
            return None, None
        try:
            result = mesh.landmarks(frame, row)
        except Exception as error:  # a malformed row or an OpenCV error must not cost the frame's other checks
            self.runtime.counters["tier1.mesh_errors"] += 1
            log.debug("face mesh failed", extra={"error": type(error).__name__})
            return None, None
        self.runtime.counters["tier1.runs.mesh"] += 1
        if result is None:
            return None, None
        eyes = eye_gaze(frame, result.points)
        gaze = gaze_angles(pose.yaw, pose.pitch, eyes) if eyes is not None and pose is not None else None
        # A face turned far from the camera has no reliable mouth reading.
        mouth = mouth_opening(result.points) if pose is None or abs(pose.yaw) <= MAX_YAW_DEG else None
        return gaze, mouth

    def _set_gap(self, interval_s: float) -> None:
        """Samples further apart break an excursion: Tier 0 and Tier 1 both feed the monitors, so the
        closer of their sampling intervals sets the limit."""
        if self.tier0_interval is not None:
            interval_s = min(interval_s, self.tier0_interval)
        if self.gaze is not None and self.targets is not None:
            self.gaze.max_gap_ms = self.targets.max_gap_ms = self.gaze.max_gap_ms_for(interval_s)

    def _look(self, at: int, pose: Pose | None, gaze: GazeAngles | None, interval_s: float) -> list[Finding]:
        """One looking-away sample for both monitors (Tier 0 or Tier 1), against the session's baseline."""
        if self.gaze is None or self.targets is None:
            return []
        self._set_gap(interval_s)
        baseline = self.runtime.baselines.get(self.session_id)
        self.gaze.baseline = self.targets.baseline = baseline
        if baseline is None:
            return []
        self.runtime.counters["tier1.runs.head_pose"] += 1
        return self.gaze.observe(at, pose, gaze) + self.targets.observe(at, pose, gaze)

    def tier0(self, frame: np.ndarray, at: int, rows, authorized: bool, interval_s: float | None = None) -> list[Finding]:
        """A Tier 0 sample of the laptop camera (in the exam, camera not muted): looking away from the
        face count's YuNet landmarks (`rows`, source-frame pixels; None from the Haar fallback), and
        the face mesh for the eyes and lips when the baseline uses the eyes or speech was heard.
        The mesh is skipped while the load governor has shed all of Tier 1."""
        if not self.laptop or not authorized or rows is None:
            return []
        started = time.perf_counter()
        try:
            interval_s = interval_s or self.tier0_interval or 1.0
            self.tier0_interval = interval_s
            runtime = self.runtime
            height, width = frame.shape[:2]
            main = max(rows, key=face_area) if len(rows) else None
            pose = head_pose(landmarks_of(main), width, height) if main is not None else None
            baseline = runtime.baselines.get(self.session_id)
            timeline = runtime.timelines.get(self.session_id)
            speech = timeline is not None and timeline.speech_ms(at - LIP_WINDOW_MS, at + 1_000) > 0
            gaze = mouth = None
            if main is not None and (speech or (baseline is not None and baseline.has_gaze)):
                if runtime.mesh_allowed():
                    gaze, mouth = self.mesh_features(frame, main, pose)
                else:
                    runtime.counters["tier0.mesh_shed"] += 1
            out = self._look(at, pose, gaze, interval_s)
            if self.lips is not None:
                out += self.lips.observe(at, mouth, timeline)
            return out
        finally:
            self.tier0_spent += time.perf_counter() - started

    def frame(self, frame: np.ndarray, at: int, authorized: bool, steps: set[str], muted: bool = False) -> tuple[list[Finding], int | None]:
        """Run the Tier 1 detectors this frame calls for. Returns findings and, when the webcam
        faces were analysed, the number of live faces (the ID card's photo not counted)."""
        started = time.perf_counter()
        try:
            return self._frame(frame, at, authorized, steps, muted)
        finally:
            self.spent += time.perf_counter() - started

    def _frame(self, frame: np.ndarray, at: int, authorized: bool, steps: set[str], muted: bool = False) -> tuple[list[Finding], int | None]:
        runtime = self.runtime
        counters = runtime.counters
        pre = self._pre(steps)
        reasons = runtime.reasons(self.session_id, precheck=bool(pre)) if authorized or pre else []
        triggered = authorized and any(r != "precheck" for r in reasons)
        identity_due = self._identity_due(authorized, at)
        calibrating = self._calibrating(authorized, at)
        routine = self._routine_due(authorized, at, muted)
        out: list[Finding] = []
        if not triggered and not self.desk and self.objects.open:
            # The trigger is gone: we stop looking, so the episode ends at the last observation.
            # (The desk view keeps its routine passes, so its episodes end by the 3-of-5 rule.)
            out += self.objects.close()
        if (self.exam_since is not None and not calibrating and self.session_id not in runtime.baselines
                and at - self.exam_since > BASELINE_RETRY_MS):
            # The retry window is over: use what it collected, if at all usable.
            runtime.calibrate_in_exam(self.session_id, self.exam_since, at, final=True)
        if not (triggered or pre or identity_due or calibrating or routine):
            return out, None
        now = runtime.clock()
        # Laptop: faces / pose / identity from the pose bucket, objects only if the objects bucket
        # also admits this frame. Phone: objects only (triggered, or the desk view's routine pass;
        # never while the desk view is muted). An open check window has priority.
        faces_ok = self.laptop and runtime.scheduler.admit(self.key, now, POOL_POSE, priority=bool(pre))
        objects_ok = ((triggered and not muted) or routine) and runtime.scheduler.admit(self.key, now, POOL_OBJECTS)
        if not (faces_ok or objects_ok):
            counters["tier1.skipped"] += 1
            return out, None
        counters["tier1.frames"] += 1
        for reason in reasons:
            counters[f"tier1.trigger.{reason}"] += 1
        if routine and not triggered:
            counters["tier1.trigger.routine"] += 1
        detector, analyzer = self._models()
        live_count: int | None = None
        self._set_gap(self.interval())
        if analyzer is not None and faces_ok:
            height, width = frame.shape[:2]
            faces = analyzer.faces(frame)
            counters["tier1.runs.faces"] += 1
            # Live frames: a smaller face is the ID card's photo only on a card-shaped region. Another
            # much smaller face (no card found around it) is unverified, not a second person: review.
            self.unverified_faces = 0
            if "id_face" in pre:
                _photos, live = split_id_faces(faces, height, card_regions(frame) if len(faces) > 1 else [])
                if len(live) > 1:
                    largest = max(face_area(r) for r in live)
                    small = [r for r in live if face_area(r) <= ID_FACE_AREA_RATIO * largest]
                    live = [r for r in live if not any(r is q for q in small)]
                    self.unverified_faces = len(small)
            else:
                live = faces
            live_count = len(live)
            main = max(live, key=face_area) if live else None
            pose = head_pose(landmarks_of(main), width, height) if main is not None else None
            if "id_face" in pre and main is not None and analyzer.can_embed:
                runtime.record_selfie(self.session_id, at, analyzer.embed(frame, main))
                counters["tier1.runs.identity"] += 1
            # Eyes and lips from the face mesh: for the gaze baseline, and the in-exam checks.
            gaze = mouth = None
            if main is not None and ("gaze_calibration" in pre or calibrating or authorized):
                gaze, mouth = self.mesh_features(frame, main, pose)
            if ("gaze_calibration" in pre or calibrating) and pose is not None:
                runtime.record_pose(self.session_id, at, pose, gaze)
                if calibrating and self.exam_since is not None:
                    runtime.calibrate_in_exam(self.session_id, self.exam_since, at)
            if triggered:
                out += self._look(at, pose, gaze, self.interval())
            if authorized and self.lips is not None:
                out += self.lips.observe(at, mouth, runtime.timelines.get(self.session_id))
            if identity_due and self.identity is not None:
                enrolled = runtime.templates.get(self.session_id)
                similarity = main_similarity = None
                unknown = False
                if enrolled is not None and main is not None and analyzer.can_embed:
                    # Every face in view (largest first, capped): in an overlapping seat swap the
                    # candidate may not be the largest face, and an unknown face is worth a soon re-check.
                    scores = [cosine(enrolled, analyzer.embed(frame, row))
                              for row in sorted(live, key=face_area, reverse=True)[:MAX_CHECK_FACES]]
                    similarity = max(scores)
                    unknown = min(scores) < self.identity.threshold
                    # The main (largest, keyboard-position) face is judged too (#130), except while an
                    # id_face step is open: the ID card held up to the camera may be the largest face.
                    main_similarity = None if "id_face" in pre else scores[0]
                counters["tier1.runs.identity"] += 1
                out += self.identity.observe(at, similarity, unknown_face=unknown, main_similarity=main_similarity)
        if objects_ok and detector is not None:
            detections = detector.detect(frame)
            counters["tier1.runs.objects"] += 1
            counts = summarize(at, detections, self.stream, frame.shape[:2])
            out += self.objects.observe(counts)
            if routine and at >= self.confirm_until:
                self.last_routine = at
                if seen_anything(counts):
                    # Something on the desk: a few closer samples let the 3-of-5 rule decide now.
                    self.confirm_until = at + CONFIRM_MS
                    counters["tier1.routine.confirm"] += 1
        return out, live_count

    def close(self, at: int) -> list[Finding]:
        out = self.objects.close(at)
        if self.gaze is not None:
            out += self.gaze.close(at)
        if self.targets is not None:
            out += self.targets.close(at)
        if self.lips is not None:
            out += self.lips.close(at, self.runtime.timelines.get(self.session_id))
        if self.identity is not None:
            out += self.identity.close(at)
        return out


def seen_anything(counts: Counts) -> bool:
    """A routine pass saw what one of the object rules looks for."""
    return counts.persons >= 2 or counts.phone > 0 or counts.book > 0 or counts.extra_screens > 0
