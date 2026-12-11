"""Face count on the laptop camera (Tier 0).

``FaceCounter`` uses OpenCV's YuNet detector when its model file is present and matches the
pinned SHA-256, and falls back to the Haar cascade bundled with OpenCV otherwise.
``FacePresenceMonitor`` is the hysteresis state machine: FACE_ABSENT opens after at least 5
of the last 8 samples saw no face, MULTIPLE_FACES after at least 3 of the last 5 saw two or
more; each closes with its real end time once faces are back to normal. Only frames that were
seen count (#154 item 1): a camera that delivers no frames (a stalled or muted stream, a media
outage, a track starting or ending) is the stream watchdog's STREAM_STALLED, never "no face", and
samples on either side of a gap of more than FACE_GAP_RESET_MS are not one run.
``RoomPeopleMonitor`` does the same for the phone's room view (back camera, #115), where any
face is someone other than the candidate: SECOND_PERSON.
"""

from __future__ import annotations

import hashlib
import logging
import os
from collections import deque
from pathlib import Path
from typing import NamedTuple

import numpy as np

from ai_worker.findings import FACE_ABSENT, MULTIPLE_FACES, SECOND_PERSON, Episode, Evidence, Finding

log = logging.getLogger("ai_worker.faces")

YUNET_FILE = "face_detection_yunet_2023mar.onnx"
# opencv_zoo commit f12e12798e8314f7c074a6656816c048dcc95b7a (Git LFS oid).
YUNET_SHA256 = "8f2383e4dd3cfbb4553ea8718107fc0423210dc964f9f4280604804ed2552fa4"
DETECTOR = "face_count"

ABSENT_WINDOW, ABSENT_MIN = 8, 5
MULTI_WINDOW, MULTI_MIN = 5, 3
# Consecutive normal samples that close an episode.
CLEAR_RUN = 3
#: Samples further apart than this are not one run (#154 item 1): the window starts over after a gap.
#: Above the slowest Tier 0 sampling (service.MAX_INTERVAL_S, 5 s), so a backed-off sampler keeps its runs.
FACE_GAP_RESET_MS = 8_000


def find_model(model_dir: str | None = None) -> Path | None:
    """The YuNet model if present and intact: AI_WORKER_MODEL_DIR, else .local/models in this or a parent directory."""
    candidates: list[Path] = []
    if model_dir:
        candidates.append(Path(model_dir) / YUNET_FILE)
    here = Path(__file__).resolve()
    for parent in here.parents:
        candidates.append(parent / ".local" / "models" / YUNET_FILE)
    for path in candidates:
        if path.is_file():
            digest = hashlib.sha256(path.read_bytes()).hexdigest()
            if digest == YUNET_SHA256:
                return path
            log.warning("face model checksum mismatch; ignoring", extra={"path": str(path)})
    return None


class FaceCounter:
    """Counts faces in a BGR frame. Not thread-safe: use one per track."""

    def __init__(self, model_dir: str | None = None, score_threshold: float = 0.7) -> None:
        import cv2
        self._cv2 = cv2
        self._size: tuple[int, int] | None = None
        model = find_model(model_dir if model_dir is not None else os.environ.get("AI_WORKER_MODEL_DIR"))
        self.backend = "yunet" if model else "haar"
        if model:
            self._yunet = cv2.FaceDetectorYN.create(str(model), "", (320, 240), score_threshold, 0.3, 5000)
        else:
            self._haar = cv2.CascadeClassifier(str(Path(cv2.data.haarcascades) / "haarcascade_frontalface_default.xml"))

    def count(self, frame) -> tuple[int, float]:
        """(number of faces, mean detector confidence or a fixed 0.6 for Haar)."""
        count, score, _rows = self.detect(frame)
        return count, score

    def detect(self, frame) -> tuple[int, float, list | None]:
        """count() plus YuNet's rows (box, five landmarks, score) in source-frame pixels, for head
        pose and the face mesh (headpose.py, facemesh.py); None from the Haar fallback."""
        cv2 = self._cv2
        height, width = frame.shape[:2]
        scale = 320 / max(width, 1) if width > 320 else 1.0
        if scale != 1.0:
            frame = cv2.resize(frame, (int(width * scale), int(height * scale)), interpolation=cv2.INTER_AREA)
        h, w = frame.shape[:2]
        if self.backend == "yunet":
            if self._size != (w, h):
                self._yunet.setInputSize((w, h))
                self._size = (w, h)
            _, faces = self._yunet.detect(frame)
            if faces is None or len(faces) == 0:
                return 0, 1.0, []
            scores = [float(f[-1]) for f in faces]
            rows = []
            for face in faces:
                row = face.astype(np.float64).copy()
                if scale != 1.0:
                    row[:14] /= scale  # box and landmarks back to source pixels
                rows.append(row)
            return len(scores), sum(scores) / len(scores), rows
        gray = cv2.cvtColor(frame, cv2.COLOR_BGR2GRAY)
        faces = self._haar.detectMultiScale(gray, scaleFactor=1.1, minNeighbors=5, minSize=(24, 24))
        return len(faces), 0.6, None


class Sample(NamedTuple):
    at: int
    faces: int
    score: float


class FacePresenceMonitor:
    """Hysteresis over face counts for one session's laptop camera."""

    def __init__(self, session_id: str, track_sid: str = "", stream: str = "laptop:camera") -> None:
        self.track_sid = track_sid
        self.stream = stream
        self.samples: deque[Sample] = deque(maxlen=max(ABSENT_WINDOW, MULTI_WINDOW))
        self.absent = Episode(session_id, FACE_ABSENT, DETECTOR)
        self.multiple = Episode(session_id, MULTIPLE_FACES, DETECTOR)

    def _evidence(self, start: int, end: int) -> list[Evidence]:
        return [Evidence(self.track_sid, self.stream, start, end)] if self.track_sid else []

    def observe(self, at: int, faces: int, score: float = 1.0) -> list[Finding]:
        if self.samples and at - self.samples[-1].at > FACE_GAP_RESET_MS:
            # Nobody saw the time between (#154 item 1): an open episode stays open until faces are
            # seen again, but no new one is built from samples on both sides of the gap.
            self.samples.clear()
        self.samples.append(Sample(at, faces, score))
        out: list[Finding] = []
        recent = list(self.samples)
        # FACE_ABSENT
        window = recent[-ABSENT_WINDOW:]
        zero = [s for s in window if s.faces == 0]
        if not self.absent.open and len(zero) >= ABSENT_MIN:
            out.append(self.absent.start(zero[0].at, len(zero) / len(window), self._evidence(zero[0].at, at)))
        elif self.absent.open:
            run = self._clear_run(recent, lambda s: s.faces > 0)
            if run:
                out.append(self.absent.end(run[0].at, self._evidence(self.absent.started_at, run[0].at)))
        # MULTIPLE_FACES
        window = recent[-MULTI_WINDOW:]
        many = [s for s in window if s.faces >= 2]
        if not self.multiple.open and len(many) >= MULTI_MIN:
            mean_score = sum(s.score for s in many) / len(many)
            out.append(self.multiple.start(many[0].at, (len(many) / len(window)) * mean_score, self._evidence(many[0].at, at)))
        elif self.multiple.open:
            run = self._clear_run(recent, lambda s: s.faces <= 1)
            if run:
                out.append(self.multiple.end(run[0].at, self._evidence(self.multiple.started_at, run[0].at)))
        return out

    @staticmethod
    def _clear_run(samples: list[Sample], normal) -> list[Sample]:
        if len(samples) < CLEAR_RUN or not all(normal(s) for s in samples[-CLEAR_RUN:]):
            return []
        run = []
        for sample in reversed(samples):
            if not normal(sample):
                break
            run.append(sample)
        return list(reversed(run))

    def close(self, at: int | None = None) -> list[Finding]:
        """Track gone or worker stopping: close open episodes at the last observation."""
        last = at if at is not None else (self.samples[-1].at if self.samples else 0)
        out = []
        for episode in (self.absent, self.multiple):
            if episode.open:
                out.append(episode.end(last, self._evidence(episode.started_at, last)))
        self.samples.clear()
        return out


ROOM_DETECTOR = "room_faces"
ROOM_WINDOW, ROOM_MIN = 4, 2
#: No sample for longer than this ends a run (see ai_worker.placement.GAP_MS).
ROOM_GAP_MS = 8_000


class RoomPeopleMonitor:
    """People in the phone's room view (back camera, track `phone-room`, stream `phone:front`, Tier 0, #115).

    The phone stands beside the candidate with its screen and front camera facing them (the main
    view: candidate, desk, laptop screen), so its back camera looks away from the candidate, into
    the room: a face there is someone else. (Older apps had the cameras the other way round; the
    track's role, not its lens, decides, so the rule is the same.)
    SECOND_PERSON opens when at least 2 of the last 4 samples of one continuous run show a face,
    and closes after 3 samples without one. Most phones show this camera only in glances of 3-5 s
    every minute or two: a run ends at a mute or a gap, and an open episode then ends at the last
    observation instead of spanning time nobody saw.
    """

    def __init__(self, session_id: str, track_sid: str = "", stream: str = "phone:front") -> None:
        self.track_sid = track_sid
        self.stream = stream
        self.samples: deque[Sample] = deque(maxlen=ROOM_WINDOW)
        self.episode = Episode(session_id, SECOND_PERSON, ROOM_DETECTOR)
        self.clear = 0
        self.last_at: int | None = None

    def _evidence(self, start: int, end: int) -> list[Evidence]:
        return [Evidence(self.track_sid, self.stream, start, end)] if self.track_sid else []

    def observe(self, at: int, faces: int, score: float = 1.0) -> list[Finding]:
        out: list[Finding] = []
        if self.last_at is not None and at - self.last_at > ROOM_GAP_MS:
            out += self.pause()
        self.last_at = at
        self.samples.append(Sample(at, faces, score))
        hits = [s for s in self.samples if s.faces >= 1]
        if not self.episode.open:
            if len(hits) >= ROOM_MIN:
                confidence = (len(hits) / len(self.samples)) * (sum(s.score for s in hits) / len(hits))
                out.append(self.episode.start(hits[0].at, confidence, self._evidence(hits[0].at, at),
                                              details={"faces": max(s.faces for s in hits), "view": "room"}))
                self.clear = 0
        elif faces >= 1:
            self.clear = 0
        else:
            self.clear += 1
            if self.clear >= CLEAR_RUN:
                end = self.samples[-CLEAR_RUN].at
                out.append(self.episode.end(end, self._evidence(self.episode.started_at, end)))
                self.samples.clear()
                self.clear = 0
        return out

    def pause(self, at: int | None = None) -> list[Finding]:
        """The room view is muted or stopped: end the run (and any open episode at the last observation)."""
        out = []
        last = self.samples[-1].at if self.samples else at
        if self.episode.open and last is not None:
            out.append(self.episode.end(last, self._evidence(self.episode.started_at, last)))
        self.samples.clear()
        self.clear = 0
        self.last_at = None
        return out

    def close(self, at: int | None = None) -> list[Finding]:
        return self.pause(at)
