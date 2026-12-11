"""Phone placement check (Tier 0).

The phone's main view (its front camera, facing the candidate) should keep the view accepted at setup. ``ViewComparator`` compares
a grayscale, downscaled frame with a reference: ORB features and a RANSAC homography when
the scene has texture (robust to lighting), structural similarity otherwise.
``PlacementMonitor`` flags PHONE_VIEW_CHANGED once the view has differed for 10 s, or for more than
30 % of the last 2 minutes over at least 2 stretches (``changed_often``, #151: turned away for 9 s and
back for 3 s, over and over, never reached 10 s), and takes a new reference after an invigilator
accepts the new placement. A changed_often episode stays open across short returns, until the view is
back and the share has fallen.

The phone's two views (#115) each have a monitor and a reference: the main view (front camera:
candidate, desk, laptop screen) and the room view (back camera). The room view is often muted
between glances of a few seconds, and the main view while a glance is shown: the 10 s count only
observed time. A mute
(``pause``) or a gap without frames stops the clock without resetting it, and the first second
after one is not judged (the camera is still adjusting its exposure), so single odd frames a
minute apart never add up to a "sustained" change.
"""

from __future__ import annotations

from ai_worker.findings import PHONE_VIEW_CHANGED, Episode, Evidence, Finding

DETECTOR = "phone_placement"
SUSTAIN_MS = 10_000
#: No frame for longer than this (the sampling interval backs off to at most 5 s) is a gap: the clock stops.
GAP_MS = 8_000
#: After a gap or a mute, frames within this time are not judged.
SETTLE_MS = 1_000
CLEAR_RUN = 3
#: Changed for more than this share of the last CHANGED_SHARE_WINDOW_MS, over at least CHANGED_SHARE_MIN_STRETCHES
#: stretches: PHONE_VIEW_CHANGED (`changed_often`, #151), however short each stretch was.
CHANGED_SHARE_WINDOW_MS = 120_000
CHANGED_SHARE = 0.3
CHANGED_SHARE_MIN_STRETCHES = 2
WIDTH = 160
MIN_FEATURES = 40
MIN_INLIER_RATIO = 0.35
MAX_CORNER_SHIFT = 0.12  # of the frame diagonal
MIN_SSIM = 0.55
MAX_PIXEL_DIFF = 35
MAX_CHANGED_AREA = 0.15


Box = tuple[int, int, int, int]  # x0, y0, x1, y1 in frame pixels


class ViewComparator:
    """Holds a reference view and says whether a new frame shows a different view.

    The screen-code badge changes by design every 12 s: callers pass its location as an
    ignored box, and that area never counts as a change.
    """

    def __init__(self) -> None:
        import cv2
        self._cv2 = cv2
        self._orb = cv2.ORB_create(nfeatures=400)
        self._matcher = cv2.BFMatcher(cv2.NORM_HAMMING)
        self.reference = None
        self._ref_features = None
        self._ref_box: Box | None = None
        self._ref_width = 0
        self._scale = 1.0

    def _prepare(self, frame):
        cv2 = self._cv2
        gray = frame if frame.ndim == 2 else cv2.cvtColor(frame, cv2.COLOR_BGR2GRAY)
        h, w = gray.shape[:2]
        self._scale = WIDTH / max(w, 1)
        small = cv2.resize(gray, (WIDTH, max(1, int(h * self._scale))), interpolation=cv2.INTER_AREA)
        return cv2.GaussianBlur(small, (3, 3), 0)

    def _small(self, box: Box | None, shape) -> tuple[slice, slice] | None:
        if box is None:
            return None
        x0, y0, x1, y1 = (int(round(v * self._scale)) for v in box)
        h, w = shape[:2]
        return slice(max(0, y0 - 2), min(h, y1 + 3)), slice(max(0, x0 - 2), min(w, x1 + 3))

    def set_reference(self, frame, ignore: Box | None = None) -> None:
        self._ref_width = int(frame.shape[1])
        self._install(self._prepare(frame), ignore)

    def export_reference(self) -> tuple | None:
        """(prepared grayscale reference, ignored box in frame pixels, source frame width), or None.
        This small image is what a restarted worker needs to keep comparing against the same view."""
        if self.reference is None:
            return None
        return self.reference.copy(), self._ref_box, self._ref_width

    def load_reference(self, image, ignore: Box | None, frame_width: int) -> None:
        """Use a reference exported earlier (possibly by another worker process)."""
        import numpy as np
        image = np.ascontiguousarray(image, dtype=np.uint8)
        if image.ndim != 2 or image.shape[1] != WIDTH or frame_width <= 0:
            raise ValueError("not a placement reference")
        self._ref_width = int(frame_width)
        self._scale = WIDTH / max(frame_width, 1)
        self._install(image, ignore)

    def _install(self, reference, ignore: Box | None) -> None:
        import numpy as np
        self.reference = reference
        self._ref_box = ignore
        mask = np.full(self.reference.shape, 255, np.uint8)
        region = self._small(ignore, mask.shape)
        if region:
            mask[region] = 0
        keypoints, descriptors = self._orb.detectAndCompute(self.reference, mask)
        self._ref_features = (keypoints, descriptors) if descriptors is not None and len(keypoints) >= MIN_FEATURES else None

    def changed(self, frame, ignore: Box | None = None) -> tuple[bool, float]:
        """(view differs from the reference, confidence)."""
        import numpy as np
        if self.reference is None:
            self.set_reference(frame, ignore)
            return False, 0.0
        current = self._prepare(frame)
        if current.shape != self.reference.shape:
            return True, 0.9
        regions = [r for r in (self._small(self._ref_box, current.shape), self._small(ignore, current.shape)) if r]
        reference = self.reference
        if regions:
            reference = reference.copy()
            for region in regions:
                current[region] = reference[region] = 128
        if self._ref_features is not None:
            verdict = self._by_features(current, regions)
            if verdict is not None:
                return verdict
        score = ssim(reference, current)
        if score < MIN_SSIM:
            return True, min(1.0, max(0.5, 1.0 - score))
        # Plain scenes keep a high SSIM even when large areas change: compare brightness-compensated pixels too.
        diff = np.abs(current.astype(np.int16) - reference.astype(np.int16) - int(current.mean() - reference.mean()))
        area = float((diff > MAX_PIXEL_DIFF).mean())
        return area > MAX_CHANGED_AREA, min(1.0, 0.5 + area)

    def _by_features(self, current, regions):
        import numpy as np
        cv2 = self._cv2
        ref_kp, ref_desc = self._ref_features
        mask = np.full(current.shape, 255, np.uint8)
        for region in regions:
            mask[region] = 0
        keep = [i for i, kp in enumerate(ref_kp) if mask[min(int(kp.pt[1]), mask.shape[0] - 1), min(int(kp.pt[0]), mask.shape[1] - 1)]]
        if len(keep) < MIN_FEATURES:
            return None
        ref_kp = [ref_kp[i] for i in keep]
        ref_desc = ref_desc[keep]
        keypoints, descriptors = self._orb.detectAndCompute(current, mask)
        if descriptors is None or len(keypoints) < MIN_FEATURES // 2:
            return None
        pairs = self._matcher.knnMatch(ref_desc, descriptors, k=2)
        good = [m for m, *rest in (p for p in pairs if p) if not rest or m.distance < 0.75 * rest[0].distance]
        if len(good) < 8:
            return True, 0.8
        src = np.float32([ref_kp[m.queryIdx].pt for m in good]).reshape(-1, 1, 2)
        dst = np.float32([keypoints[m.trainIdx].pt for m in good]).reshape(-1, 1, 2)
        homography, inlier_mask = cv2.findHomography(src, dst, cv2.RANSAC, 4.0)
        if homography is None:
            return True, 0.8
        inliers = float(inlier_mask.sum()) / max(len(ref_kp), 1)
        h, w = current.shape[:2]
        corners = np.float32([[0, 0], [w, 0], [w, h], [0, h]]).reshape(-1, 1, 2)
        moved = cv2.perspectiveTransform(corners, homography)
        shift = float(np.max(np.linalg.norm(moved - corners, axis=2))) / float(np.hypot(w, h))
        if shift > MAX_CORNER_SHIFT:
            return True, min(1.0, 0.6 + shift)
        if inliers < MIN_INLIER_RATIO:
            return True, 0.7
        return False, 0.0


def ssim(a, b) -> float:
    """Mean structural similarity of two equally sized grayscale images."""
    import cv2
    import numpy as np
    x = a.astype(np.float64)
    y = b.astype(np.float64)
    c1, c2 = (0.01 * 255) ** 2, (0.03 * 255) ** 2
    mu_x = cv2.GaussianBlur(x, (7, 7), 1.5)
    mu_y = cv2.GaussianBlur(y, (7, 7), 1.5)
    sxx = cv2.GaussianBlur(x * x, (7, 7), 1.5) - mu_x ** 2
    syy = cv2.GaussianBlur(y * y, (7, 7), 1.5) - mu_y ** 2
    sxy = cv2.GaussianBlur(x * y, (7, 7), 1.5) - mu_x * mu_y
    num = (2 * mu_x * mu_y + c1) * (2 * sxy + c2)
    den = (mu_x ** 2 + mu_y ** 2 + c1) * (sxx + syy + c2)
    return float((num / den).mean())


class PlacementMonitor:
    """Sustained-change state machine for one phone camera of a session."""

    def __init__(self, session_id: str, track_sid: str = "", stream: str = "phone:camera") -> None:
        self.track_sid = track_sid
        self.stream = stream
        self.episode = Episode(session_id, PHONE_VIEW_CHANGED, DETECTOR)
        self.changed_since: int | None = None
        #: Observed time (ms) the view has differed since changed_since; gaps and mutes do not count.
        self.changed_ms = 0
        self.last_changed: int | None = None
        self.last_at: int | None = None
        self.resume = False
        self.settle_until = 0
        self.peak = 0.0
        self.normal_run: list[int] = []
        self.needs_reference = True
        self.baseline_at = 0
        #: Recent stretches of observed change, [start, last changed frame], for the changed share (#151).
        self.stretches: list[list[int]] = []
        #: The last stretch is still running (no CLEAR_RUN of clear frames, gap or mute since).
        self.in_stretch = False
        #: When the last episode ended: a changed_often episode never starts before it.
        self.last_end = 0

    def _evidence(self, start: int, end: int) -> list[Evidence]:
        return [Evidence(self.track_sid, self.stream, start, end)] if self.track_sid else []

    def pause(self) -> None:
        """The camera is muted (or shows no picture): stop the clock until frames come back."""
        self.resume = True

    def settled(self, at: int) -> bool:
        """Account for a gap or mute before `at`; False while the frame at `at` should not be judged."""
        gap = self.last_at is not None and at - self.last_at > GAP_MS
        self.last_at = at
        if self.resume or gap:
            self.resume = False
            self.last_changed = None  # the time in between is not observed
            self.in_stretch = False
            self.settle_until = at + SETTLE_MS
            return False
        return at >= self.settle_until

    def changed_share(self, at: int) -> tuple[float, int, int | None]:
        """(share of the last CHANGED_SHARE_WINDOW_MS the view was seen changed, stretches in it, start of the first)."""
        floor = at - CHANGED_SHARE_WINDOW_MS
        spans = [(start, min(end, at)) for start, end in self.stretches if end > floor and end > start and start <= at]
        total = sum(max(0, end - max(start, floor)) for start, end in spans)
        return total / CHANGED_SHARE_WINDOW_MS, len(spans), (max(spans[0][0], floor) if spans else None)

    def _often(self, at: int) -> tuple[float, int | None] | None:
        share, count, first = self.changed_share(at)
        return (share, first) if count >= CHANGED_SHARE_MIN_STRETCHES and share > CHANGED_SHARE else None

    def _note_change(self, at: int) -> None:
        if self.in_stretch and self.stretches:
            self.stretches[-1][1] = at
        else:
            self.stretches.append([at, at])
            self.in_stretch = True
        floor = at - CHANGED_SHARE_WINDOW_MS
        self.stretches = [s for s in self.stretches if s[1] > floor or s is self.stretches[-1]][-200:]

    def observe(self, at: int, changed: bool, confidence: float = 0.8) -> list[Finding]:
        out: list[Finding] = []
        if not self.settled(at):
            return out
        if changed:
            self.normal_run.clear()
            self._note_change(at)
            if self.changed_since is None:
                self.changed_since = at
                self.changed_ms = 0
                self.peak = 0.0
            elif self.last_changed is not None:
                self.changed_ms += at - self.last_changed
            self.last_changed = at
            self.peak = max(self.peak, confidence)
            if not self.episode.open and self.changed_ms >= SUSTAIN_MS:
                out.append(self.episode.start(self.changed_since, self.peak, self._evidence(self.changed_since, at)))
            elif not self.episode.open and (often := self._often(at)) is not None:
                # Turned away again and again, each time back for a moment (#151): the share of the window counts.
                share, first = often
                since = max(first if first is not None else at, self.last_end)  # never before the last episode ended
                out.append(self.episode.start(since, self.peak, self._evidence(since, at),
                                              details={"reason": "changed_often", "changed_share": round(share, 2)}))
        else:
            self.normal_run.append(at)
            if len(self.normal_run) >= CLEAR_RUN:
                self.in_stretch = False
                # An open episode ends once the view is back and has not been away much of the last minutes.
                if self.episode.open and self._often(at) is None:
                    end = self.normal_run[0]
                    out.append(self.episode.end(end, self._evidence(self.episode.started_at, end)))
                    self.last_end = end
                self.changed_since = None
        return out

    def rebaseline(self, at: int) -> list[Finding]:
        """Staff accepted the current placement: close any open episode and take a new reference."""
        out = []
        if self.episode.open:
            out.append(self.episode.end(at, self._evidence(self.episode.started_at, at)))
        self.changed_since = None
        self.normal_run.clear()
        self.stretches.clear()
        self.in_stretch = False
        self.needs_reference = True
        self.baseline_at = at
        return out

    def close(self, at: int) -> list[Finding]:
        out = []
        if self.episode.open:
            out.append(self.episode.end(at, self._evidence(self.episode.started_at, at)))
        self.changed_since = None
        self.normal_run.clear()
        self.stretches.clear()
        self.in_stretch = False
        self.needs_reference = True
        return out
