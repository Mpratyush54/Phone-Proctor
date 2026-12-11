"""Dense face landmarks on the laptop camera: mouth opening and eye-region gaze.

YuNet's five landmarks are too coarse for the lips (two mouth corners) and the eyes (one point
each). ``FaceMesh`` runs MediaPipe's Face Mesh model (468 landmarks, 192x192 input, Apache-2.0,
pinned in models.py, read with ``cv2.dnn.readNetFromTFLite``) on a crop around a YuNet face: the
face box enlarged 1.5x, square, rotated so the eyes are level (as MediaPipe's own pipeline crops
it). About 6 ms per face on one core.

From the landmarks:

* ``mouth_opening``: the inner-lip gap (three vertical pairs) over the inner mouth width. About
  0-0.05 with the lips closed; speech moves it between closed and 0.2-0.5 several times a second.
* ``eye_gaze``: where the iris sits inside each eye. The 468 points outline the eyelids but have no
  iris point (the attention model that adds them uses TFLite ops OpenCV cannot load), so the iris
  is the darkest part of the eye opening: the centroid of the darkest pixels inside the eyelid
  contour, as a fraction along the corner-to-corner axis (``h``, 0 at the eye's image-left corner)
  and between the lids (``v``, 0 at the upper lid), averaged over both eyes. A closed or nearly
  closed eye (a blink, looking far down) gives no reading.
* ``gaze_angles``: head pose plus the eyes' turn in the head, in degrees (``EYE_GAIN_DEG`` per unit
  of ratio). Someone turning their head while still reading the screen counter-rotates their eyes,
  so the combined angle stays put; an eyes-only glance moves it. Only changes against the
  candidate's own calibration baseline are used (headpose.Baseline), never absolute angles.
"""

from __future__ import annotations

import logging
import math
from typing import NamedTuple, Sequence

import numpy as np

from ai_worker import DETECTOR_VERSION
from ai_worker.models import MODELS, find

log = logging.getLogger("ai_worker.facemesh")

INPUT = 192
CROP_SCALE = 1.5
#: Face-presence score (sigmoid of the model's second output) below which the landmarks are ignored.
MIN_SCORE = 0.5

# MediaPipe Face Mesh indices.
#: Inner-lip vertical pairs (upper, lower) and the inner mouth corners.
LIP_PAIRS = ((13, 14), (82, 87), (312, 317))
MOUTH_CORNERS = (78, 308)
#: Eyelid contours (16 points each) and each eye's corners and mid-lid points (upper, lower). The
#: candidate's right eye is on the image's left.
RIGHT_EYE = (33, 7, 163, 144, 145, 153, 154, 155, 133, 173, 157, 158, 159, 160, 161, 246)
LEFT_EYE = (362, 382, 381, 380, 374, 373, 390, 249, 263, 466, 388, 387, 386, 385, 384, 398)
RIGHT_EYE_CORNERS, RIGHT_EYE_LIDS = (33, 133), (159, 145)
LEFT_EYE_CORNERS, LEFT_EYE_LIDS = (362, 263), (386, 374)
#: An eye opening under this fraction of its width is closed (blink): no gaze reading.
MIN_EYE_OPEN = 0.12
#: An eye narrower than this (pixels in the source frame) is too small to read.
MIN_EYE_WIDTH_PX = 12.0
#: Share of the eye opening's pixels taken as the iris (the darkest ones).
IRIS_SHARE = 0.3
#: Degrees of gaze per unit of iris ratio (the iris travels about a third of the eye width for
#: +-30 degrees). Only scales the eyes' part against the head's; baselines absorb the rest.
EYE_GAIN_DEG = 90.0


class Mesh(NamedTuple):
    #: (468, 2) landmark positions in source-frame pixels.
    points: np.ndarray
    score: float


class EyeGaze(NamedTuple):
    #: Iris position along the eye (0 image-left corner, 1 image-right corner), both eyes averaged.
    h: float
    #: Iris position between the lids (0 upper lid, 1 lower lid).
    v: float
    #: Eye opening over eye width, both eyes averaged.
    openness: float


class GazeAngles(NamedTuple):
    yaw: float
    pitch: float


def sigmoid(value: float) -> float:
    return 1.0 / (1.0 + math.exp(-max(-60.0, min(60.0, value))))


def crop_transform(face_row: Sequence[float]) -> np.ndarray:
    """2x3 affine map from the source frame to the model's 192x192 input for one YuNet row
    (x, y, w, h, right eye, left eye, nose, mouth corners, score)."""
    x, y, w, h = (float(v) for v in face_row[:4])
    rx, ry, lx, ly = (float(v) for v in face_row[4:8])
    cx, cy = x + w / 2, y + h / 2
    size = max(w, h) * CROP_SCALE
    angle = math.degrees(math.atan2(ly - ry, lx - rx))
    # Rotate by the eye line's angle (level eyes), scale the crop to INPUT, centre it.
    matrix = np.array(cv2_rotation(cx, cy, angle, INPUT / max(size, 1.0)), dtype=np.float64)
    matrix[:, 2] += (INPUT / 2 - cx, INPUT / 2 - cy)
    return matrix


def cv2_rotation(cx: float, cy: float, angle: float, scale: float) -> np.ndarray:
    import cv2
    return cv2.getRotationMatrix2D((cx, cy), angle, scale)


class FaceMesh:
    """Face Mesh on cv2.dnn. Not thread-safe (share it through tier1.SharedModel)."""

    def __init__(self, model_dir: str | None = None) -> None:
        import cv2
        path = find("facemesh", model_dir)
        if path is None:
            raise FileNotFoundError(f"{MODELS['facemesh'].file} is missing or does not match its pinned hash")
        self.net = cv2.dnn.readNetFromTFLite(str(path))
        self.outputs = self.net.getUnconnectedOutLayersNames()
        self.version = f"{DETECTOR_VERSION}+{MODELS['facemesh'].tag}"

    def landmarks(self, frame: np.ndarray, face_row: Sequence[float]) -> Mesh | None:
        """468 landmarks of the face around a YuNet row (source-frame pixels), or None when the
        model does not see a face in the crop."""
        import cv2
        matrix = crop_transform(face_row)
        crop = cv2.warpAffine(frame, matrix, (INPUT, INPUT), flags=cv2.INTER_LINEAR, borderMode=cv2.BORDER_CONSTANT)
        self.net.setInput(cv2.dnn.blobFromImage(crop, 1.0 / 255.0, (INPUT, INPUT), swapRB=True))
        outputs = self.net.forward(self.outputs)
        coords = next((o for o in outputs if o.size == 468 * 3), None)
        flag = next((o for o in outputs if o.size == 1), None)
        if coords is None:
            return None
        score = sigmoid(float(flag.reshape(-1)[0])) if flag is not None else 1.0
        if score < MIN_SCORE:
            return None
        local = coords.reshape(468, 3)[:, :2].astype(np.float64)
        inverse = cv2.invertAffineTransform(matrix)
        points = local @ inverse[:, :2].T + inverse[:, 2]
        if not np.isfinite(points).all():
            return None
        return Mesh(points, score)


def _dist(points: np.ndarray, a: int, b: int) -> float:
    return float(np.hypot(*(points[a] - points[b])))


def mouth_opening(points: np.ndarray) -> float | None:
    """Inner-lip gap over the inner mouth width (0 closed). None for a degenerate mouth."""
    width = _dist(points, *MOUTH_CORNERS)
    if width < 4.0:
        return None
    return float(np.mean([_dist(points, a, b) for a, b in LIP_PAIRS]) / width)


def _eye(gray: np.ndarray, points: np.ndarray, contour: Sequence[int], corners: tuple[int, int],
         lids: tuple[int, int]) -> tuple[float, float, float] | None:
    import cv2
    a, b = points[corners[0]], points[corners[1]]
    if a[0] > b[0]:
        a, b = b, a  # measure from the image-left corner
    axis = b - a
    width = float(np.hypot(*axis))
    if width < MIN_EYE_WIDTH_PX:
        return None
    top, bottom = points[lids[0]], points[lids[1]]
    opening = float(np.hypot(*(bottom - top)))
    openness = opening / width
    if openness < MIN_EYE_OPEN:
        return None
    polygon = np.round(points[list(contour)]).astype(np.int32)
    x0, y0 = np.maximum(polygon.min(0) - 1, 0)
    x1, y1 = np.minimum(polygon.max(0) + 2, (gray.shape[1], gray.shape[0]))
    if x1 - x0 < 4 or y1 - y0 < 2:
        return None
    patch = gray[y0:y1, x0:x1]
    mask = np.zeros(patch.shape, np.uint8)
    cv2.fillPoly(mask, [polygon - (x0, y0)], 255)
    values = patch[mask > 0]
    if values.size < 12:
        return None
    cut = np.quantile(values, IRIS_SHARE)
    ys, xs = np.nonzero((patch <= cut) & (mask > 0))
    if xs.size < 4:
        return None
    centre = np.array([xs.mean() + x0, ys.mean() + y0])
    h = float(np.dot(centre - a, axis) / (width * width))
    normal = np.array([-axis[1], axis[0]]) / width  # points down the face for level eyes
    if np.dot(bottom - top, normal) < 0:
        normal = -normal
    v = float(np.dot(centre - top, normal) / max(opening, 1e-6))
    return h, v, openness


def eye_gaze(frame: np.ndarray, points: np.ndarray) -> EyeGaze | None:
    """Iris position in both eyes (averaged), or None when neither eye can be read."""
    import cv2
    gray = frame if frame.ndim == 2 else cv2.cvtColor(frame, cv2.COLOR_BGR2GRAY)
    eyes = [e for e in (_eye(gray, points, RIGHT_EYE, RIGHT_EYE_CORNERS, RIGHT_EYE_LIDS),
                        _eye(gray, points, LEFT_EYE, LEFT_EYE_CORNERS, LEFT_EYE_LIDS)) if e is not None]
    if not eyes:
        return None
    h, v, openness = (float(np.mean([e[i] for e in eyes])) for i in range(3))
    if not (-0.5 <= h <= 1.5 and -1.0 <= v <= 2.0):
        return None
    return EyeGaze(h, v, openness)


def gaze_angles(yaw: float, pitch: float, eyes: EyeGaze) -> GazeAngles:
    """Head pose plus the eyes' turn in the head. Yaw > 0: towards the candidate's right (the iris
    moves to the image's left, h falls); pitch > 0: down (the iris moves towards the lower lid)."""
    return GazeAngles(yaw - EYE_GAIN_DEG * (eyes.h - 0.5), pitch + EYE_GAIN_DEG * (eyes.v - 0.5))
