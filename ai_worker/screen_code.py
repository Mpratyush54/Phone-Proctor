"""Screen-code check on the phone's main view, its front camera (Tier 0).

The exam page shows a rotating code with a QR copy (``PPSC1:<code>``). The worker decodes
it from the phone's view and asks the control plane whether it is the session's current
code. SCREEN_CODE_MISSING opens when no valid code was seen for 45 s while the phone track
is live; SCREEN_CODE_MISMATCH opens when decoded codes are wrong (another screen, or a
recording of this one). Codes rotate every 6 s and are valid for their window plus 2 s, so a
cached "valid" answer is never reused past that (``cache_fresh``).

A code that was read but could not be verified (control plane unreachable) is not "no code
seen": it is a degraded observation that adds no risk and holds the missing timer.

Only time that was seen counts (#154 item 1): the 45 s are counted over sampled frames, and a gap
of more than CODE_GAP_MS between samples (no frames: a stalled stream, a media outage, a track
starting or ending) pauses the clock. Missing frames are the stream watchdog's STREAM_STALLED.
A front-camera glance (3-5 s) or a backed-off sampler (at most 5 s) is shorter and still counts.
"""

from __future__ import annotations

from typing import NamedTuple

from ai_worker.findings import SCREEN_CODE_MISMATCH, SCREEN_CODE_MISSING, Episode, Evidence, Finding

PREFIX = "PPSC1:"
DETECTOR = "screen_code"
MISSING_AFTER_MS = 45_000
#: A gap between samples longer than this pauses the missing clock (#154 item 1).
CODE_GAP_MS = 8_000
# Two wrong decodes within this time open a mismatch; a valid code or this much quiet closes it.
MISMATCH_PAIR_MS = 15_000
MISMATCH_QUIET_MS = 20_000
ALPHABET = set("ABCDEFGHJKLMNPQRSTUVWXYZ23456789")
#: The control plane rotates the code every window and accepts it only for its own window plus
#: this skew after the window ends (server media.ts, #118): a relay lagging more is rejected.
SCREEN_CODE_WINDOW_MS = 6_000
SCREEN_CODE_SKEW_MS = 2_000


def valid_cache_until(checked_at: int) -> int:
    """Latest time a code the server called valid at `checked_at` can still be valid.

    Inside the skew after a boundary the code may be last window's (valid only until the skew
    ends); otherwise it is the current window's (valid until the next boundary plus the skew)."""
    start = checked_at - checked_at % SCREEN_CODE_WINDOW_MS
    if checked_at - start < SCREEN_CODE_SKEW_MS:
        return start + SCREEN_CODE_SKEW_MS
    return start + SCREEN_CODE_WINDOW_MS + SCREEN_CODE_SKEW_MS


def cache_fresh(checked_at: int, check: "Check", at: int, ttl_ms: int) -> bool:
    """May a cached server verdict for a code be reused at `at`? A valid one never past its window."""
    if at - checked_at >= ttl_ms:
        return False
    return not check.valid or at < valid_cache_until(checked_at)


class QrReader:
    """Decodes the screen-code QR from a BGR frame. Not thread-safe: use one per track."""

    def __init__(self) -> None:
        import cv2
        self._cv2 = cv2
        self._detector = cv2.QRCodeDetector()
        # Where the badge (QR plus the text strip under it) was last seen, in frame pixels.
        self.badge: tuple[int, int, int, int] | None = None

    def read(self, frame) -> str | None:
        cv2 = self._cv2
        gray = frame if frame.ndim == 2 else cv2.cvtColor(frame, cv2.COLOR_BGR2GRAY)
        for image in (gray, cv2.equalizeHist(gray)):
            try:
                text, points, _ = self._detector.detectAndDecode(image)
            except cv2.error:
                text, points = "", None
            code = parse_payload(text)
            if code:
                if points is not None:
                    self.badge = badge_box(points.reshape(-1, 2), gray.shape)
                return code
        return None


def badge_box(points, shape) -> tuple[int, int, int, int]:
    """The QR corners grown to cover the whole badge: a margin around it and the code text below."""
    x0, y0 = points.min(axis=0)
    x1, y1 = points.max(axis=0)
    size = max(x1 - x0, y1 - y0)
    h, w = shape[:2]
    return (max(0, int(x0 - 0.2 * size)), max(0, int(y0 - 0.2 * size)), min(w, int(x1 + 0.2 * size)), min(h, int(y1 + 0.5 * size)))


def parse_payload(text: str | None) -> str | None:
    """`PPSC1:ABC234` -> `ABC234`; anything else -> None."""
    if not text or not text.startswith(PREFIX):
        return None
    code = text[len(PREFIX):].strip().upper()
    return code if len(code) == 6 and set(code) <= ALPHABET else None


class Check(NamedTuple):
    valid: bool
    stale: bool = False


class ScreenCodeMonitor:
    """State machine for one session's phone camera. Decoding and server checks are injected."""

    def __init__(self, session_id: str, track_sid: str = "", stream: str = "phone:camera") -> None:
        self.track_sid = track_sid
        self.stream = stream
        self.live_since: int | None = None
        self.last_valid: int | None = None
        self.mismatches: list[int] = []
        self.missing = Episode(session_id, SCREEN_CODE_MISSING, DETECTOR)
        self.mismatch = Episode(session_id, SCREEN_CODE_MISMATCH, DETECTOR)
        self.stale_seen = False
        # Last time a code was read but the verifier was unavailable; it holds the missing timer.
        self.unverified_at: int | None = None
        self.unverified = 0
        #: The last sampled frame (#154 item 1): a longer gap than CODE_GAP_MS pauses the missing clock.
        self.last_seen: int | None = None

    def _evidence(self, start: int, end: int) -> list[Evidence]:
        return [Evidence(self.track_sid, self.stream, start, end)] if self.track_sid else []

    def track_live(self, at: int) -> None:
        if self.live_since is None:
            self.live_since = at

    def observe(self, at: int, decoded: str | None, check: Check | None, unavailable: bool = False) -> list[Finding]:
        """One sampled frame: `decoded` is the code read (or None), `check` the server's verdict for it.

        `unavailable`: a code was read but the server could not be asked. That frame proves
        nothing either way: no risk, and the missing timer does not advance through it.
        """
        if self.last_seen is not None and at - self.last_seen > CODE_GAP_MS:
            # No frames for a while: that time was not seen without a code, so it does not count.
            shift = at - self.last_seen
            self.live_since = None if self.live_since is None else self.live_since + shift
            self.last_valid = None if self.last_valid is None else self.last_valid + shift
            self.unverified_at = None if self.unverified_at is None else self.unverified_at + shift
        self.last_seen = at
        self.track_live(at)
        out: list[Finding] = []
        if decoded and check is None and unavailable:
            self.unverified_at = at
            self.unverified += 1
        if decoded and check is not None:
            if check.valid:
                self.last_valid = at
                self.mismatches.clear()
                if self.missing.open:
                    out.append(self.missing.end(at, self._evidence(self.missing.started_at, at)))
                if self.mismatch.open:
                    out.append(self.mismatch.end(at, self._evidence(self.mismatch.started_at, at)))
            else:
                self.stale_seen = self.stale_seen or check.stale
                self.mismatches = [t for t in self.mismatches if at - t <= MISMATCH_PAIR_MS] + [at]
                if not self.mismatch.open and len(self.mismatches) >= 2:
                    # A code from minutes ago is a replayed recording: stronger evidence than a misread.
                    confidence = 0.95 if check.stale else 0.85
                    out.append(self.mismatch.start(self.mismatches[0], confidence, self._evidence(self.mismatches[0], at)))
        if self.mismatch.open and self.mismatches and at - self.mismatches[-1] >= MISMATCH_QUIET_MS:
            end = self.mismatches[-1]
            out.append(self.mismatch.end(end, self._evidence(self.mismatch.started_at, end)))
            self.mismatches.clear()
        reference = max(v for v in (self.last_valid, self.live_since, self.unverified_at) if v is not None)
        if not self.missing.open and at - reference >= MISSING_AFTER_MS:
            out.append(self.missing.start(reference, 0.9, self._evidence(reference, at)))
        return out

    def rebaseline(self, at: int) -> None:
        """Placement accepted by staff: give the reader a fresh 45 s."""
        self.live_since = at
        self.last_valid = None
        self.unverified_at = None
        self.last_seen = at

    def close(self, at: int) -> list[Finding]:
        """Phone track gone or worker stopping."""
        out = []
        for episode in (self.missing, self.mismatch):
            if episode.open:
                out.append(episode.end(at, self._evidence(episode.started_at, at)))
        self.live_since = None
        self.last_valid = None
        self.unverified_at = None
        self.last_seen = None
        self.mismatches.clear()
        return out
