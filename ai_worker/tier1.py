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
* ``pose`` (``pose_fps_budget``): YuNet faces, head pose and identity, on laptop frames only.

Head pose needs closely spaced samples (an excursion spans a few seconds, headpose.py), so it
has its own share: phone tracks never consume it, and a laptop frame admitted for pose runs the
object detector only if the objects bucket admits it too. A frame that is not admitted is
skipped, never queued, so a busy worker falls behind on coverage, not on latency.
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

from ai_worker.findings import Finding
from ai_worker.headpose import Baseline, LookingAwayMonitor, Pose, head_pose, landmarks_of
from ai_worker.identity import (MIN_LIVE_FRAMES, FaceAnalyzer, IdentityMonitor, IdVerdict, TemplateStore, card_regions, cosine,
                                face_area, id_face_verdict, split_id_faces, template)
from ai_worker.objects import ObjectDetector, ObjectMonitor, summarize

log = logging.getLogger("ai_worker.tier1")

#: Pre-exam windows Tier 1 works on (laptop camera).
PRECHECK_STEPS = frozenset({"id_face", "gaze_calibration"})
#: Kept per session while a pre-exam window may still need them.
KEEP_SAMPLES = 400


@dataclass
class Tier1Config:
    #: Object-detector frames per second across all sessions (phone and laptop tracks).
    fps_budget: float = 4.0
    #: Face / head-pose / identity frames per second across all laptop tracks (cheap: YuNet + PnP).
    pose_fps_budget: float = 4.0
    #: Per-track ceiling, so one triggered session cannot use the whole budget when alone.
    track_fps: float = 2.0
    risk_threshold: float = 4.0
    audit_period_s: float = 300.0
    audit_rate: float = 0.05
    audit_duration_s: float = 60.0
    #: A track that has not asked for this long no longer counts for the fair share.
    active_window_s: float = 3.0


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


@dataclass
class Tier1Scheduler:
    config: Tier1Config = field(default_factory=Tier1Config)
    rng: random.Random = field(default_factory=random.Random)
    risks: dict[str, float] = field(default_factory=dict)
    audits: dict[str, float] = field(default_factory=dict)
    _round: int | None = None
    _buckets: dict[str, _Bucket] = field(default_factory=dict)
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

    def _bucket(self, pool: str) -> _Bucket:
        bucket = self._buckets.get(pool)
        if bucket is None:
            budget = self.config.pose_fps_budget if pool == POOL_POSE else self.config.fps_budget
            bucket = self._buckets[pool] = _Bucket(max(budget, 0.01))
        return bucket

    def admit(self, key: str, now: float, pool: str | None = None) -> bool:
        """May track `key` run Tier 1 on a frame now (from `pool`, by default the track's own)?
        Skips (returns False) rather than queueing. Thread-safe: tracks are processed in worker threads."""
        with self._lock:
            return self._admit(self._bucket(pool or pool_of(key)), key, now)

    def _admit(self, bucket: _Bucket, key: str, now: float) -> bool:
        bucket.asked[key] = now
        for other in [k for k, at in bucket.asked.items() if now - at > self.config.active_window_s]:
            del bucket.asked[other]
            bucket.last.pop(other, None)
        budget = bucket.budget
        if bucket.refilled is None:
            bucket.tokens = min(1.0, budget)
        else:
            bucket.tokens = min(max(1.0, budget), bucket.tokens + (now - bucket.refilled) * budget)
        bucket.refilled = now
        share = max(len(bucket.asked) / budget, 1.0 / max(self.config.track_fps, 0.01))
        last = bucket.last.get(key)
        if (last is not None and now - last < share) or bucket.tokens < 1.0:
            self.skipped += 1
            return False
        bucket.tokens -= 1.0
        bucket.last[key] = now
        self.admitted += 1
        return True

    def interval(self, key: str, pool: str | None = None) -> float:
        """Sampling interval a triggered track should use (its fair share of its pool)."""
        with self._lock:
            bucket = self._bucket(pool or pool_of(key))
            n = max(1, len(bucket.asked) or 1)
            return max(n / bucket.budget, 1.0 / max(self.config.track_fps, 0.01))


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
        self.poses: dict[str, deque[tuple[int, Pose]]] = {}
        self.open_episodes: dict[str, set[str]] = {}
        #: Models found missing (or altered): their detectors stay off.
        self.unavailable: set[str] = set()
        self._still_analyzer: FaceAnalyzer | None = None
        self._lock = threading.Lock()
        #: Models are loaded once and shared by every track (see SharedModel).
        self._models_lock = threading.Lock()
        self._shared_detector: SharedModel | None = None
        self._shared_analyzer: SharedModel | None = None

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
        with self._lock:
            self.templates.keep_only(listed)
            for store in (self.baselines, self.selfies, self.poses, self.open_episodes):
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

    def record_pose(self, session_id: str, at: int, pose: Pose) -> None:
        with self._lock:
            rows = self.poses.setdefault(session_id, deque(maxlen=KEEP_SAMPLES))
            rows.append((at, pose))

    def window_poses(self, session_id: str, started_at: int, ended_at: int) -> list[Pose]:
        """Head poses recorded in a gaze_calibration window (worker clock), for its verdict."""
        with self._lock:
            return [p for at, p in self.poses.get(session_id, ()) if started_at <= at <= ended_at]

    def calibrate(self, session_id: str, started_at: int, ended_at: int) -> Baseline | None:
        """Head-pose baseline from the gaze_calibration window (worker clock)."""
        with self._lock:
            poses = [p for at, p in self.poses.get(session_id, ()) if started_at <= at <= ended_at]
        baseline = Baseline.from_poses(poses)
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
        self.identity = IdentityMonitor(session_id, track_sid, stream, rng=runtime.scheduler.rng) if self.laptop else None
        self._detector: ObjectDetector | None = None
        self._analyzer: FaceAnalyzer | None = None
        self._loaded: set[str] = set()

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

    def _identity_due(self, authorized: bool, at: int) -> bool:
        return (self.identity is not None and authorized and self.session_id in self.runtime.templates
                and self.identity.due(at))

    def wanted(self, authorized: bool, steps: set[str], at: int) -> bool:
        """Should this track sample frames for Tier 1 now (before the budget decides)?"""
        if self._pre(steps):
            return True
        return authorized and (bool(self.runtime.reasons(self.session_id)) or self._identity_due(authorized, at))

    def interval(self) -> float:
        return self.runtime.scheduler.interval(self.key)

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
        return self._detector, self._analyzer

    def frame(self, frame: np.ndarray, at: int, authorized: bool, steps: set[str]) -> tuple[list[Finding], int | None]:
        """Run the Tier 1 detectors this frame calls for. Returns findings and, when the webcam
        faces were analysed, the number of live faces (the ID card's photo not counted)."""
        runtime = self.runtime
        counters = runtime.counters
        pre = self._pre(steps)
        reasons = runtime.reasons(self.session_id, precheck=bool(pre)) if authorized or pre else []
        triggered = authorized and any(r != "precheck" for r in reasons)
        identity_due = self._identity_due(authorized, at)
        out: list[Finding] = []
        if not triggered and self.objects.open:
            # The trigger is gone: we stop looking, so the episode ends at the last observation.
            out += self.objects.close()
        if not (triggered or pre or identity_due):
            return out, None
        now = runtime.clock()
        # Laptop: faces / pose / identity from the pose bucket, objects only if the objects bucket
        # also admits this frame. Phone: objects only.
        faces_ok = self.laptop and runtime.scheduler.admit(self.key, now, POOL_POSE)
        objects_ok = triggered and runtime.scheduler.admit(self.key, now, POOL_OBJECTS)
        if not (faces_ok or objects_ok):
            counters["tier1.skipped"] += 1
            return out, None
        counters["tier1.frames"] += 1
        for reason in reasons:
            counters[f"tier1.trigger.{reason}"] += 1
        detector, analyzer = self._models()
        live_count: int | None = None
        if self.gaze is not None:
            self.gaze.max_gap_ms = self.gaze.max_gap_ms_for(self.interval())
        if analyzer is not None and faces_ok:
            height, width = frame.shape[:2]
            faces = analyzer.faces(frame)
            counters["tier1.runs.faces"] += 1
            # Live frames: a smaller face is the ID card's photo only on a card-shaped region.
            _photos, live = split_id_faces(faces, height, card_regions(frame) if faces else []) if "id_face" in pre else ([], faces)
            live_count = len(live)
            main = max(live, key=face_area) if live else None
            pose = head_pose(landmarks_of(main), width, height) if main is not None else None
            if "id_face" in pre and main is not None and analyzer.can_embed:
                runtime.record_selfie(self.session_id, at, analyzer.embed(frame, main))
                counters["tier1.runs.identity"] += 1
            if "gaze_calibration" in pre and pose is not None:
                runtime.record_pose(self.session_id, at, pose)
            if triggered and self.gaze is not None:
                self.gaze.baseline = runtime.baselines.get(self.session_id)
                if self.gaze.baseline is not None:
                    counters["tier1.runs.head_pose"] += 1
                    out += self.gaze.observe(at, pose)
            if identity_due and self.identity is not None:
                enrolled = runtime.templates.get(self.session_id)
                similarity = None
                if enrolled is not None and main is not None and analyzer.can_embed:
                    similarity = cosine(enrolled, analyzer.embed(frame, main))
                counters["tier1.runs.identity"] += 1
                out += self.identity.observe(at, similarity)
        if objects_ok and detector is not None:
            detections = detector.detect(frame)
            counters["tier1.runs.objects"] += 1
            out += self.objects.observe(summarize(at, detections, self.stream, frame.shape[:2]))
        return out, live_count

    def close(self, at: int) -> list[Finding]:
        out = self.objects.close(at)
        if self.gaze is not None:
            out += self.gaze.close(at)
        if self.identity is not None:
            out += self.identity.close(at)
        return out
