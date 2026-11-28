"""Per-track watchdogs (Tier 0): a watched track that is muted, stops delivering frames, sends only
silence, or keeps delivering a frozen, looped or dark picture.

A frozen or muted track used to be invisible: the frame loop simply waited for the next frame,
so no detector saw "nothing" and no finding was raised. The worker now records the arrival of
every frame on watched tracks and ticks each ``StallMonitor`` about once a second.

STREAM_STALLED opens when, while the session is in the exam:

- the track has been muted in LiveKit for its mute grace period (it then starts when the mute
  began): MUTE_GRACE_MS (12 s) on the phone's desk camera only, where a phone in switching mode
  mutes it for every front-camera glance (#126); LAPTOP_MUTE_GRACE_MS (2 s) on the laptop camera,
  screen share and microphone, which have no innocent reason to mute (#128);
- the track was muted for more than MUTE_SHARE of the last MUTE_SHARE_WINDOW_MS over at least two
  mutes (`reason: muted_often`, #128): repeated mutes each under the grace period. A phone's glances
  (3-5 s every 45-120 s) stay far below it;
- or no frame arrived for STALL_MS.

It closes at the first frame after that (or when the track is unmuted and frames flow), but not
while the muted share stays high. Entering the exam starts a fresh grace period: the laptop only
publishes while the exam runs, so frames from before do not count.

The monitor belongs to the session and stream, not to one LiveKit track (#128): the worker keeps it
across a republish (a new track SID), so unpublishing and publishing again does not reset the mute
history or end the episode (service.py, REPUBLISH_KEEP_MS).

Watched streams (WATCHED): the phone's back camera, the laptop camera, screen share and
microphone. The phone-front "glance" track (muted by design) is never watched. While a track is
stalled the worker also feeds the missing time to the track's own detectors (face absence on the
laptop camera, also while it is muted at all; the missing screen code on the phone).
"""

from __future__ import annotations

import numpy as np

from ai_worker.findings import STREAM_STALLED, Episode, Evidence, Finding

DETECTOR = "stream_watchdog"
#: No frame for this long on a watched track: stalled.
STALL_MS = 15_000
#: Muted for this long: stalled, on the phone's desk camera. A phone in switching mode mutes its back
#: camera for every front-camera glance (3-5 s every 45-120 s); only a mute that lasts is a stall (#126).
MUTE_GRACE_MS = 12_000
#: Muted for this long: stalled, on every other watched stream (laptop camera, screen share,
#: microphone): nothing mutes them on its own, so only a brief toggle of the publication is spared (#128).
LAPTOP_MUTE_GRACE_MS = 2_000
#: Muted for more than this share of the last MUTE_SHARE_WINDOW_MS, over at least MUTE_SHARE_MIN_MUTES
#: mutes: stalled (`muted_often`, #128), however short each mute was.
MUTE_SHARE_WINDOW_MS = 120_000
MUTE_SHARE = 0.3
MUTE_SHARE_MIN_MUTES = 2
#: A monitor whose track went away keeps its open episode this long for a republish of the same
#: session and stream (#128); after that the episode ends when the track went away.
REPUBLISH_KEEP_MS = 30_000
#: Watchdog tick (seconds).
TICK_S = 1.0
WATCHED = frozenset({"laptop:camera", "phone:camera", "laptop:screen_share", "laptop:microphone"})


def mute_grace(stream: str) -> int:
    """The mute grace period of a stream: long only where glances happen (the phone's desk camera)."""
    return MUTE_GRACE_MS if stream == "phone:camera" else LAPTOP_MUTE_GRACE_MS


class StallMonitor:
    """Frame-arrival and mute bookkeeping and the STREAM_STALLED episode for one session's stream."""

    def __init__(self, session_id: str, track_sid: str = "", stream: str = "laptop:camera") -> None:
        self.track_sid = track_sid
        self.stream = stream
        self.episode = Episode(session_id, STREAM_STALLED, DETECTOR)
        self.last_frame: int | None = None
        #: When the session (last) entered the exam, as the watchdog saw it.
        self.watch_since: int | None = None
        #: When the track was (last) seen muted, while it stays muted.
        self.muted_since: int | None = None
        #: Recent mutes, [start, end or None while muted], for the muted share.
        self.mutes: list[list[int | None]] = []
        #: When the track this monitor watched went away (None: attached to a live track).
        self.detached_at: int | None = None

    @property
    def stalled(self) -> bool:
        return self.episode.open

    def attach(self, track_sid: str) -> None:
        """A (new) track of this session and stream: keep the history, watch the new track."""
        self.track_sid = track_sid
        self.detached_at = None

    def detach(self, at: int) -> None:
        """The track went away (unpublished or unsubscribed). The episode stays open for a republish."""
        if self.detached_at is None:
            self.detached_at = at
        self._mute(at, False)

    def frame(self, at: int) -> None:
        """A frame arrived (sampled or not)."""
        self.last_frame = at

    def _evidence(self, start: int, end: int) -> list[Evidence]:
        return [Evidence(self.track_sid, self.stream, start, end)] if self.track_sid else []

    def _mute(self, at: int, muted: bool) -> None:
        if muted:
            if self.muted_since is None:
                self.muted_since = at
                self.mutes.append([at, None])
        else:
            self.muted_since = None
            if self.mutes and self.mutes[-1][1] is None:
                self.mutes[-1][1] = max(at, self.mutes[-1][0] or at)
        floor = at - MUTE_SHARE_WINDOW_MS
        self.mutes = [m for m in self.mutes if m[1] is None or m[1] > floor][-200:]

    def muted_share(self, at: int) -> tuple[float, int, int | None]:
        """(share of the last MUTE_SHARE_WINDOW_MS muted, number of mutes in it, start of the first)."""
        floor = at - MUTE_SHARE_WINDOW_MS
        spans = [(start, end if end is not None else at) for start, end in self.mutes if (end is None or end > floor) and start <= at]
        total = sum(max(0, min(end, at) - max(start, floor)) for start, end in spans)
        return total / MUTE_SHARE_WINDOW_MS, len(spans), (spans[0][0] if spans else None)

    def tick(self, at: int, authorized: bool, muted: bool) -> list[Finding]:
        if not authorized:
            self.watch_since = None
            self.muted_since = None
            self.mutes.clear()
            return self.close(at)
        self._mute(at, muted)
        if self.watch_since is None:
            self.watch_since = at
        reference = max(self.last_frame or 0, self.watch_since)
        share, count, first = self.muted_share(at)
        often = count >= MUTE_SHARE_MIN_MUTES and share > MUTE_SHARE
        if self.episode.open:
            fresh = self.last_frame is not None and self.last_frame > self.episode.started_at and at - self.last_frame < STALL_MS
            if fresh and not muted and not often:
                end = self.last_frame or at
                return [self.episode.end(end, self._evidence(self.episode.started_at, end))]
            return []
        if muted and self.muted_since is not None and at - self.muted_since >= mute_grace(self.stream):
            since = max(self.muted_since, self.watch_since)
            return [self.episode.start(since, 0.9, self._evidence(since, at), details={"reason": "muted"})]
        if often and first is not None:
            since = max(first, self.watch_since)
            return [self.episode.start(since, 0.9, self._evidence(since, at), details={"reason": "muted_often", "muted_share": round(share, 2)})]
        if at - reference >= STALL_MS:
            return [self.episode.start(reference, 0.9, self._evidence(reference, at), details={"reason": "no_frames"})]
        return []

    def close(self, at: int) -> list[Finding]:
        if not self.episode.open:
            return []
        return [self.episode.end(at, self._evidence(self.episode.started_at, at))]


# ---------------------------------------------------------------- microphone silence (#128)
#
# A muted operating-system input or a hardware mute switch leaves the LiveKit track published and
# unmuted, but every sample is digital zero (or within a count or two of it). A real microphone
# always has a noise floor: in a quiet room its samples still swing by several counts, so a long run
# of frames whose peak never exceeds SILENT_PEAK is a muted input, not a quiet room.

SILENCE_DETECTOR = "mic_silence"
#: Peak absolute int16 sample at or below which a frame is digital silence.
SILENT_PEAK = 2
#: Digital silence this long (in the exam): STREAM_STALLED, reason "silent".
SILENT_MS = 60_000


class SilenceMonitor:
    """Digital silence on one session's laptop microphone: its own STREAM_STALLED episode (reason "silent")."""

    def __init__(self, session_id: str, track_sid: str = "", stream: str = "laptop:microphone") -> None:
        self.track_sid = track_sid
        self.stream = stream
        self.episode = Episode(session_id, STREAM_STALLED, SILENCE_DETECTOR)
        self.silent_since: int | None = None
        self.last_at: int | None = None

    def _evidence(self, start: int, end: int) -> list[Evidence]:
        return [Evidence(self.track_sid, self.stream, start, end)] if self.track_sid else []

    def feed(self, at: int, samples: np.ndarray, authorized: bool) -> list[Finding]:
        """One audio frame (int16 samples)."""
        if not authorized:
            self.silent_since = self.last_at = None
            return self.close(at)
        if self.last_at is not None and at - self.last_at > 5_000:
            self.silent_since = None  # a gap in the audio: start over
        self.last_at = at
        peak = int(np.abs(samples.astype(np.int32)).max()) if samples.size else 0
        if peak > SILENT_PEAK:
            self.silent_since = None
            if self.episode.open:
                return [self.episode.end(at, self._evidence(self.episode.started_at, at))]
            return []
        if self.silent_since is None:
            self.silent_since = at
        if not self.episode.open and at - self.silent_since >= SILENT_MS:
            return [self.episode.start(self.silent_since, 0.8, self._evidence(self.silent_since, at), details={"reason": "silent"})]
        return []

    def close(self, at: int) -> list[Finding]:
        self.silent_since = self.last_at = None
        if not self.episode.open:
            return []
        return [self.episode.end(at, self._evidence(self.episode.started_at, at))]


# ---------------------------------------------------------------- content check (#121, #128)
#
# Additive to the arrival watchdog above, which it never changes: a camera track can keep
# delivering frames whose content never changes (a frozen or replayed still, also with synthetic
# noise or a periodic brightness blip on top), repeats in a loop, or is dark (a privacy shutter or a
# covered lens).
#
# Frozen (#128): each sampled frame is reduced to a small grey thumbnail, blurred, and compared with
# the previous sample and with a reference from 5-10 s earlier. A comparison is "static" when, after
# removing any global brightness change (the median difference), almost no pixel (below
# STATIC_FRACTION) differs by more than max(CHANGE_LEVEL_MIN, CHANGE_LEVEL_K x the noise level),
# where the noise level is estimated from the median absolute difference itself. Sensor or synthetic
# noise of any strength is therefore static; a person, even one sitting still, is not: breathing,
# blinking and small sways move edges by far more than the noise in a few percent of the picture.
# Static for FROZEN_MS: STREAM_STALLED, reason "frozen".
#
# Looped (#128): a perceptual hash (256 bits: a 16x16 grid of the blurred thumbnail against its median)
# per sample is kept for LOOP_HISTORY_MS. When, over the last LOOP_WINDOW_MS, the picture moves (most
# consecutive samples differ, some by LOOP_MOTION bits or more) but LOOP_MATCH_SHARE of the samples match
# the one a fixed lag earlier (within LOOP_HAMMING bits, lag LOOP_MIN_LAG_MS to LOOP_MAX_LAG_MS) and keep
# doing so at the same lag for LOOP_CONFIRM_MS, the camera replays a loop: reason "looped". A loop of a
# nearly motionless clip is not told apart from a nearly motionless person (no finding: honest candidates first).
#
# Frozen and looped run only on the laptop webcam (FROZEN_WATCHED), which faces the candidate. The
# phone's desk view is a legitimately static scene, and at a low bitrate (VP8 at 120-200 kbps under
# congestion) its decoded frames of an honest desk barely change at all, so a content test cannot
# tell it from a still image; a replayed desk view is caught there by the rotating screen code it
# must show (SCREEN_CODE_MISSING / SCREEN_CODE_MISMATCH with `stale`). The dark check runs on both
# cameras (CONTENT_WATCHED), never on the screen share, whose idle exam page legitimately stays the same.
#
# Tuning (#128, tests/test_ai_worker_128.py and synthetic sequences at 1 fps): a still (random texture or
# a drawn face) with Gaussian noise of sigma 1 to 15, with a +2 blip every 15 s, or with a +15 exposure
# flicker, is frozen at 20 s; a drawn person swaying 0.5-8 px with irregular breathing, blinks and noise
# of sigma 3 or 8 is never frozen or looped over 5 minutes (25 seeds), nor is a slowly changing light or
# a person drifting 0.25 px/s. Through VP8 at 120 and 200 kbps (judge round 3, frozen_enc.py style) a
# person swaying 0.5-1 px is never frozen and a photo is; a static desk is "frozen" only on the laptop
# webcam (where it also means no face), never on the desk view. The blurred noise level is about 0.22 x
# the per-pixel sigma, so NOISE_CAP (6) is far above any camera and far below a scene change (about 30).
# Loops of a 10 s and a 23 s clip of a moving person are found within 30 s of LOOP_CONFIRM_MS.
#
# State starts over when the track's episodes close (the session left the exam, the track went
# away) and after a gap of more than GAP_RESET_MS between samples, so nothing from before a pause
# carries over into a backdated episode.

CONTENT_DETECTOR = "stream_content"
#: Streams the dark check runs on.
CONTENT_WATCHED = frozenset({"laptop:camera", "phone:camera"})
#: Streams the frozen and looped checks run on.
FROZEN_WATCHED = frozenset({"laptop:camera"})
#: Static content this long (on sampled frames in the exam): STREAM_STALLED, reason "frozen".
FROZEN_MS = 20_000
#: Dark frames this long: STREAM_STALLED, reason "dark".
DARK_MS = 10_000
#: A frame is dark when both its mean grey level and its spread are below these.
DARK_MEAN = 16.0
DARK_STD = 8.0
#: Width of the grey thumbnail compared (keeps the cost negligible at 1 fps).
THUMB_WIDTH = 160
#: Gaussian blur of the thumbnail before comparing (averages sensor noise away, keeps edges).
BLUR_SIGMA = 1.2
#: The reference frame is the newest sample at least REF_MIN_MS and at most REF_MAX_MS old;
#: references are kept REF_SPACING_MS apart.
REF_MIN_MS = 5_000
REF_MAX_MS = 10_000
REF_SPACING_MS = 2_000
#: A pixel changed when it differs by more than max(CHANGE_LEVEL_MIN, CHANGE_LEVEL_K x noise) grey levels.
CHANGE_LEVEL_MIN = 3.0
CHANGE_LEVEL_K = 4.0
#: A "noise" level above this (after the blur; sensor noise of sigma 25 per pixel gives about 5.5) is a change of
#: most of the picture, not noise.
NOISE_CAP = 6.0
#: A comparison is static when fewer than this share of pixels changed.
STATIC_FRACTION = 0.003
#: More than this between two samples: start over (a pause, a gap in the video).
GAP_RESET_MS = 5_000
#: Loop detection (see above).
LOOP_HISTORY_MS = 90_000
LOOP_WINDOW_MS = 20_000
LOOP_MIN_LAG_MS = 4_000
LOOP_MAX_LAG_MS = 60_000
LOOP_LAG_STEP_MS = 500
LOOP_TOLERANCE_MS = 1_000
#: Perceptual hash grid (HASH_SIZE x HASH_SIZE bits).
HASH_SIZE = 16
#: Two samples match when their hashes differ by at most this many bits (of 256).
LOOP_HAMMING = 3
#: The window moves when two of its samples differ by at least LOOP_MOTION bits and at least
#: LOOP_MOVING_SHARE of consecutive samples differ (by more than LOOP_HAMMING): one change in a still scene is no loop.
LOOP_MOTION = 16
LOOP_MOVING_SHARE = 0.5
#: This share of the window's samples must match the sample one lag earlier.
LOOP_MATCH_SHARE = 0.9
#: A loop must keep being found this long before it is reported (a near-repeat of a pose is not a loop).
LOOP_CONFIRM_MS = 30_000
#: Samples in a row without the loop before it counts as gone.
LOOP_MISSES = 2


def thumbnail(frame):
    """A small grey float32 copy of a BGR (or grey) frame, or None when it cannot be read."""
    import cv2
    if frame is None or getattr(frame, "size", 0) == 0 or frame.ndim not in (2, 3):
        return None
    grey = frame if frame.ndim == 2 else cv2.cvtColor(frame, cv2.COLOR_BGR2GRAY)
    height, width = grey.shape[:2]
    if width > THUMB_WIDTH:
        # Nearest-pixel sampling: cheap, and the blur below does the averaging.
        grey = cv2.resize(grey, (THUMB_WIDTH, max(1, round(height * THUMB_WIDTH / width))), interpolation=cv2.INTER_NEAREST)
    return grey.astype(np.float32)


def smooth(thumb):
    """The blurred thumbnail the frozen check compares."""
    import cv2
    return cv2.GaussianBlur(thumb, (0, 0), BLUR_SIGMA)


def changed_fraction(a, b) -> float:
    """Share of pixels that changed between two blurred thumbnails, beyond the noise and any global brightness change."""
    d = a - b
    d = d - float(np.median(d))
    magnitude = np.abs(d)
    noise = 1.4826 * float(np.median(magnitude))
    if noise > NOISE_CAP:
        return 1.0  # most of the picture changed (no camera is that noisy after the blur)
    level = max(CHANGE_LEVEL_MIN, CHANGE_LEVEL_K * noise)
    return float((magnitude > level).mean())


def static(a, b) -> bool:
    return a.shape == b.shape and changed_fraction(a, b) < STATIC_FRACTION


def phash(blurred) -> int:
    """256-bit perceptual hash of a blurred thumbnail: each cell of a 16x16 grid above the grid's median."""
    import cv2
    small = cv2.resize(blurred, (HASH_SIZE, HASH_SIZE), interpolation=cv2.INTER_AREA)
    bits = (small > float(np.median(small))).flatten()
    return int.from_bytes(np.packbits(bits).tobytes(), "big")


def hamming(a: int, b: int) -> int:
    return bin(a ^ b).count("1")


class ContentMonitor:
    """Frozen, looped or dark content on one camera track: its own STREAM_STALLED episode."""

    def __init__(self, session_id: str, track_sid: str = "", stream: str = "laptop:camera") -> None:
        self.track_sid = track_sid
        self.stream = stream
        self.episode = Episode(session_id, STREAM_STALLED, CONTENT_DETECTOR)
        self.motion = stream in FROZEN_WATCHED
        self._reset()

    @property
    def stalled(self) -> bool:
        return self.episode.open

    def _evidence(self, start: int, end: int) -> list[Evidence]:
        return [Evidence(self.track_sid, self.stream, start, end)] if self.track_sid else []

    def _reset(self) -> None:
        self.previous = None
        self.previous_at = 0
        #: References for the frozen check: [(at, blurred thumbnail as float16)], REF_SPACING_MS apart.
        self.references: list[tuple[int, np.ndarray]] = []
        #: Hash history for the loop check: [(at, hash)].
        self.hashes: list[tuple[int, int]] = []
        #: Since when the content has been static / dark (ms), while it lasts.
        self.unchanged_since: int | None = None
        self.dark_since: int | None = None
        #: Since when a loop has been found (a sample or two without it are tolerated), and the misses in a row.
        self.loop_since: int | None = None
        self.loop_lag: int | None = None
        self.loop_misses = 0

    def _reference(self, at: int):
        for ref_at, ref in reversed(self.references):
            if REF_MIN_MS <= at - ref_at <= REF_MAX_MS:
                return ref
        return None

    def _loop_lags(self, at: int, need_motion: bool = True) -> list[int]:
        """Lags (ms) at which the last LOOP_WINDOW_MS repeats what came before, while the picture moves."""
        window = [(t, h) for t, h in self.hashes if t > at - LOOP_WINDOW_MS]
        if len(window) < LOOP_WINDOW_MS // 2000 or window[0][0] - self.hashes[0][0] < LOOP_MIN_LAG_MS:
            return []
        moving = sum(hamming(a, b) > LOOP_HAMMING for (_, a), (_, b) in zip(window, window[1:]))
        if need_motion and (moving < LOOP_MOVING_SHARE * (len(window) - 1)
                            or max(hamming(a, b) for i, (_, a) in enumerate(window) for _, b in window[i + 1:]) < LOOP_MOTION):
            return []  # not moving: the frozen check's case
        lags: list[int] = []
        buckets: dict[int, list[tuple[int, int]]] = {}
        for t, h in self.hashes:
            buckets.setdefault(t // 1000, []).append((t, h))
        allowed = len(window) - int(np.ceil(LOOP_MATCH_SHARE * len(window)))
        for lag in range(LOOP_MIN_LAG_MS, LOOP_MAX_LAG_MS + 1, LOOP_LAG_STEP_MS):
            if window[0][0] - lag < self.hashes[0][0] - LOOP_TOLERANCE_MS:
                break  # not enough history for this lag
            misses = 0
            for t, h in window:
                target = t - lag
                best = HASH_SIZE * HASH_SIZE
                for second in range((target - LOOP_TOLERANCE_MS) // 1000, (target + LOOP_TOLERANCE_MS) // 1000 + 1):
                    for t2, h2 in buckets.get(second, ()):
                        if abs(t2 - target) <= LOOP_TOLERANCE_MS:
                            best = min(best, hamming(h, h2))
                if best > LOOP_HAMMING:
                    misses += 1
                    if misses > allowed:
                        break
            if misses <= allowed:
                lags.append(lag)
        return lags

    def observe(self, at: int, frame, authorized: bool) -> list[Finding]:
        """One sampled frame. Only time in the exam counts; leaving it closes an open episode."""
        if not authorized:
            return self.close(at)
        thumb = thumbnail(frame)
        if thumb is None:
            return []
        if self.previous is not None and at - self.previous_at > GAP_RESET_MS:
            # A gap (a pause, the track gone a while): nothing from before it counts.
            ended = self.close(at)
            if ended:
                return ended
        dark = float(thumb.mean()) < DARK_MEAN and float(thumb.std()) < DARK_STD
        self.dark_since = (self.dark_since if self.dark_since is not None else at) if dark else None
        looped = False
        if self.motion:
            blurred = smooth(thumb)
            comparisons = []
            if self.previous is not None:
                comparisons.append(static(blurred, self.previous))
            reference = self._reference(at)
            if reference is not None:
                comparisons.append(static(blurred, reference.astype(np.float32)))
            if comparisons and all(comparisons):
                self.unchanged_since = self.unchanged_since if self.unchanged_since is not None else self.previous_at
            elif comparisons:
                self.unchanged_since = None
            if not self.references or at - self.references[-1][0] >= REF_SPACING_MS:
                self.references.append((at, blurred.astype(np.float16)))
            self.references = [(t, r) for t, r in self.references if at - t <= REF_MAX_MS + REF_SPACING_MS]
            self.hashes.append((at, phash(blurred)))
            self.hashes = [(t, h) for t, h in self.hashes if at - t <= LOOP_HISTORY_MS]
            # A loop keeps one period: matches at a lag that wanders are poses that happen to recur.
            lags = self._loop_lags(at, need_motion=self.loop_since is None)  # motion to find a loop, not to keep it
            same = [lag for lag in lags if self.loop_lag is not None and abs(lag - self.loop_lag) <= LOOP_TOLERANCE_MS]
            if same:
                self.loop_misses = 0
            elif lags and self.loop_since is None:
                self.loop_since, self.loop_lag, self.loop_misses = at, lags[0], 0
            elif self.loop_since is not None:
                self.loop_misses += 1
                if self.loop_misses > LOOP_MISSES:
                    self.loop_since = self.loop_lag = None
            looped = self.loop_since is not None and at - self.loop_since >= LOOP_CONFIRM_MS
            self.previous = blurred
        else:
            self.previous = thumb
        self.previous_at = at
        frozen = self.unchanged_since is not None and at - self.unchanged_since >= FROZEN_MS
        dark_long = self.dark_since is not None and at - self.dark_since >= DARK_MS
        if self.episode.open:
            # Ends at the first sample that is neither dark, static nor part of a loop.
            if self.dark_since is None and self.unchanged_since is None and not looped:
                return [self.episode.end(at, self._evidence(self.episode.started_at, at))]
            return []
        if dark_long:
            return [self.episode.start(self.dark_since, 0.8, self._evidence(self.dark_since, at), details={"reason": "dark"})]
        if frozen:
            return [self.episode.start(self.unchanged_since, 0.8, self._evidence(self.unchanged_since, at), details={"reason": "frozen"})]
        if looped:
            since = max(self.hashes[0][0], self.loop_since - LOOP_WINDOW_MS)
            return [self.episode.start(since, 0.8, self._evidence(since, at), details={"reason": "looped"})]
        return []

    def close(self, at: int) -> list[Finding]:
        """End an open episode and start over (#128: no dark or frozen time carries over a pause)."""
        self._reset()
        if not self.episode.open:
            return []
        return [self.episode.end(at, self._evidence(self.episode.started_at, at))]
