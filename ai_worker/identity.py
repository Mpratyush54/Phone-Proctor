"""Identity (Tier 1): the ID-card photo against the live selfie, then random re-checks in the exam.

``FaceAnalyzer`` finds faces with YuNet (box, five landmarks, score) and turns one into a
128-d SFace feature (cv2.FaceRecognizerSF: align, crop, embed), L2-normalised.

Pre-exam ``id_face``: the laptop app sends a still of the ID card held up to the webcam, and the
evidence window holds the live selfie. ``id_face_verdict`` compares the face printed on the card
(the smaller face in the still, captured at the photo moment; a single small face also counts) with
the candidate's face in the window frames (cosine similarity, median over frames). ``pass`` needs SFace's recommended cosine
threshold (0.363) plus a margin; anything else is ``review``. It never answers ``fail``: a person
decides. Reasons carry only the similarity and a short hash of the ID embedding.

During the exam: the mean selfie embedding is the session's enrolled template. It lives only in
this worker's memory, keyed by session, is never logged or sent to the control plane, and is
dropped when the session's exam ends (DPDP: biometric templates are deleted at exam close). The
``IdentityMonitor`` re-checks the live webcam face: first soon after the exam starts (30-90 s),
then at random 10-20 minute intervals, 30-60 s after a miss, and at once when triggered: a face
reappearing (0 -> some faces) or a change in the number of faces (tier1.TrackTier1.note_faces;
#118, #119) brings the next check forward to now (at most once per TRIGGER_GAP_MS, and never
closer than TRIGGER_MIN_GAP_MS to the previous check). A trigger inside TRIGGER_GAP_MS of the
previous one is deferred to the end of that gap, never dropped, and never later than now plus the
gap: triggers while a deferred check is pending do not push it later (#130). In an overlapping seat swap the
impostor leans in (a trigger, checked while the candidate is still the largest face) and the
candidate leaves seconds later (#126). A check on several faces embeds each of them (up to
MAX_CHECK_FACES): the best match decides, and a face that matches nobody brings the next check
forward to 30-60 s. The first re-check below the threshold
opens IDENTITY_MISMATCH at moderate confidence (``confirmed: 0``: the server queues it for review
at once), a repeat miss re-reports the same episode with higher confidence (``confirmed: 1``), and
a match ends it.

The best match alone would let an impostor at the keyboard pass while the candidate stands behind
them (#130). So the main face (the largest, at the keyboard) is also judged: when it fails on
MAIN_FACE_RUN checks in a row, IDENTITY_MISMATCH opens at review confidence (``main_face: 1``,
``confirmed: 0``) even though another face in view matches; the main face matching ends it. The
rule is not applied while an id_face step is open (tier1): the ID card held up to the camera may
be the largest face there.

During the id_face window's live frames, a smaller face counts as the card's printed photo only
if it lies inside or next to a card-shaped region of the frame (``card_regions``); otherwise it is
another person (a background face must not be excused as "the ID card").
"""

from __future__ import annotations

import hashlib
import random
from typing import NamedTuple, Sequence

import numpy as np

from ai_worker import DETECTOR_VERSION
from ai_worker.findings import IDENTITY_MISMATCH, Episode, Evidence, Finding
from ai_worker.models import MODELS, find

DETECTOR = "identity"
#: SFace's recommended cosine-similarity threshold (opencv_zoo, LFW).
COSINE_THRESHOLD = 0.363
#: A pass needs this much above the threshold.
PASS_MARGIN = 0.05
MIN_LIVE_FRAMES = 2
#: In the ID still, a face this much smaller (area) than the largest one is the card's photo.
ID_FACE_AREA_RATIO = 0.5
#: A single face in the still counts as the card's photo only if it is this small (height / frame height).
ID_FACE_MAX_HEIGHT = 0.3
RECHECK_MIN_S, RECHECK_MAX_S = 600.0, 1200.0
#: The first re-check, soon after the exam starts.
FIRST_CHECK_S = (30.0, 90.0)
#: After a miss, the next re-check.
MISS_RECHECK_S = (30.0, 60.0)
#: Misses in a row that confirm an open mismatch.
CONFIRM_RUN = 2
#: Checks in a row on which the main (largest) face fails, while another face matches, that open a
#: review-level mismatch (#130); its confidence is at most MAIN_FACE_CONFIDENCE.
MAIN_FACE_RUN = 2
MAIN_FACE_CONFIDENCE = 0.6
#: Face-count triggers (a face back, a new face count) count at most this often ...
TRIGGER_GAP_MS = 15_000
#: ... and never run a re-check closer than this to the previous one.
TRIGGER_MIN_GAP_MS = 5_000
#: A card region: its area relative to the face it carries, and its aspect ratio (ID-1 is 1.586).
CARD_AREA_RATIO = (2.0, 30.0)
CARD_ASPECT = (1.2, 2.0)
TEMPLATE_FRAMES = 10
#: A re-check embeds at most this many faces (largest first).
MAX_CHECK_FACES = 3


def cosine(a: np.ndarray, b: np.ndarray) -> float:
    a = np.asarray(a, dtype=np.float32).reshape(-1)
    b = np.asarray(b, dtype=np.float32).reshape(-1)
    denom = float(np.linalg.norm(a) * np.linalg.norm(b)) or 1.0
    return float(a @ b) / denom


def embedding_hash(embedding: np.ndarray) -> str:
    """A short, one-way tag of an embedding so reviewers can tell two runs apart. Not the embedding."""
    return hashlib.sha256(np.asarray(embedding, dtype=np.float32).round(4).tobytes()).hexdigest()[:12]


def normalise(vector: np.ndarray) -> np.ndarray:
    v = np.asarray(vector, dtype=np.float32).reshape(-1)
    return v / (float(np.linalg.norm(v)) or 1.0)


def face_area(row: Sequence[float]) -> float:
    return float(row[2]) * float(row[3])


def card_regions(frame: np.ndarray) -> list[tuple[int, int, int, int]]:
    """Card-shaped regions (x0, y0, x1, y1): convex quadrilaterals that fill their bounding box,
    with a card-like aspect ratio. Cheap (edges and contours); used only in id_face windows."""
    import cv2
    gray = frame if frame.ndim == 2 else cv2.cvtColor(frame, cv2.COLOR_BGR2GRAY)
    height, width = gray.shape[:2]
    edges = cv2.dilate(cv2.Canny(cv2.GaussianBlur(gray, (5, 5), 0), 50, 150), np.ones((3, 3), np.uint8))
    contours, _ = cv2.findContours(edges, cv2.RETR_LIST, cv2.CHAIN_APPROX_SIMPLE)
    boxes = []
    for contour in contours:
        area = cv2.contourArea(contour)
        if not 0.003 * width * height <= area <= 0.4 * width * height:
            continue
        approx = cv2.approxPolyDP(contour, 0.04 * cv2.arcLength(contour, True), True)
        if len(approx) != 4 or not cv2.isContourConvex(approx):
            continue
        x, y, w, h = cv2.boundingRect(approx)
        if not CARD_ASPECT[0] <= max(w, h) / max(1, min(w, h)) <= CARD_ASPECT[1] or area < 0.8 * w * h:
            continue
        boxes.append((int(x), int(y), int(x + w), int(y + h)))
    return boxes


def _on_card(face: Sequence[float], boxes: Sequence[tuple[int, int, int, int]]) -> bool:
    """The face lies inside or next to (within one face width of) a card region that could carry it."""
    x, y, w, h = (float(v) for v in face[:4])
    cx, cy = x + w / 2, y + h / 2
    for x0, y0, x1, y1 in boxes:
        ratio = (x1 - x0) * (y1 - y0) / max(w * h, 1.0)
        if not CARD_AREA_RATIO[0] <= ratio <= CARD_AREA_RATIO[1]:
            continue
        if x0 - w <= cx <= x1 + w and y0 - h <= cy <= y1 + h:
            return True
    return False


def split_id_faces(faces: Sequence[Sequence[float]], frame_height: int,
                   card_boxes: Sequence[tuple[int, int, int, int]] | None = None) -> tuple[list, list]:
    """(card-photo faces, live faces) among a frame's YuNet rows: faces much smaller than the
    largest one are printed photos; a lone face is a photo only when it is small.

    `card_boxes` (live frames): a smaller face is a photo only if it is also inside or next to one
    of these card regions. None: the still captured at the photo moment, where size alone decides."""
    if not faces:
        return [], []
    rows = sorted(faces, key=face_area, reverse=True)
    if len(rows) == 1:
        small = float(rows[0][3]) <= ID_FACE_MAX_HEIGHT * frame_height
        photo = small and (card_boxes is None or _on_card(rows[0], card_boxes))
        return (list(rows), []) if photo else ([], list(rows))
    largest = face_area(rows[0])
    photos = [r for r in rows[1:] if face_area(r) <= ID_FACE_AREA_RATIO * largest
              and (card_boxes is None or _on_card(r, card_boxes))]
    live = [r for r in rows if not any(r is p for p in photos)]
    return photos, live


class IdVerdict(NamedTuple):
    verdict: str  # "pass" | "review"
    reasons: list[str]
    similarity: float | None


def id_face_verdict(id_embedding: np.ndarray | None, live: Sequence[np.ndarray], threshold: float = COSINE_THRESHOLD,
                    margin: float = PASS_MARGIN) -> IdVerdict:
    """Compare the ID photo with the selfie frames. Never 'fail'."""
    if id_embedding is None:
        return IdVerdict("review", ["id_photo_not_found"], None)
    if len(live) < MIN_LIVE_FRAMES:
        return IdVerdict("review", ["selfie_frames_low", f"id_emb:{embedding_hash(id_embedding)}"], None)
    similarity = float(np.median([cosine(id_embedding, e) for e in live]))
    reasons = [f"id_match:{similarity:.3f}", f"id_emb:{embedding_hash(id_embedding)}", f"selfie_frames:{len(live)}"]
    if similarity >= threshold + margin:
        return IdVerdict("pass", ["id_match_ok"] + reasons, similarity)
    return IdVerdict("review", ["id_match_low" if similarity < threshold else "id_match_marginal"] + reasons, similarity)


def template(embeddings: Sequence[np.ndarray]) -> np.ndarray | None:
    """Enrolled template: the normalised mean of the selfie embeddings."""
    if not embeddings:
        return None
    return normalise(np.mean([normalise(e) for e in embeddings[-TEMPLATE_FRAMES:]], axis=0))


class FaceAnalyzer:
    """YuNet detection with landmarks plus SFace features. Not thread-safe: one per track."""

    def __init__(self, model_dir: str | None = None, score_threshold: float = 0.7, need_sface: bool = True) -> None:
        import cv2
        self._cv2 = cv2
        yunet = find("yunet", model_dir)
        if yunet is None:
            raise FileNotFoundError(f"{MODELS['yunet'].file} is missing or does not match its pinned hash")
        self._yunet = cv2.FaceDetectorYN.create(str(yunet), "", (320, 240), score_threshold, 0.3, 5000)
        self._size: tuple[int, int] | None = None
        self._sface = None
        if need_sface:
            sface = find("sface", model_dir)
            if sface is None:
                raise FileNotFoundError(f"{MODELS['sface'].file} is missing or does not match its pinned hash")
            self._sface = cv2.FaceRecognizerSF.create(str(sface), "")
        self.version = f"{DETECTOR_VERSION}+{MODELS['sface'].tag}"
        #: Head pose uses only YuNet's landmarks (solvePnP).
        self.pose_version = f"{DETECTOR_VERSION}+{MODELS['yunet'].tag}-pnp"

    @property
    def can_embed(self) -> bool:
        return self._sface is not None

    def faces(self, frame: np.ndarray) -> list[np.ndarray]:
        """YuNet rows (x, y, w, h, 10 landmark coordinates, score) in source-frame pixels."""
        h, w = frame.shape[:2]
        if self._size != (w, h):
            self._yunet.setInputSize((w, h))
            self._size = (w, h)
        _, found = self._yunet.detect(frame)
        return [] if found is None else [row for row in found]

    def embed(self, frame: np.ndarray, face_row: np.ndarray) -> np.ndarray:
        if self._sface is None:
            raise RuntimeError("SFace model not loaded")
        aligned = self._sface.alignCrop(frame, np.asarray(face_row, dtype=np.float32).reshape(1, -1))
        return normalise(self._sface.feature(aligned))


class Recheck(NamedTuple):
    at: int
    similarity: float | None  # None: no face, the re-check is postponed


class IdentityMonitor:
    """Random identity re-checks for one session against its enrolled template (memory only)."""

    def __init__(self, session_id: str, track_sid: str = "", stream: str = "laptop:camera", version: str | None = None,
                 rng: random.Random | None = None, threshold: float = COSINE_THRESHOLD) -> None:
        self.session_id = session_id
        self.track_sid = track_sid
        self.stream = stream
        self.threshold = threshold
        self.rng = rng or random.Random()
        self.episode = Episode(session_id, IDENTITY_MISMATCH, DETECTOR, version)
        self.next_at: int | None = None
        self.misses: list[Recheck] = []
        #: Checks in a row on which the main face failed (#130).
        self.main_misses: list[Recheck] = []
        self.checks = 0
        self.confirmed = False
        self.last_check: int | None = None
        self.last_faces: int | None = None
        self.last_trigger: int | None = None

    def schedule(self, now: int, span: tuple[float, float] = (RECHECK_MIN_S, RECHECK_MAX_S)) -> None:
        self.next_at = now + int(self.rng.uniform(*span) * 1000)

    def trigger(self, at: int) -> None:
        """Something changed in front of the webcam: re-check now (rate limited, see TRIGGER_GAP_MS)."""
        if self.last_trigger is not None and at - self.last_trigger < TRIGGER_GAP_MS:
            # Rate limited: deferred to the end of the gap (that check sees the change), not dropped.
            # A deferred check still pending (last_trigger ahead of now) sees this change too, so it
            # is never pushed later: each trigger used to add a whole gap, and after minutes of face
            # flicker a real swap waited many minutes (#130). Never later than now + the gap.
            deferred = self.last_trigger if self.last_trigger > at else self.last_trigger + TRIGGER_GAP_MS
            at = min(deferred, at + TRIGGER_GAP_MS)
        self.last_trigger = at
        soonest = at if self.last_check is None else max(at, self.last_check + TRIGGER_MIN_GAP_MS)
        if self.next_at is None or soonest < self.next_at:
            self.next_at = soonest

    def due(self, now: int) -> bool:
        if self.next_at is None:
            self.schedule(now, FIRST_CHECK_S)
        return now >= (self.next_at or 0)

    def faces_seen(self, at: int, count: int) -> None:
        """Tier 0 face count on the webcam. A face reappearing or a different number of faces
        triggers a re-check (nobody in view: nothing to check)."""
        previous, self.last_faces = self.last_faces, count
        if previous is None or count == previous or count <= 0:
            return
        self.trigger(at)

    def observe(self, at: int, similarity: float | None, unknown_face: bool = False,
                main_similarity: float | None = None) -> list[Finding]:
        """Result of one re-check. No face: try again soon (one minute), nothing counted.
        `unknown_face`: the best face matched but another face in view did not: check again soon.
        `main_similarity`: the main (largest) face's score; None when the main-face rule does not apply."""
        if similarity is None:
            self.next_at = at + 60_000
            return []
        self.checks += 1
        self.last_check = at
        out: list[Finding] = []
        main = similarity if main_similarity is None else main_similarity
        if main < self.threshold and main_similarity is not None:
            self.main_misses.append(Recheck(at, main))
        else:
            self.main_misses.clear()
        if similarity >= self.threshold and self.main_misses:
            # Someone in view matches, but not the face at the keyboard (#130).
            self.schedule(at, MISS_RECHECK_S)
            if not self.episode.open and len(self.main_misses) >= MAIN_FACE_RUN:
                first = self.main_misses[0].at
                worst = min(r.similarity or 0.0 for r in self.main_misses)
                self.confirmed = False
                confidence = min(MAIN_FACE_CONFIDENCE, 0.5 + (self.threshold - worst))
                out.append(self.episode.start(first, confidence, self._evidence(first, at),
                                              details={"rechecks": len(self.main_misses), "confirmed": 0,
                                                       "main_face": 1, "similarity": round(worst, 3)}))
            return out
        if similarity < self.threshold:
            self.schedule(at, MISS_RECHECK_S)
            self.misses.append(Recheck(at, similarity))
            first = self.misses[0].at
            worst = min(r.similarity or 0.0 for r in self.misses)
            if not self.episode.open:
                # One miss is a review item, not a verdict: moderate confidence until repeated.
                self.confirmed = False
                confidence = min(0.75, 0.5 + (self.threshold - worst))
                out.append(self.episode.start(first, confidence, self._evidence(first, at),
                                              details={"rechecks": len(self.misses), "confirmed": 0, "similarity": round(worst, 3)}))
            elif not self.confirmed and len(self.misses) >= CONFIRM_RUN:
                self.confirmed = True
                confidence = min(0.95, max(self.episode.confidence + 0.1, 0.7 + (self.threshold - worst)))
                out.append(self.episode.update(confidence, self._evidence(first, at),
                                               details={"rechecks": len(self.misses), "confirmed": 1, "similarity": round(worst, 3)}))
        else:
            self.schedule(at, MISS_RECHECK_S if unknown_face else (RECHECK_MIN_S, RECHECK_MAX_S))
            if self.episode.open:
                out.append(self.episode.end(at, self._evidence(self.episode.started_at, at),
                                            details={"similarity": round(similarity, 3)}))
            self.misses.clear()
            self.confirmed = False
        return out

    def _evidence(self, start: int, end: int) -> list[Evidence]:
        return [Evidence(self.track_sid, self.stream, start, end)] if self.track_sid else []

    def close(self, at: int) -> list[Finding]:
        out = []
        if self.episode.open:
            out.append(self.episode.end(at, self._evidence(self.episode.started_at, at)))
        self.misses.clear()
        self.main_misses.clear()
        self.confirmed = False
        return out


class TemplateStore:
    """Enrolled templates, worker memory only, keyed by session. Never logged, never sent."""

    def __init__(self) -> None:
        self._templates: dict[str, np.ndarray] = {}

    def enroll(self, session_id: str, embedding: np.ndarray | None) -> None:
        if embedding is not None:
            self._templates[session_id] = normalise(embedding)

    def get(self, session_id: str) -> np.ndarray | None:
        return self._templates.get(session_id)

    def drop(self, session_id: str) -> None:
        self._templates.pop(session_id, None)

    def keep_only(self, sessions: set[str]) -> None:
        for session_id in [s for s in self._templates if s not in sessions]:
            del self._templates[session_id]

    def __len__(self) -> int:
        return len(self._templates)

    def __contains__(self, session_id: object) -> bool:
        return session_id in self._templates
