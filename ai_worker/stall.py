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
