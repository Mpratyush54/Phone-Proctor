"""Object and person detection (Tier 1): SECOND_PERSON, PHONE_ON_DESK, BOOK_OR_PAPER, EXTRA_SCREEN.

``ObjectDetector`` runs a COCO-trained detector from opencv_zoo with cv2.dnn: NanoDet-Plus
(416x416, int8, default, ~12 ms on a desktop CPU) or YOLOX-S (640x640, fp32, ~110 ms, more
accurate). Frames are letterboxed (aspect ratio kept, padded), raw outputs are decoded to boxes
in source-frame pixels and filtered with per-class NMS. Only the classes the monitors use are
returned: person, cell phone, book, laptop, tv (a monitor or TV).

``ObjectMonitor`` is the per-(session, camera) hysteresis state machine:

* SECOND_PERSON opens when at least 3 of the last 5 samples show two or more people.
* PHONE_ON_DESK opens when at least 3 of the last 5 samples show a cell phone at or above the
  confidence threshold. The companion phone films the scene, so it is not in its own view: on
  the phone camera any phone counts. On the laptop webcam the companion phone may stand behind
  the candidate, so a phone counts only when it is large enough to be near the candidate
  (at least 1% of the frame) and overlaps the candidate's (enlarged) person box when one is seen.
* BOOK_OR_PAPER opens when at least 3 of the last 5 samples show a book. Loose paper is not a
  COCO class: sheets of paper are not detected (a known limitation; staff review the desk sweep).
* EXTRA_SCREEN (master object_detector.py ALLOWED_ONE) opens when at least 3 of the last 5 samples
  show more screens (laptop or tv, score >= SCREEN_MIN, at least SCREEN_MIN_AREA of the frame) than
  the view should: the phone's desk view films the candidate's own laptop, so a second one counts;
  the laptop webcam sits on that laptop, so any screen in its view counts. A tablet is found only
  when the detector calls it a laptop or tv (COCO has no tablet class); a remote is not flagged
  (master did; on desks it is mostly a phone or a pen the detector misnames).

Each episode closes, with its real end time, after 3 consecutive samples without the condition.
"""

from __future__ import annotations

import logging
from collections import deque
from typing import NamedTuple, Sequence

import numpy as np

from ai_worker import DETECTOR_VERSION
from ai_worker.findings import BOOK_OR_PAPER, EXTRA_SCREEN, PHONE_ON_DESK, SECOND_PERSON, Episode, Evidence, Finding
from ai_worker.models import MODELS, find

log = logging.getLogger("ai_worker.objects")

COCO_CLASSES = (
    "person", "bicycle", "car", "motorcycle", "airplane", "bus", "train", "truck", "boat", "traffic light", "fire hydrant",
    "stop sign", "parking meter", "bench", "bird", "cat", "dog", "horse", "sheep", "cow", "elephant", "bear", "zebra", "giraffe",
    "backpack", "umbrella", "handbag", "tie", "suitcase", "frisbee", "skis", "snowboard", "sports ball", "kite", "baseball bat",
    "baseball glove", "skateboard", "surfboard", "tennis racket", "bottle", "wine glass", "cup", "fork", "knife", "spoon", "bowl",
    "banana", "apple", "sandwich", "orange", "broccoli", "carrot", "hot dog", "pizza", "donut", "cake", "chair", "couch",
    "potted plant", "bed", "dining table", "toilet", "tv", "laptop", "mouse", "remote", "keyboard", "cell phone", "microwave",
    "oven", "toaster", "sink", "refrigerator", "book", "clock", "vase", "scissors", "teddy bear", "hair drier", "toothbrush",
)
PERSON, LAPTOP, CELL_PHONE, BOOK, TV = (COCO_CLASSES.index(name) for name in ("person", "laptop", "cell phone", "book", "tv"))
WANTED = {PERSON: "person", LAPTOP: "laptop", CELL_PHONE: "cell phone", BOOK: "book", TV: "tv"}

DETECTOR = "objects"
SCORE_MIN = 0.35
NMS_IOU = 0.5
PERSON_MIN = 0.5
PHONE_MIN = 0.45
BOOK_MIN = 0.45
SCREEN_MIN = 0.5
#: A screen smaller than this fraction of the frame is far away (another room, a reflection): not counted.
SCREEN_MIN_AREA = 0.01
#: Screens a view may show: the desk view films the candidate's own laptop; the webcam sits on it.
SCREENS_ALLOWED = {"phone:camera": 1, "laptop:camera": 0}
#: Hysteresis: the condition holds in at least HIT_MIN of the last WINDOW samples; CLEAR_RUN clean samples close it.
WINDOW, HIT_MIN, CLEAR_RUN = 5, 3, 3
#: On the laptop webcam a phone must cover at least this fraction of the frame to count.
WEBCAM_PHONE_MIN_AREA = 0.01


class Detection(NamedTuple):
    cls: int
    score: float
    #: x1, y1, x2, y2 in source-frame pixels.
    box: tuple[float, float, float, float]

    @property
    def label(self) -> str:
        return COCO_CLASSES[self.cls]


class Letterbox(NamedTuple):
    scale: float
    left: int
    top: int


def letterbox(frame: np.ndarray, size: int, center: bool, pad: int) -> tuple[np.ndarray, Letterbox]:
    """Resize keeping the aspect ratio into a size x size canvas (centred or top-left), padded with `pad`."""
    import cv2
    h, w = frame.shape[:2]
    scale = min(size / h, size / w)
    nw, nh = max(1, int(round(w * scale))), max(1, int(round(h * scale)))
    resized = cv2.resize(frame, (nw, nh), interpolation=cv2.INTER_LINEAR)
    canvas = np.full((size, size, 3), pad, np.uint8)
    left, top = ((size - nw) // 2, (size - nh) // 2) if center else (0, 0)
    canvas[top:top + nh, left:left + nw] = resized
    return canvas, Letterbox(scale, left, top)


def unletterbox(boxes: np.ndarray, lb: Letterbox, shape: tuple[int, int]) -> np.ndarray:
    """Boxes (N, 4) from letterbox pixels back to source pixels, clipped to the frame."""
    h, w = shape
    out = boxes.astype(np.float32).copy()
    out[:, [0, 2]] = (out[:, [0, 2]] - lb.left) / lb.scale
    out[:, [1, 3]] = (out[:, [1, 3]] - lb.top) / lb.scale
    out[:, [0, 2]] = out[:, [0, 2]].clip(0, w)
    out[:, [1, 3]] = out[:, [1, 3]].clip(0, h)
    return out


def nms(boxes: np.ndarray, scores: np.ndarray, classes: np.ndarray, score_min: float = SCORE_MIN, iou: float = NMS_IOU) -> list[int]:
    """Indices kept by per-class non-maximum suppression (boxes are x1, y1, x2, y2)."""
    import cv2
    if len(boxes) == 0:
        return []
    xywh = boxes.astype(np.float32).copy()
    xywh[:, 2:] -= xywh[:, :2]
    keep = cv2.dnn.NMSBoxesBatched(xywh.tolist(), scores.astype(float).tolist(), classes.astype(int).tolist(), score_min, iou)
    return sorted((int(i) for i in np.array(keep).reshape(-1)), key=lambda i: -float(scores[i]))


# ---------------------------------------------------------------- decoders


def _grid(size: int, strides: Sequence[int]) -> tuple[np.ndarray, np.ndarray]:
    points, stride_of = [], []
    for stride in strides:
        n = size // stride
        ys, xs = np.meshgrid(np.arange(n), np.arange(n), indexing="ij")
        points.append(np.stack([xs.reshape(-1), ys.reshape(-1)], 1))
        stride_of.append(np.full(n * n, stride))
    return np.concatenate(points).astype(np.float32), np.concatenate(stride_of).astype(np.float32)


def decode_yolox(raw: np.ndarray, size: int = 640) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """YOLOX head output (1, N, 85): cx, cy, log w, log h (grid units), objectness, 80 class scores.
    Returns boxes (x1, y1, x2, y2 letterbox px), best class score x objectness, class ids."""
    dets = raw.reshape(-1, 85).astype(np.float32)
    grid, strides = _grid(size, (8, 16, 32))
    if len(grid) != len(dets):
        raise ValueError(f"unexpected YOLOX output size {len(dets)} for input {size}")
    centre = (dets[:, :2] + grid) * strides[:, None]
    wh = np.exp(np.clip(dets[:, 2:4], -10, 10)) * strides[:, None]
    boxes = np.concatenate([centre - wh / 2, centre + wh / 2], 1)
    scores = dets[:, 4:5] * dets[:, 5:]
    classes = scores.argmax(1)
    return boxes, scores[np.arange(len(scores)), classes], classes


def decode_nanodet(outputs: Sequence[np.ndarray], size: int = 416, reg_max: int = 7) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """NanoDet-Plus outputs: per stride a (1, n, 80) class-score map and a (1, n, 4*(reg_max+1)) distance
    distribution. Output order differs between OpenCV versions, so maps are told apart by shape."""
    cls_maps = sorted((o.reshape(-1, o.shape[-1]) for o in outputs if o.shape[-1] == 80), key=len, reverse=True)
    reg_maps = sorted((o.reshape(-1, o.shape[-1]) for o in outputs if o.shape[-1] == 4 * (reg_max + 1)), key=len, reverse=True)
    if not cls_maps or len(cls_maps) != len(reg_maps):
        raise ValueError("unexpected NanoDet outputs")
    all_boxes, all_scores = [], []
    project = np.arange(reg_max + 1, dtype=np.float32)
    for cls_map, reg_map in zip(cls_maps, reg_maps):
        n = int(round(np.sqrt(len(cls_map))))
        stride = size // n
        ys, xs = np.meshgrid(np.arange(n), np.arange(n), indexing="ij")
        cx = xs.reshape(-1) * stride + 0.5 * (stride - 1)
        cy = ys.reshape(-1) * stride + 0.5 * (stride - 1)
        logits = reg_map.reshape(-1, 4, reg_max + 1).astype(np.float32)
        logits = np.exp(logits - logits.max(-1, keepdims=True))
        dist = (logits / logits.sum(-1, keepdims=True)) @ project * stride  # (n*n, 4): left, top, right, bottom
        boxes = np.stack([cx - dist[:, 0], cy - dist[:, 1], cx + dist[:, 2], cy + dist[:, 3]], 1).clip(0, size)
        all_boxes.append(boxes)
        all_scores.append(cls_map)
    boxes = np.concatenate(all_boxes).astype(np.float32)
    scores = np.concatenate(all_scores).astype(np.float32)
    classes = scores.argmax(1)
    return boxes, scores[np.arange(len(scores)), classes], classes


def select(boxes: np.ndarray, scores: np.ndarray, classes: np.ndarray, lb: Letterbox, shape: tuple[int, int],
           wanted: dict[int, str] = WANTED, score_min: float = SCORE_MIN) -> list[Detection]:
    """Wanted classes above `score_min`, NMS, mapped back to the source frame."""
    mask = (scores >= score_min) & np.isin(classes, list(wanted))
    boxes, scores, classes = boxes[mask], scores[mask], classes[mask]
    keep = nms(boxes, scores, classes, score_min)
    if not keep:
        return []
    source = unletterbox(boxes[keep], lb, shape)
    return [Detection(int(classes[i]), float(scores[i]), tuple(float(v) for v in source[j])) for j, i in enumerate(keep)]


class ObjectDetector:
    """COCO object detector on cv2.dnn. Not thread-safe: use one per track (the net holds state)."""

    def __init__(self, kind: str = "nanodet", model_dir: str | None = None) -> None:
        import cv2
        if kind not in ("nanodet", "yolox"):
            raise ValueError(f"unknown object model {kind!r}")
        path = find(kind, model_dir)
        if path is None:
            raise FileNotFoundError(f"{MODELS[kind].file} is missing or does not match its pinned hash")
        self.kind = kind
        self.size = 416 if kind == "nanodet" else 640
        self.net = cv2.dnn.readNet(str(path))
        self.outputs = self.net.getUnconnectedOutLayersNames()
        self.version = f"{DETECTOR_VERSION}+{MODELS[kind].tag}"

    def raw(self, frame: np.ndarray) -> tuple[list[np.ndarray], Letterbox]:
        """Run the network on a BGR frame: raw outputs and the letterbox used."""
        import cv2
        if self.kind == "nanodet":
            # NanoDet-Plus: BGR, centred letterbox padded black, per-channel mean/std normalisation.
            image, lb = letterbox(frame, self.size, center=True, pad=0)
            blob = (image.astype(np.float32) - (103.53, 116.28, 123.675)) / (57.375, 57.12, 58.395)
            blob = cv2.dnn.blobFromImage(blob.astype(np.float32))
        else:
            # YOLOX (opencv_zoo export): RGB, top-left letterbox padded 114, raw 0-255 values.
            image, lb = letterbox(cv2.cvtColor(frame, cv2.COLOR_BGR2RGB), self.size, center=False, pad=114)
            blob = image.astype(np.float32).transpose(2, 0, 1)[None]
        self.net.setInput(blob)
        return list(self.net.forward(self.outputs)), lb

    def decode(self, outputs: Sequence[np.ndarray], lb: Letterbox, shape: tuple[int, int]) -> list[Detection]:
        boxes, scores, classes = decode_nanodet(outputs, self.size) if self.kind == "nanodet" else decode_yolox(outputs[0], self.size)
        return select(boxes, scores, classes, lb, shape)

    def detect(self, frame: np.ndarray) -> list[Detection]:
        outputs, lb = self.raw(frame)
        return self.decode(outputs, lb, frame.shape[:2])


# ---------------------------------------------------------------- state machine


def _area(box) -> float:
    return max(0.0, box[2] - box[0]) * max(0.0, box[3] - box[1])


def _overlaps(box, other, grow: float = 0.2) -> bool:
    w, h = other[2] - other[0], other[3] - other[1]
    x1, y1, x2, y2 = other[0] - grow * w, other[1] - grow * h, other[2] + grow * w, other[3] + grow * h
    return box[0] < x2 and box[2] > x1 and box[1] < y2 and box[3] > y1


class Counts(NamedTuple):
    at: int
    persons: int
    phone: float  # best qualifying phone score, 0 if none
    book: float
    #: Screens beyond the ones the view may show, and the best score among those extra ones (0 if none).
    extra_screens: int = 0
    screen: float = 0.0


def summarize(at: int, detections: Sequence[Detection], stream: str, shape: tuple[int, int]) -> Counts:
    """Reduce one frame's detections to what the monitors need."""
    persons = [d for d in detections if d.cls == PERSON and d.score >= PERSON_MIN]
    phones = [d for d in detections if d.cls == CELL_PHONE and d.score >= PHONE_MIN]
    if stream == "laptop:camera":
        frame_area = float(shape[0] * shape[1]) or 1.0
        phones = [p for p in phones if _area(p.box) / frame_area >= WEBCAM_PHONE_MIN_AREA
                  and (not persons or any(_overlaps(p.box, q.box) for q in persons))]
    books = [d for d in detections if d.cls == BOOK and d.score >= BOOK_MIN]
    area = float(shape[0] * shape[1]) or 1.0
    screens = sorted((d.score for d in detections if d.cls in (LAPTOP, TV) and d.score >= SCREEN_MIN
                      and _area(d.box) / area >= SCREEN_MIN_AREA), reverse=True)
    allowed = SCREENS_ALLOWED.get(stream, 1)
    extra = screens[allowed:]
    return Counts(at, len(persons), max((p.score for p in phones), default=0.0), max((b.score for b in books), default=0.0),
                  len(extra), max(extra, default=0.0))


class _Condition:
    def __init__(self, episode: Episode, hit) -> None:
        self.episode = episode
        self.hit = hit


class ObjectMonitor:
    """Hysteresis over object counts for one session's camera (phone:camera or laptop:camera)."""

    def __init__(self, session_id: str, track_sid: str = "", stream: str = "phone:camera", version: str | None = None) -> None:
        self.session_id = session_id
        self.track_sid = track_sid
        self.stream = stream
        self.samples: deque[Counts] = deque(maxlen=WINDOW)
        self.conditions = {
            SECOND_PERSON: _Condition(Episode(session_id, SECOND_PERSON, DETECTOR, version), lambda c: c.persons >= 2),
            PHONE_ON_DESK: _Condition(Episode(session_id, PHONE_ON_DESK, DETECTOR, version), lambda c: c.phone > 0),
            BOOK_OR_PAPER: _Condition(Episode(session_id, BOOK_OR_PAPER, DETECTOR, version), lambda c: c.book > 0),
            EXTRA_SCREEN: _Condition(Episode(session_id, EXTRA_SCREEN, DETECTOR, version), lambda c: c.extra_screens > 0),
        }
        self.last_at = 0

    def _evidence(self, start: int, end: int) -> list[Evidence]:
        return [Evidence(self.track_sid, self.stream, start, end)] if self.track_sid else []

    @staticmethod
    def _confidence(kind: str, hits: list[Counts], window: int) -> float:
        share = len(hits) / max(window, 1)
        if kind == SECOND_PERSON:
            return share * 0.9
        scores = [c.phone if kind == PHONE_ON_DESK else c.screen if kind == EXTRA_SCREEN else c.book for c in hits]
        return share * (sum(scores) / len(scores))

    def observe(self, counts: Counts) -> list[Finding]:
        self.samples.append(counts)
        self.last_at = counts.at
        recent = list(self.samples)
        out: list[Finding] = []
        for kind, condition in self.conditions.items():
            episode = condition.episode
            hits = [c for c in recent if condition.hit(c)]
            if not episode.open:
                if len(hits) >= HIT_MIN:
                    details = {"persons": max(c.persons for c in hits)} if kind == SECOND_PERSON else {"samples": len(hits)}
                    if kind == EXTRA_SCREEN:
                        details["screens"] = max(c.extra_screens for c in hits)
                    out.append(episode.start(hits[0].at, self._confidence(kind, hits, len(recent)),
                                             self._evidence(hits[0].at, counts.at), details=details))
            elif len(recent) >= CLEAR_RUN and not any(condition.hit(c) for c in recent[-CLEAR_RUN:]):
                end = recent[-CLEAR_RUN].at
                out.append(episode.end(end, self._evidence(episode.started_at, end)))
        return out

    @property
    def open(self) -> bool:
        return any(c.episode.open for c in self.conditions.values())

    def close(self, at: int | None = None) -> list[Finding]:
        last = at if at is not None else self.last_at
        out = []
        for condition in self.conditions.values():
            if condition.episode.open:
                out.append(condition.episode.end(last, self._evidence(condition.episode.started_at, last)))
        self.samples.clear()
        return out
