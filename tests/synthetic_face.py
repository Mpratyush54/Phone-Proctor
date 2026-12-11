"""A drawn, cartoon-like frontal face that the YuNet (and Haar) detectors count as one face.

Test data only: no real person's image is needed to exercise face-count logic.
"""
from __future__ import annotations

import numpy as np


def draw_face(image: np.ndarray, cx: int, cy: int, size: int) -> np.ndarray:
    """Draw a face of half-height `size` centred at (cx, cy) on a BGR image, in place."""
    import cv2
    s = size
    cv2.ellipse(image, (cx, cy), (int(s * 0.75), s), 0, 0, 360, (150, 180, 225), -1)
    image[:] = cv2.GaussianBlur(image, (0, 0), s * 0.05)
    for side in (-1, 1):
        ex, ey = cx + int(side * s * 0.33), cy - int(s * 0.2)
        cv2.ellipse(image, (ex, ey - int(s * 0.17)), (int(s * 0.2), int(s * 0.05)), 0, 180, 360, (40, 50, 70), -1)
        cv2.ellipse(image, (ex, ey), (int(s * 0.16), int(s * 0.08)), 0, 0, 360, (245, 245, 245), -1)
        cv2.circle(image, (ex, ey), int(s * 0.07), (60, 40, 30), -1)
        cv2.circle(image, (ex, ey), int(s * 0.03), (10, 10, 10), -1)
    nose = np.array([[cx, cy - int(s * 0.15)], [cx - int(s * 0.1), cy + int(s * 0.2)], [cx + int(s * 0.1), cy + int(s * 0.2)]])
    cv2.fillConvexPoly(image, nose, (120, 150, 200))
    cv2.ellipse(image, (cx, cy + int(s * 0.48)), (int(s * 0.28), int(s * 0.1)), 0, 0, 180, (60, 60, 150), -1)
    cv2.ellipse(image, (cx, cy - int(s * 0.95)), (int(s * 0.8), int(s * 0.4)), 0, 180, 360, (30, 30, 40), -1)
    return image


def face_frame(height: int = 480, width: int = 640, size: int = 90) -> np.ndarray:
    """A grey BGR frame with one face in the middle."""
    return draw_face(np.full((height, width, 3), 110, np.uint8), width // 2, height // 2, size)
