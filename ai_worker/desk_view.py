"""Expected desk-view track missing (#124): the phone's back camera is required but not in the room.

The frame watchdog (stall.py) only watches tracks the worker is subscribed to: a phone that stops
publishing its desk view, never publishes it, or publishes only its front (room-view) camera left
nothing to watch, so nothing was reported. ``DeskViewWatch`` keeps, per session, how long the
desk view (stream ``phone:camera``) has been absent from the worker's room while the session is
in the exam and the exam requires phone evidence (worker state ``phone_camera``). Absent for
MISSING_MS raises STREAM_STALLED with ``reason: missing``; the episode ends when the track is
back (subscribed), the session leaves the exam, or the server takes over.

One source of truth: the server reports a desk view that was live and then went away
(STREAM_LOST from the media webhook, server/src/signals.ts), with or without a worker. While the
worker state says ``desk_view_lost`` for the session, this check stays quiet (and closes its own
episode), so the same loss is never reported twice. The worker covers what the server cannot see:
a desk view that never reached the room (never published, only ``phone-front``, or not
subscribable).
"""

from __future__ import annotations

from ai_worker.findings import STREAM_STALLED, Episode, Finding

DETECTOR = "desk_view_watch"
STREAM = "phone:camera"
#: The desk view absent for this long while expected: missing.
MISSING_MS = 20_000


class DeskViewWatch:
    """The missing-desk-view episode for one session."""

    def __init__(self, session_id: str) -> None:
        self.episode = Episode(session_id, STREAM_STALLED, DETECTOR)
        #: Since when the desk view has been expected but absent (None: present or not expected).
        self.missing_since: int | None = None

    @property
    def missing(self) -> bool:
        return self.episode.open

    def tick(self, at: int, expected: bool, present: bool, server_lost: bool) -> list[Finding]:
        """`expected`: in the exam with phone evidence required; `present`: a desk-view track is
        subscribed; `server_lost`: the server reports the loss itself (worker state desk_view_lost)."""
        if not expected or present or server_lost:
            self.missing_since = None
            return self.close(at)
        if self.missing_since is None:
            self.missing_since = at
        if not self.episode.open and at - self.missing_since >= MISSING_MS:
            return [self.episode.start(self.missing_since, 0.9, [], details={"reason": "missing", "view": "desk"})]
        return []

    def close(self, at: int) -> list[Finding]:
        if not self.episode.open:
            return []
        return [self.episode.end(at, [])]
