"""Expected desk-view track missing (#124): the phone's main view (the desk view: candidate, desk and
laptop screen, the front camera since 2026-12-11) is required but not in the room.

The frame watchdog (stall.py) only watches tracks the worker is subscribed to: a phone that stops
publishing its desk view, never publishes it, or publishes only its room view (back camera) left
nothing to watch, so nothing was reported. ``DeskViewWatch`` keeps, per session, how long the
desk view (stream ``phone:camera``) has been absent from the worker's room while the session is
in the exam and the exam requires phone evidence (worker state ``phone_camera``). Absent for
MISSING_MS raises STREAM_STALLED with ``reason: missing``; the episode ends when the track is
back (subscribed), the session leaves the exam, or the server takes over.

One source of truth: the server reports a desk view that was live and then went away
(STREAM_LOST from the media webhook, server/src/signals.ts), with or without a worker. While the
worker state says ``desk_view_lost`` for the session, this check stays quiet (and closes its own
episode), so the same loss is never reported twice. The worker covers what the server cannot see:
a desk view that never reached the room (never published, only the room view ``phone-room`` or
``phone-front``, or not
subscribable).

#128: ``TrackPresenceWatch`` does the same for the laptop camera, screen share and microphone
(detector ``laptop_stream_watch``, details ``stream``), with the same split: the server reports a
laptop stream that was live and went away whenever the candidate is meant to be in the exam
(worker state ``streams_lost``), the worker one that never reached the room.
"""

from __future__ import annotations

from ai_worker.findings import STREAM_STALLED, Episode, Finding

DETECTOR = "desk_view_watch"
STREAM = "phone:camera"
#: The desk view absent for this long while expected: missing.
MISSING_MS = 20_000

#: The same check for the laptop's required streams (#128): camera, screen share and (when the
#: policy asks for audio) microphone. Worker state `laptop_camera`, `screen`, `microphone` say which
#: are required; `streams_lost` lists those the server reports lost itself, for which it stays quiet.
LAPTOP_DETECTOR = "laptop_stream_watch"
LAPTOP_STREAMS = ("laptop:camera", "laptop:screen_share", "laptop:microphone")


class TrackPresenceWatch:
    """The missing-track episode for one session's required stream."""

    def __init__(self, session_id: str, stream: str = STREAM, detector: str = LAPTOP_DETECTOR) -> None:
        self.stream = stream
        self.episode = Episode(session_id, STREAM_STALLED, detector)
        #: Since when the stream has been expected but absent (None: present or not expected).
        self.missing_since: int | None = None

    def _details(self) -> dict:
        return {"reason": "missing", "stream": self.stream}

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
            return [self.episode.start(self.missing_since, 0.9, [], details=self._details())]
        return []

    def close(self, at: int) -> list[Finding]:
        if not self.episode.open:
            return []
        return [self.episode.end(at, [])]


class DeskViewWatch(TrackPresenceWatch):
    """The missing-desk-view episode for one session."""

    def __init__(self, session_id: str) -> None:
        super().__init__(session_id, STREAM, DETECTOR)

    def _details(self) -> dict:
        return {"reason": "missing", "view": "desk"}
