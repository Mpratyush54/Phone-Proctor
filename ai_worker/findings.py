"""Finding reports and the episode bookkeeping shared by every detector.

A detector opens an episode when its condition holds (``start``), and closes it with its
real end time (``end``). The control plane turns episodes into a risk score; the worker
never decides anything.
"""

from __future__ import annotations

import time
import uuid
from dataclasses import dataclass, field
from typing import Any

from ai_worker import DETECTOR_VERSION

FACE_ABSENT = "FACE_ABSENT"
MULTIPLE_FACES = "MULTIPLE_FACES"
SCREEN_CODE_MISSING = "SCREEN_CODE_MISSING"
SCREEN_CODE_MISMATCH = "SCREEN_CODE_MISMATCH"
PHONE_VIEW_CHANGED = "PHONE_VIEW_CHANGED"
SPEECH_DETECTED = "SPEECH_DETECTED"
# Tier 1 (triggered and budgeted, see tier1.py).
SECOND_PERSON = "SECOND_PERSON"
PHONE_ON_DESK = "PHONE_ON_DESK"
BOOK_OR_PAPER = "BOOK_OR_PAPER"
IDENTITY_MISMATCH = "IDENTITY_MISMATCH"
LOOKING_AWAY_PATTERN = "LOOKING_AWAY_PATTERN"
# Repeated glances at one spot away from the screen over minutes (headpose.GlanceTargetMonitor).
GLANCE_TARGET_PATTERN = "GLANCE_TARGET_PATTERN"
# Speech on the laptop microphone while the candidate's lips stay still (lips.py).
SPEECH_NOT_CANDIDATE = "SPEECH_NOT_CANDIDATE"
# A laptop, monitor or TV beyond the candidate's own in a camera's view (objects.py).
EXTRA_SCREEN = "EXTRA_SCREEN"
# Media health: a watched track stopped delivering frames or was muted (stall.py).
STREAM_STALLED = "STREAM_STALLED"


def now_ms() -> int:
    return int(time.time() * 1000)


@dataclass(frozen=True)
class Evidence:
    """Where to look: the track and the time range (epoch ms) the finding is based on."""
    track_sid: str
    stream: str  # laptop:camera | laptop:screen_share | laptop:microphone | phone:camera (desk view) | phone:front (room view)
    start: int
    end: int

    def to_json(self) -> dict[str, Any]:
        return {"track_sid": self.track_sid, "stream": self.stream, "from": self.start, "to": max(self.start, self.end)}


@dataclass
class Finding:
    session_id: str
    type: str
    phase: str  # start | end | instant
    confidence: float
    started_at: int
    episode_id: str
    detector: str
    ended_at: int | None = None
    evidence: list[Evidence] = field(default_factory=list)
    finding_id: str = field(default_factory=lambda: "f-" + uuid.uuid4().hex)
    #: Detector version when it is more specific than the worker's (Tier 1: worker version + model tag).
    version: str | None = None
    #: A few plain facts for the timeline (direction, counts, similarity). Never biometric data.
    details: dict[str, Any] | None = None

    def to_json(self) -> dict[str, Any]:
        body: dict[str, Any] = {
            "finding_id": self.finding_id, "episode_id": self.episode_id, "session_id": self.session_id, "type": self.type,
            "phase": self.phase, "confidence": round(min(1.0, max(0.0, self.confidence)), 3), "started_at": int(self.started_at),
            "evidence": [e.to_json() for e in self.evidence[:10]],
            "detector": {"name": self.detector, "version": self.version or DETECTOR_VERSION},
        }
        if self.ended_at is not None:
            body["ended_at"] = int(max(self.ended_at, self.started_at))
        if self.details:
            body["details"] = dict(self.details)
        return body


class Episode:
    """One open-or-closed occurrence of a condition for one session."""

    def __init__(self, session_id: str, kind: str, detector: str, version: str | None = None) -> None:
        self.session_id = session_id
        self.kind = kind
        self.detector = detector
        self.version = version
        self.id: str | None = None
        self.started_at = 0
        self.confidence = 0.0

    @property
    def open(self) -> bool:
        return self.id is not None

    def start(self, at: int, confidence: float, evidence: list[Evidence], details: dict[str, Any] | None = None) -> Finding:
        # Random on purpose (#144 S1): ids derived from the event (session, kind, start) would not dedupe
        # an old and a new shard reporting the same event during a reshard, since each dates it from its
        # own frames, and one worker could merge two real episodes starting in the same second. The
        # overlap is documented in docs/detection-limits.md ("Same event from two worker shards").
        self.id = f"ep-{self.kind.lower()}-{uuid.uuid4().hex[:16]}"
        self.started_at = at
        self.confidence = confidence
        return Finding(self.session_id, self.kind, "start", confidence, at, self.id, self.detector, evidence=evidence,
                       version=self.version, details=details)

    def update(self, confidence: float, evidence: list[Evidence], details: dict[str, Any] | None = None) -> Finding:
        """Re-report the open episode (same episode id, new finding id) with new evidence, e.g. a
        confirmed mismatch: the control plane keeps the higher confidence and re-evaluates."""
        assert self.id is not None, "episode is not open"
        self.confidence = max(self.confidence, confidence)
        return Finding(self.session_id, self.kind, "start", self.confidence, self.started_at, self.id, self.detector,
                       evidence=evidence, version=self.version, details=details)

    def end(self, at: int, evidence: list[Evidence], confidence: float | None = None,
            details: dict[str, Any] | None = None) -> Finding:
        assert self.id is not None, "episode is not open"
        finding = Finding(self.session_id, self.kind, "end", max(self.confidence, confidence or 0.0), self.started_at, self.id,
                          self.detector, ended_at=max(at, self.started_at), evidence=evidence, version=self.version, details=details)
        self.id = None
        return finding

    def instant(self, at: int, confidence: float, evidence: list[Evidence], ended_at: int | None = None,
                details: dict[str, Any] | None = None) -> Finding:
        episode = f"ep-{self.kind.lower()}-{uuid.uuid4().hex[:16]}"
        return Finding(self.session_id, self.kind, "instant", confidence, at, episode, self.detector, ended_at=ended_at or at,
                       evidence=evidence, version=self.version, details=details)
