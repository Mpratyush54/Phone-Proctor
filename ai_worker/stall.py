"""Per-track frame watchdog (Tier 0): a watched track that is muted or stops delivering frames.

A frozen or muted track used to be invisible: the frame loop simply waited for the next frame,
so no detector saw "nothing" and no finding was raised. The worker now records the arrival of
every frame on watched tracks and ticks each ``StallMonitor`` about once a second.

STREAM_STALLED opens when, while the session is in the exam, the track has been muted in LiveKit
for MUTE_GRACE_MS (it then starts when the mute began) or no frame arrived for STALL_MS; it
closes at the first frame after that (or when the track is unmuted and frames flow). Entering the exam starts a fresh grace period: the laptop only
publishes while the exam runs, so frames from before do not count.

Watched streams (WATCHED): the phone's back camera, the laptop camera and the laptop screen
share. Other tracks (microphones; phone-front "glance" tracks, which are muted by design) are
never watched. While a track is stalled the worker also feeds the missing time to the track's
own detectors (face absence on the laptop camera, the missing screen code on the phone).
"""

from __future__ import annotations

import numpy as np

from ai_worker.findings import STREAM_STALLED, Episode, Evidence, Finding

DETECTOR = "stream_watchdog"
#: No frame for this long on a watched track: stalled.
STALL_MS = 15_000
#: Muted for this long: stalled. A phone in switching mode mutes its back camera for every
#: front-camera glance (3-5 s every 45-120 s); only a mute that lasts is a stall (#126).
MUTE_GRACE_MS = 12_000
#: Watchdog tick (seconds).
TICK_S = 1.0
WATCHED = frozenset({"laptop:camera", "phone:camera", "laptop:screen_share"})


class StallMonitor:
    """Frame-arrival bookkeeping and the STREAM_STALLED episode for one track."""

    def __init__(self, session_id: str, track_sid: str = "", stream: str = "laptop:camera") -> None:
        self.track_sid = track_sid
        self.stream = stream
        self.episode = Episode(session_id, STREAM_STALLED, DETECTOR)
        self.last_frame: int | None = None
        #: When the session (last) entered the exam, as the watchdog saw it.
        self.watch_since: int | None = None
        #: When the track was (last) seen muted, while it stays muted.
        self.muted_since: int | None = None

    @property
    def stalled(self) -> bool:
        return self.episode.open

    def frame(self, at: int) -> None:
        """A frame arrived (sampled or not)."""
        self.last_frame = at

    def _evidence(self, start: int, end: int) -> list[Evidence]:
        return [Evidence(self.track_sid, self.stream, start, end)] if self.track_sid else []

    def tick(self, at: int, authorized: bool, muted: bool) -> list[Finding]:
        if not authorized:
            self.watch_since = None
            self.muted_since = None
            return self.close(at)
        if not muted:
            self.muted_since = None
        elif self.muted_since is None:
            self.muted_since = at
        if self.watch_since is None:
            self.watch_since = at
        reference = max(self.last_frame or 0, self.watch_since)
        if self.episode.open:
            fresh = self.last_frame is not None and self.last_frame > self.episode.started_at and at - self.last_frame < STALL_MS
            if fresh and not muted:
                end = self.last_frame or at
                return [self.episode.end(end, self._evidence(self.episode.started_at, end))]
            return []
        if muted and self.muted_since is not None and at - self.muted_since >= MUTE_GRACE_MS:
            since = max(self.muted_since, self.watch_since)
            return [self.episode.start(since, 0.9, self._evidence(since, at), details={"reason": "muted"})]
        if at - reference >= STALL_MS:
            return [self.episode.start(reference, 0.9, self._evidence(reference, at), details={"reason": "no_frames"})]
        return []

    def close(self, at: int) -> list[Finding]:
        if not self.episode.open:
            return []
        return [self.episode.end(at, self._evidence(self.episode.started_at, at))]


# ---------------------------------------------------------------- content check (#121, round-2 red team)
#
# Additive to the arrival watchdog above, which it never changes: a camera track can keep
# delivering frames whose content never changes (a frozen or replayed still) or that are dark (a
# privacy shutter or a covered lens). A live camera always carries sensor noise, so a scene that
# does not change at all for FROZEN_MS is not live. The check runs on sampled frames of the laptop
# webcam and the phone's back camera only (CONTENT_WATCHED), never on the screen share, whose idle
# exam page legitimately stays the same for minutes.

CONTENT_DETECTOR = "stream_content"
#: Streams the content check runs on.
CONTENT_WATCHED = frozenset({"laptop:camera", "phone:camera"})
#: Unchanged content this long (on sampled frames in the exam): STREAM_STALLED, reason "frozen".
FROZEN_MS = 20_000
#: Dark frames this long: STREAM_STALLED, reason "dark".
DARK_MS = 10_000
#: Mean absolute grey-level change between consecutive thumbnails below which a frame is "unchanged".
FROZEN_DIFF = 0.5
#: A frame is dark when both its mean grey level and its spread are below these.
DARK_MEAN = 16.0
DARK_STD = 8.0
#: Width of the grey thumbnail compared (keeps the cost negligible at 1 fps).
THUMB_WIDTH = 160


def thumbnail(frame):
    """A small grey float32 copy of a BGR (or grey) frame, or None when it cannot be read."""
    import cv2
    import numpy as np
    if frame is None or getattr(frame, "size", 0) == 0 or frame.ndim not in (2, 3):
        return None
    grey = frame if frame.ndim == 2 else cv2.cvtColor(frame, cv2.COLOR_BGR2GRAY)
    height, width = grey.shape[:2]
    if width > THUMB_WIDTH:
        # Nearest-pixel sampling keeps the sensor noise a live camera always has (averaging would smooth it away).
        grey = cv2.resize(grey, (THUMB_WIDTH, max(1, round(height * THUMB_WIDTH / width))), interpolation=cv2.INTER_NEAREST)
    return grey.astype(np.float32)


class ContentMonitor:
    """Frozen or dark content on one camera track: its own STREAM_STALLED episode (reason "frozen" or "dark")."""

    def __init__(self, session_id: str, track_sid: str = "", stream: str = "laptop:camera") -> None:
        self.track_sid = track_sid
        self.stream = stream
        self.episode = Episode(session_id, STREAM_STALLED, CONTENT_DETECTOR)
        self.previous = None
        self.previous_at = 0
        #: Since when the content has been unchanged / dark (ms), while it lasts.
        self.unchanged_since: int | None = None
        self.dark_since: int | None = None

    @property
    def stalled(self) -> bool:
        return self.episode.open

    def _evidence(self, start: int, end: int) -> list[Evidence]:
        return [Evidence(self.track_sid, self.stream, start, end)] if self.track_sid else []

    def _reset(self) -> None:
        self.previous = None
        self.unchanged_since = self.dark_since = None

    def observe(self, at: int, frame, authorized: bool) -> list[Finding]:
        """One sampled frame. Only time in the exam counts; leaving it closes an open episode."""
        if not authorized:
            self._reset()
            return self.close(at)
        thumb = thumbnail(frame)
        if thumb is None:
            return []
        dark = float(thumb.mean()) < DARK_MEAN and float(thumb.std()) < DARK_STD
        unchanged = (self.previous is not None and self.previous.shape == thumb.shape
                     and float(np.abs(thumb - self.previous).mean()) < FROZEN_DIFF)
        if unchanged:
            # Unchanged since the earlier of the two frames compared.
            self.unchanged_since = self.unchanged_since if self.unchanged_since is not None else self.previous_at
        else:
            self.unchanged_since = None
        if dark:
            self.dark_since = self.dark_since if self.dark_since is not None else at
        else:
            self.dark_since = None
        self.previous, self.previous_at = thumb, at
        if self.episode.open:
            if not dark and not unchanged:
                return [self.episode.end(at, self._evidence(self.episode.started_at, at))]
            return []
        if self.dark_since is not None and at - self.dark_since >= DARK_MS:
            return [self.episode.start(self.dark_since, 0.8, self._evidence(self.dark_since, at), details={"reason": "dark"})]
        if self.unchanged_since is not None and at - self.unchanged_since >= FROZEN_MS:
            return [self.episode.start(self.unchanged_since, 0.8, self._evidence(self.unchanged_since, at), details={"reason": "frozen"})]
        return []

    def close(self, at: int) -> list[Finding]:
        if not self.episode.open:
            return []
        return [self.episode.end(at, self._evidence(self.episode.started_at, at))]
