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
- no frame arrived for the stream's stall limit (`reason: no_frames`, stall_limit(): about 3 s on the
  laptop camera, 2 s on the microphone, 15 s on the phone's desk camera and the screen share, #133);
- or, over the LOW_RATE_WINDOW_MS up to the latest frame, far fewer frames arrived than the stream needs
  (`reason: low_rate`, #133; frames that stop altogether are the arrival limit's case): one frame every
  2-14 s keeps every arrival limit happy and starves the
  detectors. LOW_RATE_MIN is the floor per window: 0.8 fps on the laptop camera (below the Tier 0
  sample rate; a CPU-starved webcam still sends about 5), 0.5 fps on the desk camera, 0.3 fps on the
  screen share (an idle page may legitimately send about 1 fps), and 25 % of real time on the
  microphone (counted in milliseconds of audio, so the frame size does not matter). Time the track was
  muted (plus UNMUTE_SLACK_MS while the camera restarts) and time the worker itself was busy with a
  frame of this track (its frame queue was not read) are left out, and the window is not judged
  while less than LOW_RATE_MIN_SPAN_MS of it is left.

It closes once frames flow again (a fresh frame, unmuted, and the rate back above its floor), but not
while the muted share stays high. Entering the exam starts a fresh grace period: the laptop only
publishes while the exam runs, so frames from before do not count.

The monitor belongs to the session and stream, not to one LiveKit track (#128): the worker keeps it
across a republish (a new track SID), so unpublishing and publishing again does not reset the mute
history or end the episode (service.py, REPUBLISH_KEEP_MS).

Watched streams (WATCHED): the phone's back camera, the laptop camera, screen share and
microphone. The phone-front "glance" track (muted by design) is never watched. While a track is
stalled the worker also feeds the missing time to the track's own detectors (the missing screen code
on the phone). On the laptop camera any gap over FACE_GAP_MS, and any mute, counts as no face (#133):
a face every few seconds is no proof of presence in between.
"""

from __future__ import annotations

from typing import NamedTuple

import numpy as np

from ai_worker.findings import STREAM_STALLED, Episode, Evidence, Finding

DETECTOR = "stream_watchdog"
#: No frame for this long on a watched track: stalled. The default; stall_limit() gives each stream its own (#133).
STALL_MS = 15_000
#: Per-stream arrival limits (#133). The laptop camera sends 5-30 fps (a brief network freeze is 1-2 s);
#: LiveKit delivers the microphone as a steady stream of 10 ms frames; the phone's desk camera keeps the
#: long limit (glances, mute grace); a screen share of an idle page may legitimately drop to about 1 fps.
STALL_LIMITS = {"laptop:camera": 3_000, "laptop:microphone": 2_000, "phone:camera": STALL_MS, "laptop:screen_share": STALL_MS}
#: Before the first frame of a (re)attached track the limit is at least this: subscribing takes a moment.
FIRST_FRAME_MS = 5_000
#: Low frame rate (#133): fewer than LOW_RATE_MIN[stream] units (frames; milliseconds of audio on the
#: microphone) per LOW_RATE_WINDOW_MS of observable time.
LOW_RATE_WINDOW_MS = 10_000
LOW_RATE_MIN = {"laptop:camera": 8, "phone:camera": 5, "laptop:screen_share": 3, "laptop:microphone": 2_500}
#: The window is judged only when at least this much of it was observable (in the exam, attached, unmuted, worker not busy).
LOW_RATE_MIN_SPAN_MS = 5_000
#: After an unmute, frames take a moment to resume (a phone switching back from its front camera).
UNMUTE_SLACK_MS = 500
#: Arrival buckets (ms) for the rate count.
RATE_BUCKET_MS = 100
#: On the laptop camera, a gap between frames longer than this counts as no face (#133).
FACE_GAP_MS = 2_000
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


def stall_limit(stream: str) -> int:
    """No frame for this long: stalled (#133)."""
    return STALL_LIMITS.get(stream, STALL_MS)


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
        #: When the current track was attached (first watched), and whether a frame arrived since (#133).
        self.attached_at: int | None = None
        self.first_frame = False
        #: Arrivals for the rate check: [[bucket start, units]], RATE_BUCKET_MS buckets (#133).
        self.arrivals: list[list] = []
        #: When the worker was busy with a frame of this track: [(start, end)] (#133).
        self.busy_spans: list[tuple[int, int]] = []
        #: Why the open episode opened.
        self.reason: str | None = None

    @property
    def stalled(self) -> bool:
        return self.episode.open

    def attach(self, track_sid: str, at: int | None = None) -> None:
        """A (new) track of this session and stream: keep the history, watch the new track."""
        if self.detached_at is not None or track_sid != self.track_sid:
            self.attached_at = at  # None: the next tick
            self.first_frame = False
        self.track_sid = track_sid
        self.detached_at = None

    def detach(self, at: int) -> None:
        """The track went away (unpublished or unsubscribed). The episode stays open for a republish."""
        if self.detached_at is None:
            self.detached_at = at
        self._mute(at, False)

    def frame(self, at: int, units: float = 1) -> None:
        """A frame arrived (sampled or not); `units`: 1 per video frame, its length in ms for audio."""
        self.last_frame = at
        self.first_frame = True
        bucket = at - at % RATE_BUCKET_MS
        if self.arrivals and self.arrivals[-1][0] == bucket:
            self.arrivals[-1][1] += units
            return
        self.arrivals.append([bucket, units])
        floor = at - 2 * LOW_RATE_WINDOW_MS
        if self.arrivals[0][0] < floor:
            self.arrivals = [b for b in self.arrivals if b[0] >= floor]

    def busy(self, start: int, end: int) -> None:
        """The worker was busy with a frame of this track from `start` to `end` (its frame queue was not read)."""
        if end > start:
            self.busy_spans.append((start, end))
            floor = end - 2 * LOW_RATE_WINDOW_MS
            if self.busy_spans[0][1] < floor:
                self.busy_spans = [b for b in self.busy_spans if b[1] >= floor]

    @staticmethod
    def _overlap(spans, start: int, end: int) -> int:
        """Total length of the union of `spans` within [start, end]."""
        total, reach = 0, start
        for a, b in sorted((max(a, start), min(b, end)) for a, b in spans):
            if b <= reach or b <= a:
                continue
            total += b - max(a, reach)
            reach = b
        return total

    def rate(self, at: int) -> tuple[float, float, int] | None:
        """(units arrived, minimum needed, window start) over the LOW_RATE_WINDOW_MS up to the latest frame,
        or None while it cannot be judged: no frame yet, or less than LOW_RATE_MIN_SPAN_MS of it observable
        (in the exam, attached, unmuted, the worker not busy). Up to the latest frame: frames that stop
        altogether are the arrival limit's case (no_frames), only frames that trickle in are a low rate."""
        minimum = LOW_RATE_MIN.get(self.stream)
        if minimum is None or self.watch_since is None or self.detached_at is not None or self.last_frame is None:
            return None
        end = self.last_frame
        start = max(end - LOW_RATE_WINDOW_MS, self.watch_since, self.attached_at if self.attached_at is not None else end)
        if end - start < LOW_RATE_MIN_SPAN_MS:
            return None
        mutes = [(m0, (m1 if m1 is not None else at) + UNMUTE_SLACK_MS) for m0, m1 in self.mutes if m0 is not None]
        span = end - start - self._overlap(mutes + self.busy_spans, start, end)
        if span < LOW_RATE_MIN_SPAN_MS:
            return None
        arrived = sum(units for bucket, units in self.arrivals if start < bucket <= end)  # (start, end]
        return arrived, minimum * span / LOW_RATE_WINDOW_MS, start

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
        if self.attached_at is None:
            self.attached_at = at
        reference = max(self.last_frame or 0, self.watch_since)
        limit = stall_limit(self.stream)
        if not self.first_frame:
            limit = max(limit, FIRST_FRAME_MS)  # subscribing to a (new) track takes a moment
        share, count, first = self.muted_share(at)
        often = count >= MUTE_SHARE_MIN_MUTES and share > MUTE_SHARE
        rate = None if muted else self.rate(at)
        low = rate is not None and rate[0] < rate[1]
        if self.episode.open:
            fresh = self.last_frame is not None and self.last_frame > self.episode.started_at and at - self.last_frame < limit
            if fresh and not muted and not often and not low:
                return [self._end(self.last_frame or at)]
            return []
        if muted and self.muted_since is not None and at - self.muted_since >= mute_grace(self.stream):
            since = max(self.muted_since, self.watch_since)
            return [self._start(since, at, details={"reason": "muted"})]
        if often and first is not None:
            since = max(first, self.watch_since)
            return [self._start(since, at, details={"reason": "muted_often", "muted_share": round(share, 2)})]
        if at - reference >= limit and not muted:  # muted: no frames is expected, the mute grace decides
            return [self._start(reference, at, details={"reason": "no_frames"})]
        if low:
            since = rate[2]
            return [self._start(since, at, details={"reason": "low_rate", "received": round(rate[0]), "expected_min": round(rate[1])})]
        return []

    def gap(self, at: int) -> int:
        """Milliseconds since the last frame (since watching began, before the first one)."""
        return at - max(self.last_frame or 0, self.watch_since if self.watch_since is not None else at)

    def _start(self, since: int, at: int, details: dict) -> Finding:
        self.reason = details["reason"]
        return self.episode.start(since, 0.9, self._evidence(since, at), details=details)

    def _end(self, at: int) -> Finding:
        self.reason = None
        return self.episode.end(at, self._evidence(self.episode.started_at, at))

    def close(self, at: int) -> list[Finding]:
        if not self.episode.open:
            return []
        return [self._end(at)]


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
# Frozen (#128): each sampled frame is reduced to a small grey (area-averaged) thumbnail, blurred, and compared with
# the previous sample and with a reference from 5-10 s earlier. A comparison is "static" when, after
# removing any global brightness change (the median difference), almost no pixel (below
# STATIC_FRACTION) differs by more than max(CHANGE_LEVEL_MIN, CHANGE_LEVEL_K x the noise level),
# where the noise level is estimated from the median absolute difference itself. Sensor or synthetic
# noise of any strength is therefore static; a person, even one sitting still, is not: breathing,
# blinking and small sways move edges by far more than the noise in a few percent of the picture.
# Static for FROZEN_MS: STREAM_STALLED, reason "frozen". The central area (LOOP_REGION, where the candidate
# sits) is also judged on its own (#136): a still photo of a face with a small animated patch in a corner (a
# ticking clock, a GIF) changes too much of the whole thumbnail to be static, but its centre is; a still centre
# for FROZEN_MS is "frozen" with `region: centre`. An honest person's centre is never static for more than 2 s.
# In a dark room (#138) a person's small movements can stay below the sensor noise from sample to sample: a dark picture
# (FROZEN_DARK_MEAN, #139) with too little contrast for its noise (FROZEN_MIN_CONTRAST, FROZEN_MIN_SNR) is not judged
# frozen at all (a dim still through that much noise looks the same; the dark check and the quality signals cover it),
# and below FROZEN_MIN_CONTRAST the change floor shrinks with the contrast. A dim still with little noise is still
# frozen, and so is a washed-out still in normal light, however noisy. The frozen check compares area-averaged
# thumbnails (frozen_thumbnail(), #140): in a dim but not dark room with a noisy webcam, a person's small movements stand
# out of the averaged noise. Each thumbnail shape (#139, #140) is compared with its own latest sample (whatever its age, up
# to GAP_RESET_MS: a camera sending a frame every 13 s is judged, #143) and its references, so a still alternating
# between two shapes is still compared; the frozen, dark and loop times carry on across a switch. A shape with no state
# (new, or evicted past FROZEN_SHAPES: a still cycling through 4, 13 or 16 resolutions, #143) is compared with the
# previous sample on canonical_thumbnail()s of one fixed size: static there carries the frozen time on, a change there is
# not judged (a still resampled to a small size without averaging keeps differences no blur removes). A change of
# resolution never resets the frozen time; a change within one shape does. An honest camera has a same-shape comparison
# on nearly every sample (simulcast has three layers); one changing resolution on every sample through more than
# FROZEN_SHAPES sizes while the candidate sits still could be judged frozen.
# Every comparison (same shape or canonical) first matches the earlier thumbnail to the newer one photometrically (#148,
# photometric_match(), judge()): a global tone curve, its effect on edges the averaging mixed and a quadratic light field,
# fitted on the images' derivatives, then a smooth light field from the flat part of the picture. A still whose gamma,
# gain, white balance or light changes on every sample is static; a person's movements move edges, which neither explains
# well (in a low-texture scene they partly explain a sub-pixel head shift, see register() below). What the match leaves is
# change, not noise (PHOTO_NOISE_RATIO caps the noise level by its fine-grained part), so light it misses, such as rolling
# bands over a person, never raises the change level over their movements. Light patterns redrawn on every sample at about
# an eighth of the frame or finer, by more than a few grey levels, gamma swings of 0.4 and strong rolling bands over a still
# still beat it. The low-contrast skip takes the matched change out of its noise. On the canonical
# path (#149) the skip takes its noise from the area-averaged canonicals, scaled (CANONICAL_NOISE_SCALE), the largest of
# the last CANONICAL_NOISE_SAMPLES; a grainy or finely patterned still aliases differently at each size on nearest-pixel
# canonicals. Skipped there means not judged, never a reset of the frozen time.
#
# Before matching, every comparison registers the two thumbnails (#151, register()): on _normalised() thumbnails (less
# their local mean, over their local contrast, so tone and light changes barely move anything) a translation is measured
# per tile of REG_GRID, and one small rigid warp (a shift of up to REG_MAX_SHIFT and a rotation of up to REG_MAX_ROTATION)
# is fitted to them by their information. When it explains every tile, the earlier thumbnail is warped onto the newer one
# before it is judged: a still shaken or rotated on every sample (a virtual camera's shake filter, a printed photo held up)
# is static. A person moves against a fixed background, so the tiles that see the background disagree with the person's:
# nothing is warped. Tiles whose shift is too uncertain (REG_SE_EVIDENCE: a nearly flat wall, where noise and JPEG blocks,
# which do not move with the picture, pull the estimate) are left out of the warp; the whole picture may then be warped
# (a photo of a face on a plain wall, shaken), but the centre only when those tiles agree too (at REG_SIGMAS_WEAK). Tiles
# left moving by REG_GATE or more are change outright, and so is a comparison the global tone curve alone leaves
# PHOTO_GATE changed (tone_fit()): neither is matched photometrically (#152 F1: the match cost a third more worker CPU on
# honest moving content). For the centre when the picture moved in a way no warp explains, the centre's own tiles decide
# (REG_CENTRE_GRID, strict: a centre tile moved by REG_GATE is the candidate's move, #151 item 4). Misses: a shaken still
# with strong colour or tone jitter on top (the tiles seem to disagree); a shake with an animated patch elsewhere. On a
# wall with no texture at all only the person's tiles can tell, so a person moving exactly like a rigid photo would be
# warped as a whole picture; a real person's head, shoulders, breathing and blinks disagree. The match still absorbs part
# of a sub-pixel head shift in a low-texture scene: the smallest counted shift there is 1-1.5 px (0.5-1.5 px before #148).
#
# Looped (#128, #133, #134): the central area of each sample's blurred thumbnail (LOOP_REGION, where the
# candidate sits), reduced to LOOP_SIZE without its brightness, is kept for LOOP_HISTORY_MS and compared
# block by block (LOOP_BLOCKS). The candidate moves when at least LOOP_MOVING_SHARE of the blocks, and
# LOOP_CENTRE_MOVING of the centre column, change by LOOP_BLOCK_MOTION or more from sample to sample. A
# sample matches the one a fixed lag earlier (LOOP_MIN_LAG_MS to LOOP_MAX_LAG_MS) when its moving blocks
# differ by at most LOOP_RATIO of their usual change between consecutive samples. When LOOP_MATCH_SHARE of
# the last LOOP_WINDOW_MS (at least LOOP_MIN_SAMPLES samples) match, and keep doing so at the same lag for
# LOOP_CONFIRM_MS, the camera replays a loop: reason "looped". Relative to the motion, so a replay through
# fresh noise (0.01-0.04 of the usual change), JPEG q70-q90 or VP8 (0.02-0.04) or a shift of up to 2 px
# (0.15-0.21) is found, where the old 3-of-256-bit hash match only found bit-identical replays (#133); a
# person's poses never recur that closely sample after sample (honest people swaying, breathing and moving
# a lot stay above 0.36; rhythmic rocking with each cycle +-15 % long dips to about 0.2 now and then, which
# LOOP_MATCH_SHARE and LOOP_CONFIRM_MS absorb). A fan or a screen moving at the side
# behind a still candidate repeats too, but does not move the centre (#134). A loop of a nearly motionless
# clip is not told apart from a nearly motionless person (no finding: honest candidates first).
#
# Rocking (#136): a person rocking steadily from side to side (each cycle within a few percent of the last, e.g.
# stimming) is one periodic motion, and their poses recur at its period about as closely as a replay through a
# 1-2 px shift (0.09-0.16 of the usual change). So is a person leaning forward and back (#138), which is mostly a
# change of scale. axis_ratio() asks whether one component carries the candidate's motion: the second principal
# component of their poses (the central area blurred wide, pose()) over the loop history as a share of the first.
# Under the wide blur any single motion, a shift, a change of scale or both in step, keeps the poses near one line
# (rocking 0.06-0.16, leaning 0.11-0.20); a replayed clip of a person moving in more ways than one does not
# (0.30-0.85; poses far from the usual one, such as black or shifted frames spliced in, are left out). When one
# component carries it (LOOP_AXIS_RATIO), a loop needs a near-exact match (LOOP_RATIO_ONE_AXIS): a replay of a
# one-axis clip through noise, JPEG or VP8 is still found, a replay of one through random shifts is not, nor is a
# person rocking or leaning (their sway, breathing and blinks do not repeat).
#
# Re-filmed replays (#139): a one-axis clip played on a tablet in front of the webcam picks up a pixel or so of wobble
# and compression on every frame, which no near-exact match survives. A replay repeats everything at the clip's length,
# the small sway, breathing and blinks too; a person rocking repeats only the rocking, and matches no better at one
# multiple of its period than at another. So a one-axis loop is also found, under the usual LOOP_RATIO, at a lag that
# matches at most LOOP_DIP of the best shorter lag at which the motion recurs too, held at that one lag for
# LOOP_DIP_CONFIRM_MS. A person rocking as regularly as a metronome, with little sway, matches like a replay through half
# a pixel of wobble; a re-filmed replay is caught only for some clip lengths at half a pixel of wobble and is generally missed at three quarters of a pixel or more (see docs/detection-limits.md); such a replay is
# not told apart from them (no finding: honest candidates first).
#
# Rolling light bands (#139): a light flickering at 100/120 Hz against the camera's frame rate rolls bands across the
# picture, and their phase repeats every few seconds. A block moves only when it also changes in flat_area(), the
# central area relative to each row's brightness, so bands over a still candidate are no motion and no loop.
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
# away; the watchdog also closes the check on every tick out of the exam) and after a gap of more than
# GAP_RESET_MS (60 s) between samples, so nothing from before a pause carries over into a backdated
# episode. A shorter gap is unchanged time (#133, #134): a camera sending a frame every 5-14 s, or a
# worker whose sampling backed off to 5 s, is judged on the samples it has; the finding then carries the
# longest gap between them (`sample_gap_ms`) as a quality signal.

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
#: The frozen check does not judge a picture whose blurred thumbnail spreads by less than FROZEN_MIN_CONTRAST grey
#: levels (standard deviation) and by less than FROZEN_MIN_SNR x the noise level of its difference from the previous
#: sample (#138). A lit webcam picture spreads by about 20; an honest person in a dark room (x0.35-0.4, sensor noise
#: of sigma 6-8) by 7-8 at 3.6-5.8 x the noise, where their small movements stay below it. A dim still with less noise
#: (x0.35 with sigma 2 or less, about 14 x) or a still of fine texture (random pixels with sigma 3, about 9.6 x) is
#: still judged, and frozen.
FROZEN_MIN_CONTRAST = 12.0
FROZEN_MIN_SNR = 8.0
#: ... and only when it is dark: its blurred thumbnail's mean below this (#139). An honest dark room (x0.35-0.4) averages
#: 40-50; a washed-out still in normal light (a faded print, the camera's contrast turned down) 75-120, and is judged.
FROZEN_DARK_MEAN = 70.0
#: The frozen check keeps its comparison state (the latest sample and the references) for this many thumbnail shapes
#: (#140), the most recent ones: a still that alternates between 4:3 and 16:9 is compared with its own earlier samples.
FROZEN_SHAPES = 3
#: A sample whose shape has no comparison state is compared with the previous sample on thumbnails of this fixed size
#: (width, height; #143), area-averaged from frozen_thumbnail() (at most 160 wide) and blurred by CANONICAL_BLUR: a still
#: stretched or shrunk to another size and aspect ratio gives the same picture here, also when it was resampled without
#: averaging (nearest-pixel, bilinear, bicubic) down to about 100 pixels wide. Coarse on purpose: static here only
#: carries the frozen time on or starts it, a change is not judged, and only a same-shape comparison resets it.
CANONICAL_SIZE = (48, 36)
CANONICAL_BLUR = 3.0
#: On the canonical path the low-contrast skip takes its noise from the area-averaged canonical thumbnails (#149), scaled to
#: the nearest-pixel thumbnail's: CANONICAL_NOISE_SCALE x (frame width / THUMB_WIDTH), at least CANONICAL_NOISE_SCALE.
#: Sensor noise on a 640-wide frame is 26-30 times weaker there, on a 320-wide one 13-15 times. A grainy or finely
#: patterned still aliases differently at each resolution on the nearest-pixel canonicals, which looked like noise.
CANONICAL_NOISE_SCALE = 7.0
#: ... the largest of the last this many canonical comparisons' (the level varies with the pair of sizes compared).
CANONICAL_NOISE_SAMPLES = 3
#: Photometric matching (#148, photometric_match()): the light field is averaged over blocks of PHOTO_BLOCK pixels of the
#: thumbnail (CANONICAL_PHOTO_BLOCK on the canonical one), blurred by PHOTO_FIELD_BLUR blocks, on all but the
#: PHOTO_EDGE_SHARE of pixels with the steepest gradient; the global model is fitted on every PHOTO_STEP-th pixel.
PHOTO_BLOCK = 4
CANONICAL_PHOTO_BLOCK = 2
PHOTO_FIELD_BLUR = 1.0
PHOTO_EDGE_SHARE = 0.1
PHOTO_STEP = 2
#: On a matched comparison the noise level is at most PHOTO_NOISE_RATIO x the noise of the difference's fine-grained part
#: (the difference less its blur by PHOTO_FINE_BLUR). Sensor noise on the blurred thumbnails gives 2.7-2.9, a good match
#: of tone or light up to about 3.4; a light field the match missed (rolling light bands, fine light patches) 8-25.
PHOTO_NOISE_RATIO = 3.5
PHOTO_FINE_BLUR = 1.0
#: Registration (#151, register()): a translation per tile of REG_GRID (columns, rows) over the thumbnail less REG_MARGIN
#: pixels (REG_CENTRE_GRID over the central area), in THUMB_WIDTH pixels (scaled on the canonical thumbnail). A tile moved
#: when its shift exceeds REG_TOL (plus REG_REL of its predicted shift, after a warp) and REG_SIGMAS of its uncertainty.
#: Tiles uncertain by more than REG_SE_EVIDENCE are left out (and need only REG_SIGMAS_WEAK to stop the centre's warp);
#: at least REG_MIN_TILES must be under REG_SE_MAX for any warp. The warp is a shift of at most REG_MAX_SHIFT and a
#: rotation of at most REG_MAX_ROTATION degrees (a shake; more is a moved camera, change), fitted in REG_ITERATIONS steps.
REG_GRID = (4, 3)
REG_CENTRE_GRID = (2, 3)
REG_MARGIN = 5
REG_TOL = 0.05
REG_REL = 0.25
REG_SIGMAS = 4.0
REG_SE_MAX = 0.03
REG_SE_EVIDENCE = 0.05
REG_SIGMAS_WEAK = 2.5
REG_MIN_TILES = 3
REG_MAX_SHIFT = 1.5
REG_MAX_ROTATION = 1.5
REG_ITERATIONS = 3
#: Tiles left moving by this much (THUMB_WIDTH pixels) after the best warp: change, not tried further (#152 F1). Tone,
#: colour and light changes make tiles seem to move by up to about 0.2 (white balance by 20 %).
REG_GATE = 0.3
#: ... and short of that, a comparison that moved in a way no warp explains is not matched photometrically when the global
#: tone curve alone (tone_fit()) leaves at least PHOTO_GATE of the picture (PHOTO_GATE_CENTRE of the centre) changed:
#: tone and colour changes leave up to about 0.018 (0.044 in the centre; gamma swinging by 0.3), a person moving by a pixel
#: or so 0.025-0.06 (0.07-0.15). Light fields leave all of it changed (the noise cap) and are matched.
PHOTO_GATE = 0.025
PHOTO_GATE_CENTRE = 0.06
#: The noise floor of a tile's residual (normalised levels): quantisation and compression.
REG_NOISE_FLOOR = 0.05
#: _normalised(): the local mean and contrast are Gaussian averages REG_NORM_BLUR thumbnail pixels wide; the contrast never
#: below sqrt(REG_NORM_FLOOR) grey levels (flat areas keep their small values); the result is in units of REG_NORM_SCALE.
REG_NORM_BLUR = 2.0
REG_NORM_FLOOR = 4.0
REG_NORM_SCALE = 20.0
#: More than this between two samples: start over (#133). Shorter gaps are unchanged time: a camera that
#: sends one frame every 5-14 s, or a worker whose sampling backed off to MAX_INTERVAL_S (5 s, service.py),
#: must not reset the check at every sample. Leaving the exam starts over at once (service.watch_tick).
GAP_RESET_MS = 60_000
#: Samples further apart than this are a sampling shortfall: reported with the finding (`sample_gap_ms`).
SPARSE_MS = 2_000
#: Loop detection (see above).
LOOP_HISTORY_MS = 90_000
LOOP_WINDOW_MS = 20_000
#: At least this many samples are judged (more than LOOP_WINDOW_MS when the samples are sparse).
LOOP_MIN_SAMPLES = 6
LOOP_MIN_LAG_MS = 4_000
LOOP_MAX_LAG_MS = 60_000
LOOP_LAG_STEP_MS = 500
#: A sample a lag earlier is looked for within this (half a sample interval: one candidate, not a span of
#: the motion where some pose always fits).
LOOP_TOLERANCE_MS = 600
#: The loop check looks at the central area, where the candidate sits (#134: an oscillating fan in the
#: background repeats, the person in front of it does not): x and y from and to, as fractions of the frame.
LOOP_REGION = (0.3, 0.7, 0.1, 0.9)
#: The area is reduced to LOOP_SIZE (width, height) and split into LOOP_BLOCKS (columns, rows).
LOOP_SIZE = (24, 36)
#: Grey levels per unit of change.
LOOP_GREY = 32.0
LOOP_BLOCKS = (3, 4)
#: A block moves when the median change between consecutive samples (mean absolute difference, in units of
#: LOOP_GREY) is at least this; sensor noise gives about 0.03, a person swaying 1 px about 0.05.
LOOP_BLOCK_MOTION = 0.1
#: The window moves (a loop can be told from a still) when at least this share of the blocks moves, and
#: at least LOOP_CENTRE_MOVING blocks of the centre column (the candidate's face and chest, #134): a fan or
#: a screen behind a still candidate moves at the side, and repeats.
LOOP_MOVING_SHARE = 0.5
LOOP_CENTRE_MOVING = 2
#: A loop being followed is kept while its blocks still change by at least this share of their change when it was found.
LOOP_KEEP_MOTION = 0.3
#: A sample matches the one a lag earlier when the moving blocks differ by at most this share of their
#: usual change between consecutive samples: noise, JPEG or VP8 and a shift of up to 2 px stay below (0.3 let
#: rhythmic rocking with +-15 % cycles through now and then; a 3 px shift with a 5 % gain change is missed at 0.25).
LOOP_RATIO = 0.25
#: This share of the window's samples must match the sample one lag earlier.
LOOP_MATCH_SHARE = 0.9
#: A loop must keep being found this long before it is reported (a near-repeat of a pose is not a loop).
LOOP_CONFIRM_MS = 30_000
#: Samples in a row without the loop before it counts as gone.
LOOP_MISSES = 2
#: One-axis motion (#136, #138): the candidate's poses (pose()) over the loop history spread along their second
#: principal component by less than this share of the first. Steady rocking from side to side or leaning in and
#: out is one periodic motion whose poses recur closely at the period; a replayed clip of a person moves in more
#: ways than one.
LOOP_AXIS_RATIO = 0.25
#: The pose: the central area reduced to POSE_SIZE (width, height) and blurred by POSE_BLUR (in its pixels).
POSE_SIZE = (16, 24)
POSE_BLUR = 4.0
#: Poses further from the median pose than this many times the 75th percentile of that distance are left out of the
#: axis ratio (a frame of something else spliced into a replay; a percentile, not the median, so the far end of a
#: steady rocking, as common as its middle, stays in).
POSE_OUTLIER = 3.0
#: A loop of one-axis motion is found only on a near-exact match (#136): a replay through noise, JPEG or VP8
#: (0.01-0.04), never a person rocking steadily, whose sway, breathing and blinks do not repeat (0.09 and up).
LOOP_RATIO_ONE_AXIS = 0.06
#: flat_area() divides by each row's median brightness, never below this (#139).
LOOP_ROW_FLOOR = 8.0
#: A one-axis loop (#139) is also found at a lag whose match is at most LOOP_DIP of the best shorter lag's (at least
#: LOOP_DIP_GAP_MS shorter) where the motion recurs too, under the usual LOOP_RATIO.
LOOP_DIP = 0.8
LOOP_DIP_GAP_MS = 1_500
#: ... and must hold at that lag this long before it is reported (a person rocking like a metronome now and then matches
#: better at one multiple of their period than at the others, never for long).
LOOP_DIP_CONFIRM_MS = 90_000


def thumbnail(frame, average: bool = False):
    """A small grey float32 copy of a BGR (or grey) frame, or None when it cannot be read. Nearest-pixel sampling
    (cheap; the blur in smooth() does some averaging), or with `average` each thumbnail pixel the mean of the frame
    pixels it covers (frozen_thumbnail())."""
    import cv2
    if frame is None or getattr(frame, "size", 0) == 0 or frame.ndim not in (2, 3):
        return None
    grey = frame if frame.ndim == 2 else cv2.cvtColor(frame, cv2.COLOR_BGR2GRAY)
    height, width = grey.shape[:2]
    if width > THUMB_WIDTH:
        grey = cv2.resize(grey, (THUMB_WIDTH, max(1, round(height * THUMB_WIDTH / width))),
                          interpolation=cv2.INTER_AREA if average else cv2.INTER_NEAREST)
    return grey.astype(np.float32)


def frozen_thumbnail(frame):
    """The thumbnail the frozen check compares (#140): area-averaged, so the sensor noise of a 640-pixel frame drops about
    fourfold while an edge moves just as far. In a dim, noisy room an honest person's small movements then stand out of
    the noise; a still stays a still. The loop, pose, dark and low-contrast checks keep the nearest-pixel thumbnail they
    are tuned on."""
    return thumbnail(frame, average=True)


def canonical_thumbnail(thumb, nearest: bool = False):
    """A thumbnail resized to the fixed CANONICAL_SIZE (#143), whatever the frame's resolution and aspect ratio: samples
    of different resolutions are compared on these. Area-averaged from frozen_thumbnail() and blurred by CANONICAL_BLUR;
    with `nearest`, nearest-pixel from thumbnail() and blurred like smooth(), for the low-contrast skip, which needs the
    noise that thumbnail has."""
    import cv2
    if nearest:
        return smooth(cv2.resize(thumb, CANONICAL_SIZE, interpolation=cv2.INTER_NEAREST))
    return cv2.GaussianBlur(cv2.resize(thumb, CANONICAL_SIZE, interpolation=cv2.INTER_AREA), (0, 0), CANONICAL_BLUR)


def smooth(thumb):
    """The blurred thumbnail the frozen check compares."""
    import cv2
    return cv2.GaussianBlur(thumb, (0, 0), BLUR_SIGMA)


def _difference(a, b) -> tuple[np.ndarray, float]:
    """|a - b| without any global brightness change, and its noise level (from the median absolute difference)."""
    d = a - b
    magnitude = np.abs(d - float(np.median(d)))
    return magnitude, 1.4826 * float(np.median(magnitude))


def noise_level(a, b) -> float:
    """The noise level of the difference between two blurred thumbnails (grey levels)."""
    return _difference(a, b)[1]


def fine_noise(a, b) -> float:
    """The noise level of the fine-grained part of the difference between two blurred thumbnails (the difference less its
    blur by PHOTO_FINE_BLUR): sensor noise has one, a smooth light field the photometric match missed has none (#148)."""
    import cv2
    d = (a - b).astype(np.float32, copy=False)
    fine = d - cv2.GaussianBlur(d, (0, 0), PHOTO_FINE_BLUR)
    return 1.4826 * float(np.median(np.abs(fine - float(np.median(fine)))))


def changed_fraction(a, b, matched: bool = False) -> float:
    """Share of pixels that changed between two blurred thumbnails, beyond the noise and any global brightness change.
    With `matched` (`b` matched photometrically to `a`, #148), the noise level is at most PHOTO_NOISE_RATIO x its fine-grained
    part: what the match left of a light field (rolling light bands over a person, say) is change, not noise, and must not
    raise the level until the person's movements drown in it."""
    magnitude, noise = _difference(a, b)
    # Below FROZEN_MIN_CONTRAST the floor shrinks with the contrast (#138): in a dark picture a person's small
    # movements change it by less than CHANGE_LEVEL_MIN, even where there is little noise.
    floor = CHANGE_LEVEL_MIN * min(1.0, float(a.std()) / FROZEN_MIN_CONTRAST)
    if noise > NOISE_CAP:
        return 1.0  # most of the picture changed (no camera is that noisy after the blur)
    if matched:
        noise = min(noise, PHOTO_NOISE_RATIO * fine_noise(a, b))
    level = max(floor, CHANGE_LEVEL_K * noise)
    return float((magnitude > level).mean())


def dim_and_flat(a) -> bool:
    """Whether blurred thumbnail `a` is dark and spreads too little for the frozen check to trust without its noise (#138,
    #139): the precondition of low_contrast()."""
    return float(a.mean()) < FROZEN_DARK_MEAN and float(a.std()) < FROZEN_MIN_CONTRAST


def low_contrast(a, b, noise: float | None = None) -> bool:
    """Whether blurred thumbnail `a` has too little contrast for the frozen check, given the noise of its difference from
    an earlier one `b` (#138): spread below FROZEN_MIN_CONTRAST and below FROZEN_MIN_SNR x the noise (`noise` when given)."""
    if not dim_and_flat(a):
        return False
    return float(a.std()) < FROZEN_MIN_SNR * (noise_level(a, b) if noise is None else noise)


def static(a, b, matched: bool = False) -> bool:
    return a.shape == b.shape and changed_fraction(a, b, matched) < STATIC_FRACTION


def _sobel(image):
    """The image's derivatives along x and y (grey levels per pixel)."""
    import cv2
    return (cv2.Sobel(image, cv2.CV_32F, 1, 0, ksize=3, scale=0.125),
            cv2.Sobel(image, cv2.CV_32F, 0, 1, ksize=3, scale=0.125))


_COORDINATES: dict[tuple[int, int], tuple[np.ndarray, np.ndarray]] = {}


def photometric_match(a, b, block: int = PHOTO_BLOCK):
    """Blurred thumbnail `b` matched photometrically to a later one `a` of the same shape (#148): what `b` would look like
    under `a`'s tone curve and light. A still whose exposure, gamma, white balance or light changes from sample to sample
    is then static against it; a person's movements, which move edges, are not explained by tone or light.

    Two steps. (1) A global model fitted on the images' derivatives: a tone curve (cubic in b), its effect on the edges
    that the thumbnail's averaging and blur mixed (the squared gradient times a quadratic in b: a non-linear tone curve
    applied before the averaging changes a mixed edge pixel otherwise than a pure one) and a quadratic illumination field
    (with a gain varying linearly across the picture). Fitted on derivatives, so a light field elsewhere does not bend the
    tone curve, and the offset falls out. (2) The rest of the difference on the flat part of the picture (all but the
    PHOTO_EDGE_SHARE of pixels with the steepest gradient, where movements show) averaged over blocks of `block` pixels,
    blurred by PHOTO_FIELD_BLUR blocks and interpolated: a smooth light field, which leaves the edges' own changes alone."""
    import cv2
    height, width = b.shape[:2]
    if height < 8 or width < 8:
        return b
    a = a.astype(np.float32, copy=False)
    b = b.astype(np.float32, copy=False)
    grid = _COORDINATES.get((height, width))
    if grid is None:
        yy, xx = np.mgrid[0:height, 0:width].astype(np.float32)
        grid = _COORDINATES.setdefault((height, width), (xx / width - 0.5, yy / height - 0.5))
    X, Y = grid
    T = b * (1 / 128.0) - 1.0
    bx, by = _sobel(b)
    G = (bx * bx + by * by) * 0.01
    gx, gy = _sobel(G)
    ax, ay = _sobel(a)
    s = (slice(None, None, PHOTO_STEP), slice(None, None, PHOTO_STEP))
    t, tx, ty, g, gx, gy, x, y = (v[s] for v in (T, bx * (1 / 128.0), by * (1 / 128.0), G, gx, gy, X, Y))
    zero, ix, iy = np.zeros_like(t), np.float32(1 / width), np.float32(1 / height)
    # The derivatives (x, y) of the model's terms: T, T^2, T^3, G, G T, G T^2, X, Y, X^2, X Y, Y^2, T X, T Y.
    columns = [(tx, ty), (2 * t * tx, 2 * t * ty), (3 * t * t * tx, 3 * t * t * ty), (gx, gy),
               (t * gx + g * tx, t * gy + g * ty), (t * t * gx + 2 * g * t * tx, t * t * gy + 2 * g * t * ty),
               (zero + ix, zero), (zero, zero + iy), (2 * x * ix, zero), (y * ix, x * iy), (zero, 2 * y * iy),
               (x * tx + t * ix, x * ty), (y * tx, y * ty + t * iy)]
    A = np.stack([np.concatenate([cx.ravel(), cy.ravel()]) for cx, cy in columns], 1).astype(np.float64)
    target = np.concatenate([ax[s].ravel(), ay[s].ravel()]).astype(np.float64)
    scale = np.sqrt((A * A).sum(axis=0)) + 1e-12
    A /= scale
    normal = A.T @ A
    try:
        c = np.linalg.solve(normal + 1e-9 * np.eye(len(columns)), A.T @ target) / scale
    except np.linalg.LinAlgError:
        c = np.zeros(len(columns))
    c = c.astype(np.float32)
    model = (T * (c[0] + T * (c[1] + T * c[2])) + G * (c[3] + T * (c[4] + T * c[5]))
             + X * (c[6] + c[11] * T + c[8] * X + c[9] * Y) + Y * (c[7] + c[12] * T + c[10] * Y))
    rest = a - model
    # The flat part: all but the steepest PHOTO_EDGE_SHARE of either image.
    steep = np.maximum(np.abs(ax) + np.abs(ay), np.abs(bx) + np.abs(by)).ravel()
    k = min(steep.size - 1, int((1 - PHOTO_EDGE_SHARE) * steep.size))
    flat = (steep <= np.partition(steep, k)[k]).astype(np.float32).reshape(height, width)
    cells = (max(1, width // block), max(1, height // block))
    total = cv2.resize(flat * rest, cells, interpolation=cv2.INTER_AREA)
    weight = cv2.resize(flat, cells, interpolation=cv2.INTER_AREA)
    total = cv2.GaussianBlur(total, (0, 0), PHOTO_FIELD_BLUR, borderType=cv2.BORDER_CONSTANT)
    weight = cv2.GaussianBlur(weight, (0, 0), PHOTO_FIELD_BLUR, borderType=cv2.BORDER_CONSTANT)
    overall = np.float32((flat * rest).sum() / max(float(flat.sum()), 1.0))
    field = np.where(weight > 1e-3, total / np.maximum(weight, 1e-3), overall).astype(np.float32)
    return model + cv2.resize(field, (width, height), interpolation=cv2.INTER_LINEAR)


#: register()'s verdicts besides a warp: nothing moved; something moved that no single small warp explains, but by little
#: (so little that a strong tone or colour change could look like it: the photometric match decides); or the tiles moved
#: against each other by more than any tone or light change makes them seem to (change, #152 F1: nothing else is tried).
STILL, UNEXPLAINED, MOVED = "still", "unexplained", "moved"

#: Per newer thumbnail and grid: its tiled, centred derivatives and their inverse structure tensors for _tile_shifts() (a newer
#: thumbnail is registered against the latest sample and the reference, so they are computed once, #152 F1).
_TILE_CACHE: dict[tuple, tuple] = {}


def _tile_shifts(a, b, grid: tuple[int, int], margin: int):
    """Per tile of `grid` (columns, rows) over `a` less `margin` pixels: the translation (dx, dy) that takes `b` onto `a`,
    by one Lucas-Kanade step on `a`'s derivatives (each tile's offset removed), and its covariance from the tile's residual.
    Returns (shifts (n, 2), their information matrices (inverse covariances, n x 2 x 2), tile centres (n, 2) in pixels of
    `a`), or None when the tiles would be
    too small. Compares _normalised() thumbnails (register()), where tone and light changes do not move tiles."""
    height, width = a.shape[:2]
    columns, rows = grid
    th, tw = (height - 2 * margin) // rows, (width - 2 * margin) // columns
    if th < 4 or tw < 4:
        return None
    key = (id(a), grid, margin)
    cached = _TILE_CACHE.get(key)
    if cached is None or cached[0] is not a:
        def tiles(v):
            v = v[margin:margin + rows * th, margin:margin + columns * tw]
            v = v.reshape(rows, th, columns, tw).transpose(0, 2, 1, 3).reshape(rows * columns, th * tw)
            return v - v.mean(axis=1, keepdims=True)
        ax, ay = _sobel(a)
        gx, gy = tiles(ax), tiles(ay)
        sxx, sxy, syy = (gx * gx).sum(axis=1), (gx * gy).sum(axis=1), (gy * gy).sum(axis=1)
        det = sxx * syy - sxy * sxy + 1e-9 * (sxx + syy) ** 2 + 1e-12
        inverse = np.stack([np.stack([syy, -sxy], 1), np.stack([-sxy, sxx], 1)], 1) / det[:, None, None]
        tensor = np.stack([np.stack([sxx, sxy], 1), np.stack([sxy, syy], 1)], 1).astype(np.float64)
        n = rows * columns
        centres = np.stack(np.meshgrid(margin + (np.arange(columns) + 0.5) * tw, margin + (np.arange(rows) + 0.5) * th), -1).reshape(n, 2)
        cached = (a, gx, gy, inverse.astype(np.float64), tensor, centres, tiles)
        if len(_TILE_CACHE) >= 4:
            del _TILE_CACHE[next(iter(_TILE_CACHE))]
        _TILE_CACHE[key] = cached
    _, gx, gy, inverse, tensor, centres, tiles = cached
    d = tiles((a - b).astype(np.float32, copy=False))
    # b(x) is a(x + s): a - b = -(ax, ay) . s, so the shift is -(structure tensor)^-1 (sum ax d, sum ay d).
    projections = np.stack([(gx * d).sum(axis=1), (gy * d).sum(axis=1)], 1).astype(np.float64)
    shifts = -(inverse @ projections[:, :, None])[:, :, 0]
    # The residual's sum of squares, without the residual (least squares: |d|^2 - s . projection, signs included).
    rss = np.maximum((d * d).sum(axis=1, dtype=np.float64) + (shifts * projections).sum(axis=1), 0.0)
    sigma2 = np.maximum(rss / max(1, d.shape[1] - 3), REG_NOISE_FLOOR ** 2)
    return shifts, tensor / sigma2[:, None, None], centres


_NORMALISED: dict[int, tuple] = {}


def _normalised(image, cache: bool = False) -> np.ndarray:
    """`image` less its local mean, over its local contrast (both Gaussian, REG_NORM_BLUR wide; #151): what register()
    compares. Light fields, gains and most tone changes leave it alone (a light blob or a white-balance change would
    otherwise move tiles); an edge stays where it is. With `cache`, kept for the same `image` object (a newer thumbnail is
    registered against the latest sample and the reference)."""
    import cv2
    if cache:
        hit = _NORMALISED.get(id(image))
        if hit is not None and hit[0] is image:
            return hit[1]
    image = image.astype(np.float32, copy=False)
    detail = image - cv2.GaussianBlur(image, (0, 0), REG_NORM_BLUR)
    result = (detail * (REG_NORM_SCALE / np.sqrt(cv2.GaussianBlur(detail * detail, (0, 0), REG_NORM_BLUR) + REG_NORM_FLOOR))).astype(np.float32)
    if cache:
        if len(_NORMALISED) >= 4:
            del _NORMALISED[next(iter(_NORMALISED))]
        _NORMALISED[id(image)] = (image, result)
    return result


def _rigid(params, origin) -> np.ndarray:
    """The affine matrix (cv2.warpAffine) of a rotation by params[2] radians about `origin`, then a shift params[:2]."""
    tx, ty, angle = params
    c, s = np.cos(angle), np.sin(angle)
    ox, oy = origin
    return np.float32([[c, -s, ox - c * ox + s * oy + tx], [s, c, oy - s * ox - c * oy + ty]])


def _significant(shifts, info, tolerance=REG_TOL, sigmas: float = REG_SIGMAS) -> np.ndarray:
    """Per tile: whether its shift is both over `tolerance` (one per tile or for all) and over `sigmas` of its own
    uncertainty (`info`: the inverse covariances)."""
    chi = shifts[:, 0] * (info[:, 0, 0] * shifts[:, 0] + 2 * info[:, 0, 1] * shifts[:, 1]) + info[:, 1, 1] * shifts[:, 1] ** 2
    return (np.hypot(shifts[:, 0], shifts[:, 1]) > tolerance) & (chi > sigmas ** 2)


def register(a, b, grid: tuple[int, int] = REG_GRID, scale: float = 1.0, strict: bool = False):
    """One small rigid warp (a shift and a rotation) that takes blurred thumbnail `b` onto a later one `a` (#151): the
    affine matrix for cv2.warpAffine of `b`, or STILL, UNEXPLAINED or MOVED (see there). Compared on _normalised()
    thumbnails, a translation per tile of `grid` (_tile_shifts()), and one warp fitted to them by their information.

    A still shaken or rotated by a virtual camera, or a printed photo held up, moves every tile by one warp; a person moves
    against a fixed background, so the tiles that see the background stay where they are while the person's move. Tiles
    whose shift is uncertain by more than REG_SE_EVIDENCE (a nearly flat wall, where JPEG blocks and noise, which do not move
    with the picture, pull the estimate) are left out. `scale`: the thumbnail's width relative to THUMB_WIDTH (the
    tolerances are in THUMB_WIDTH pixels). `strict`: any tile moved by REG_GATE or more is MOVED, warp or not (the central
    area while the rest of the picture moved: a warp of the centre alone is the candidate's own move)."""
    return _register(a, b, grid, scale, strict)[0]


def _register(a, b, grid: tuple[int, int], scale: float, strict: bool = False):
    """register(), and the largest move its warp leaves on the tiles it left out (0 when they agree, or without a warp)."""
    import cv2
    margin = max(2, round(REG_MARGIN * scale))
    a, b = _normalised(a, cache=True), _normalised(b)
    first = _tile_shifts(a, b, grid, margin)
    if first is None:
        return STILL, 0.0
    shifts, info, centres = first  # in pixels of this thumbnail: / scale for THUMB_WIDTH pixels
    # The largest standard error of a tile's shift: 1 / sqrt(the smallest eigenvalue of its information).
    trace, det = info[:, 0, 0] + info[:, 1, 1], info[:, 0, 0] * info[:, 1, 1] - info[:, 0, 1] ** 2
    weakest = 0.5 * (trace - np.sqrt(np.maximum(trace * trace - 4 * det, 0.0)))
    sound = weakest > (REG_SE_EVIDENCE * scale) ** -2
    moved = _significant(shifts / scale, info * scale ** 2) & sound
    if not moved.any():
        return STILL, 0.0
    if strict and float(np.hypot(shifts[moved, 0], shifts[moved, 1]).max()) / scale >= REG_GATE:
        return MOVED, 0.0
    # Something moved. A warp needs tiles that can pin it down (texture, and little change besides the move).
    if (weakest > (REG_SE_MAX * scale) ** -2).sum() < REG_MIN_TILES:
        return UNEXPLAINED, 0.0
    height, width = a.shape[:2]
    origin = ((width - 1) / 2, (height - 1) / 2)
    x, y = centres[:, 0] - origin[0], centres[:, 1] - origin[1]
    jac = np.zeros((len(x), 2, 3))
    jac[:, 0, 0] = jac[:, 1, 1] = 1.0
    jac[:, 0, 2], jac[:, 1, 2] = -y, x
    jt = jac.transpose(0, 2, 1)

    def leftover(shifts, info, params, relative=REG_REL):
        # What the warp leaves: within REG_TOL plus REG_REL of the tile's own predicted shift (resampling the warped
        # thumbnail leaves a little in proportion). A person moving against a fixed background leaves about the whole warp
        # on the tiles that see the background, or the whole move on their own. Returns the tiles left moving (all of
        # them, the weak ones too) and the largest move left among the others.
        predicted = np.hypot(params[0] - params[2] * y, params[1] + params[2] * x) / scale
        left = _significant(shifts / scale, info * scale ** 2, REG_TOL + relative * predicted)
        return left, float(np.hypot(shifts[left & sound, 0], shifts[left & sound, 1]).max()) / scale if (left & sound).any() else 0.0

    weights = info * sound[:, None, None]
    params = np.zeros(3)
    for n in range(REG_ITERATIONS):
        # The rigid fit, weighted by each tile's information: tile i moves by (tx - angle * y_i, ty + angle * x_i).
        weighted = jt @ weights
        step = np.linalg.solve((weighted @ jac).sum(axis=0) + np.eye(3) * 1e-9, (weighted @ shifts[:, :, None]).sum(axis=0))[:, 0]
        if n == 0 and float(np.abs(shifts[sound]).max()) < 0.5 * scale and leftover(shifts - (jac @ step[:, None])[:, :, 0], info,
                                                                                     step, 2 * REG_REL)[1] >= REG_GATE:
            # The first fit already leaves too much (#152 F1: no warp needed to tell). Only for moves of under half a pixel,
            # which one step measures well (a corner of a still rotated by 1 degree moves about a pixel).
            return MOVED, 0.0
        params = params + step
        if np.hypot(params[0], params[1]) > 2 * REG_MAX_SHIFT * scale or abs(params[2]) > 2 * np.radians(REG_MAX_ROTATION):
            return MOVED, 0.0
        matrix = _rigid(params, origin)
        shifts, info, _ = _tile_shifts(a, cv2.warpAffine(b, matrix, (width, height), flags=cv2.INTER_LINEAR,
                                                         borderMode=cv2.BORDER_REPLICATE), grid, margin)
        weights = info * sound[:, None, None]
        left, worst = leftover(shifts, info, params)
        if worst >= 2 * REG_GATE:
            return MOVED, 0.0  # far from any one warp: further steps will not explain it
        if np.hypot(step[0], step[1]) < 0.01 * scale and abs(step[2]) < 1e-4:
            break
    if np.hypot(params[0], params[1]) > REG_MAX_SHIFT * scale or abs(params[2]) > np.radians(REG_MAX_ROTATION):
        return MOVED, 0.0  # the whole picture moved by more than a shake: change
    if not (left & sound).any():
        # The weak tiles' estimates are pulled toward zero (noise in their derivatives), so they need only REG_SIGMAS_WEAK.
        predicted = np.hypot(params[0] - params[2] * y, params[1] + params[2] * x) / scale
        weak = _significant(shifts / scale, info * scale ** 2, REG_TOL + REG_REL * predicted, REG_SIGMAS_WEAK) & ~sound
        return matrix, float(np.hypot(shifts[weak, 0], shifts[weak, 1]).max()) / scale if weak.any() else 0.0
    return (MOVED if worst >= REG_GATE else UNEXPLAINED), 0.0


def _crop(image, margin: int) -> np.ndarray:
    return image[margin:image.shape[0] - margin, margin:image.shape[1] - margin]


def tone_fit(a, b) -> np.ndarray:
    """`b` through the global tone curve (cubic) that best maps it onto `a`, fitted on every PHOTO_STEP-th pixel's values:
    a cheap first look at whether tone explains a difference (#152 F1, judge())."""
    s = (slice(None, None, PHOTO_STEP), slice(None, None, PHOTO_STEP))
    t = (b[s].astype(np.float64) * (1 / 128.0) - 1.0).ravel()
    basis = np.stack([np.ones_like(t), t, t * t, t * t * t], 1)
    try:
        c = np.linalg.solve(basis.T @ basis + 1e-9 * np.eye(4), basis.T @ a[s].astype(np.float64).ravel()).astype(np.float32)
    except np.linalg.LinAlgError:
        return b
    tone = b * np.float32(1 / 128.0) - np.float32(1.0)
    return c[0] + tone * (c[1] + tone * (c[2] + tone * c[3]))


def _tone_explains(a, b, part, gate: float) -> bool:
    """Whether a tone or light change could still explain the difference of `part` (whole or centre) between `a` and `b`
    (#152 F1): after the cheap tone_fit() less than `gate` of it changed, or the rest is so large it is light (a light field
    or a gradient the tone curve cannot follow: the photometric match must decide)."""
    fraction = changed_fraction(part(a), part(b))
    return fraction < gate or fraction >= 1.0


def judge(a, b, block: int = PHOTO_BLOCK, needed: tuple[bool, bool] = (True, True),
          gate: bool = True) -> tuple[bool, bool, np.ndarray | None]:
    """Whether blurred thumbnail `a` is static against an earlier one `b`, as a whole and in its centre, once `b` is
    registered to it (#151, register(): warped when one small rigid warp explains every tile) and matched to it
    photometrically (#148); and the matched (or warped) `b` (None when neither was needed). `needed` (whole, centre): a
    part not needed is reported not static without being judged (#152 F1: the caller already knows its answer).

    Tiles that moved against each other by more than REG_GATE are change: neither a warp nor the photometric match is
    tried (a person moving against a fixed background). For the centre (#136: a still face with an animated patch
    elsewhere) the centre's own tiles then decide. Without `gate` (the canonical path, #143: rare on an honest camera, and
    its small, heavily blurred thumbnails make tone and light changes look like moves) nothing is ruled out before the
    photometric match."""
    import cv2
    whole = needed[0] and static(a, b)
    middle = None  # judged when needed (#152 F1: not when the centre's own tiles moved)
    if whole or not needed[0]:
        middle = needed[1] and static(centre(a), centre(b))
        if middle == needed[1]:
            return whole, middle, None
    scale = a.shape[1] / THUMB_WIDTH
    verdict, disagree = _register(a, b, REG_GRID, scale)
    kind = verdict if isinstance(verdict, str) else "warp"
    if not gate and kind == MOVED:
        kind = UNEXPLAINED
    centre_moved = False
    if kind == MOVED or (kind == UNEXPLAINED and gate):
        # The centre's own tiles decide whether the candidate moved there (#136: a still face with an animated patch
        # elsewhere; #151 item 4: a head moving a pixel on a plain wall is not matched away).
        if needed[1] and middle is None:
            inside = register(centre(a), centre(b), REG_CENTRE_GRID, scale, strict=True)
            centre_moved = isinstance(inside, str) and inside == MOVED
    if middle is None:
        middle = needed[1] and not centre_moved and static(centre(a), centre(b))
    whole_open = needed[0] and not whole and kind != MOVED
    middle_open = needed[1] and not middle and not centre_moved
    earlier, margin = b, 0
    if kind == "warp":
        height, width = b.shape[:2]
        earlier = cv2.warpAffine(b, verdict, (width, height), flags=cv2.INTER_LINEAR, borderMode=cv2.BORDER_REPLICATE)
        margin = max(2, round(REG_MARGIN * scale))  # the warp's border is not compared
        if whole_open and static(_crop(a, margin), _crop(earlier, margin)):
            whole, whole_open = True, False
        if middle_open and not disagree and static(centre(a), centre(earlier)):
            middle, middle_open = True, False
    if gate and (kind == UNEXPLAINED or (kind == MOVED and middle_open)):
        # Moved a little in a way no warp explains: the photometric match decides, unless even the global tone curve leaves
        # far more change than any tone or colour change does (#152 F1: a person moving a pixel or so).
        toned = tone_fit(a, b)
        whole_open = whole_open and _tone_explains(a, toned, lambda v: v, PHOTO_GATE)
        middle_open = middle_open and _tone_explains(a, toned, centre, PHOTO_GATE_CENTRE)
    # The centre is warped only when the weak tiles agree too (#151 item 4: on a nearly flat wall the person's own tiles are
    # all that can tell, and a head moving a pixel must not be warped away); otherwise it is judged as it came.
    unwarped = kind == "warp" and middle_open and disagree > 0
    if unwarped and gate:
        # The centre's own tiles moved: the candidate's own move; otherwise the tone gate and the match decide.
        inside = register(centre(a), centre(b), REG_CENTRE_GRID, scale, strict=True)
        middle_open = not (isinstance(inside, str) and inside == MOVED) and _tone_explains(a, tone_fit(a, b), centre, PHOTO_GATE_CENTRE)
    if not (whole_open or middle_open):
        return whole, middle, None if earlier is b else earlier
    matched = photometric_match(a, earlier, block) if whole_open or not unwarped else None
    if whole_open:
        whole = static(_crop(a, margin), _crop(matched, margin), True)
    if middle_open:
        plain = photometric_match(a, b, block) if unwarped else matched
        middle = static(centre(a), centre(plain), True)
        matched = plain if matched is None else matched
    return whole, middle, matched


def centre(blurred) -> np.ndarray:
    """The central area of a blurred thumbnail (LOOP_REGION), where the candidate sits."""
    height, width = blurred.shape[:2]
    x0, x1, y0, y1 = LOOP_REGION
    return blurred[int(y0 * height):max(int(y1 * height), int(y0 * height) + 1), int(x0 * width):max(int(x1 * width), int(x0 * width) + 1)]


def loop_area(blurred) -> np.ndarray:
    """The central area of a blurred thumbnail, reduced to LOOP_SIZE, without its brightness, in units of LOOP_GREY."""
    import cv2
    small = cv2.resize(centre(blurred), LOOP_SIZE, interpolation=cv2.INTER_AREA).astype(np.float32)
    # Brightness removed (the median); a fixed scale, so a change in one part never rescales the others.
    return (small - float(np.median(small))) / LOOP_GREY


def flat_area(blurred) -> np.ndarray:
    """loop_area() without each row's brightness (#139): relative to each row's median, in grey levels of the area's
    median. Rolling light bands (a light flickering at 100/120 Hz against the camera's frame rate) scale whole rows,
    and their phase repeats every few seconds; here they barely change anything."""
    import cv2
    small = cv2.resize(centre(blurred), LOOP_SIZE, interpolation=cv2.INTER_AREA).astype(np.float32)
    rows = np.maximum(np.median(small, axis=1, keepdims=True), LOOP_ROW_FLOOR)
    return (small / rows - 1.0) * (max(float(np.median(small)), LOOP_ROW_FLOOR) / LOOP_GREY)


def block_distance(a: np.ndarray, b: np.ndarray) -> np.ndarray:
    """Mean absolute difference per block between loop areas: a (..., h, w) against b (..., h, w), broadcast."""
    columns, rows = LOOP_BLOCKS
    d = np.abs(a - b)
    h, w = d.shape[-2:]
    d = d[..., : h - h % rows, : w - w % columns]
    d = d.reshape(d.shape[:-2] + (rows, (h - h % rows) // rows, columns, (w - w % columns) // columns))
    return d.mean(axis=(-3, -1)).reshape(d.shape[:-4] + (rows * columns,))


def pose(middle) -> np.ndarray:
    """The candidate's pose (#138): the central area reduced to POSE_SIZE and blurred wide, without its brightness. The
    wide blur keeps any one motion (a shift, a change of scale, or both in step) close to a straight line through
    these vectors, so one motion is one principal component, whatever its kind."""
    import cv2
    small = cv2.GaussianBlur(cv2.resize(middle, POSE_SIZE, interpolation=cv2.INTER_AREA).astype(np.float32), (0, 0), POSE_BLUR)
    return (small - float(small.mean())).ravel().astype(np.float32)


class _Shape(NamedTuple):
    """The frozen check's comparison state for one thumbnail shape (#140)."""
    at: int
    #: The latest sample of this shape: its blurred nearest-pixel thumbnail (for the low-contrast skip) and its blurred
    #: frozen_thumbnail() (compared).
    blurred: np.ndarray
    averaged: np.ndarray
    #: References: [(at, blurred frozen_thumbnail() as float16)], REF_SPACING_MS apart.
    references: list[tuple[int, np.ndarray]]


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
        #: The latest sample (any shape; blurred on the laptop camera), and when it arrived.
        self.previous = None
        self.previous_at = 0
        #: On the laptop camera, the latest sample's area-averaged canonical thumbnail (#143) and its frame's width (#149).
        self.previous_canonical = None
        self.previous_width = 0
        #: The canonical path's latest noise levels, scaled (#149): at most CANONICAL_NOISE_SAMPLES.
        self.canonical_noise: list[float] = []
        #: The frozen check's comparison state per frame resolution (#140, #143), the most recent last, at most
        #: FROZEN_SHAPES of them.
        self.shapes: dict[tuple[int, ...], _Shape] = {}
        #: History for the loop check: [(at, loop area as float16, (times, block distances) to the samples a
        #: possible lag earlier)]: each distance is computed once, when the sample arrives.
        self.areas: list[tuple[int, np.ndarray, tuple[np.ndarray, np.ndarray]]] = []
        #: The same samples' flat_area() (#139), for the motion test: [(at, area as float16)].
        self.flats: list[tuple[int, np.ndarray]] = []
        #: The moving blocks and their usual change, while a loop is being followed.
        self.loop_blocks: np.ndarray | None = None
        self.loop_scale = 0.0
        #: The longest gap between samples since the check started over (a sampling shortfall, #134).
        self.max_gap = 0
        #: Since when the content has been static / dark (ms), while it lasts.
        self.unchanged_since: int | None = None
        #: Since when the central area alone has been static (#136: a still face with an animated corner).
        self.centre_since: int | None = None
        #: The candidate's pose over the loop history (#136, #138): [(at, pose(central area))].
        self.poses: list[tuple[int, np.ndarray]] = []
        self.dark_since: int | None = None
        #: Since when a loop has been found (a sample or two without it are tolerated), and the misses in a row.
        self.loop_since: int | None = None
        self.loop_lag: int | None = None
        self.loop_misses = 0
        #: Whether the loop being followed matched closely (not only better than its shorter lags, #139) at least once.
        self.loop_close = False
        self._dips: set[int] = set()

    @staticmethod
    def _reference(state: _Shape, at: int):
        for ref_at, ref in reversed(state.references):
            if REF_MIN_MS <= at - ref_at <= REF_MAX_MS:
                return ref
        return None

    def axis_ratio(self) -> float:
        """How far the candidate's motion over the loop history strays from one component (#136, #138): the second
        principal component of their poses as a share of the first. Near 0 when one thing moves them (rocking from
        side to side, leaning in and out, or both in step), 1 while unknown. Samples far from the usual pose (a
        frame or two of something else spliced into a replay) are left out."""
        if len(self.poses) < LOOP_MIN_SAMPLES:
            return 1.0
        poses = np.stack([p for _, p in self.poses]).astype(np.float64)
        distance = np.sqrt(((poses - np.median(poses, axis=0)) ** 2).mean(axis=1))
        poses = poses[distance <= POSE_OUTLIER * float(np.quantile(distance, 0.75)) + 1e-6]
        if len(poses) < LOOP_MIN_SAMPLES:
            return 1.0
        spread = np.linalg.svd(poses - poses.mean(axis=0), compute_uv=False)
        return float(spread[1] / spread[0]) if spread[0] > 1e-6 else 1.0

    def _loop_lags(self, at: int, need_motion: bool = True) -> list[int]:
        """Lags (ms) at which the last LOOP_WINDOW_MS repeats what came before, while the person moves.

        Compared on the central area only (#134), block by block: the blocks that move (their median change
        between consecutive samples at least LOOP_BLOCK_MOTION) must be at least LOOP_MOVING_SHARE of the
        area, and a sample matches the one a lag earlier when those blocks differ by at most LOOP_RATIO of
        their usual change. A replay through noise, JPEG, VP8 or a shift of a pixel or two matches far
        closer than that; a person's poses never recur that closely sample after sample at one lag."""
        if len(self.areas) < LOOP_MIN_SAMPLES + 1:
            return []
        count = max(LOOP_MIN_SAMPLES, sum(1 for t, _, _ in self.areas if t > at - LOOP_WINDOW_MS))
        window = self.areas[-count:]
        if window[0][0] - self.areas[0][0] < LOOP_MIN_LAG_MS:
            return []
        recent = np.stack([a for _, a, _ in self.areas[-count - 1:]]).astype(np.float32)
        change = np.median(block_distance(recent[1:], recent[:-1]), axis=0)
        if need_motion or self.loop_blocks is None:
            # A block moves when it changes with and without each row's brightness (#139): rolling light bands over a
            # still candidate change whole rows, and repeat.
            flat = np.stack([a for _, a in self.flats[-count - 1:]]).astype(np.float32)
            blocks = (change >= LOOP_BLOCK_MOTION) & (np.median(block_distance(flat[1:], flat[:-1]), axis=0) >= LOOP_BLOCK_MOTION)
            columns = LOOP_BLOCKS[0]
            if blocks.sum() < LOOP_MOVING_SHARE * blocks.size or blocks[columns // 2::columns].sum() < LOOP_CENTRE_MOVING:
                return []  # the candidate does not move: the frozen check's case
            scale = float(change[blocks].mean())
        else:
            # Following a loop: a pause in the clip keeps it, but the candidate gone still ends it (a still
            # person matches themselves at any lag).
            blocks, scale = self.loop_blocks, self.loop_scale
            if float(change[blocks].mean()) < LOOP_KEEP_MOTION * scale:
                return []
        self._found = (blocks, scale)
        # score[i, j]: sample i of the window against the j-th sample a possible lag before it, in units of
        # the usual change; lag_of[i, j]: how long before (padding: never near a lag).
        width = max(len(cached[0]) for _, _, cached in window)
        score = np.full((len(window), max(width, 1)), np.inf, np.float32)
        lag_of = np.full(score.shape, -(10 ** 9), np.int64)
        for i, (t, _, (times, distances)) in enumerate(window):
            if len(times):
                score[i, :len(times)] = distances[:, blocks].mean(axis=1) / max(scale, 1e-6)
                lag_of[i, :len(times)] = t - times
        # needed[lag]: the ratio LOOP_MATCH_SHARE of the window's samples meet at that lag (the k-th closest match).
        k = int(np.ceil(LOOP_MATCH_SHARE * len(window))) - 1
        needed: dict[int, float] = {}
        for lag in range(LOOP_MIN_LAG_MS, LOOP_MAX_LAG_MS + 1, LOOP_LAG_STEP_MS):
            if window[0][0] - lag < self.areas[0][0] - LOOP_TOLERANCE_MS:
                break  # not enough history for this lag
            near = np.abs(lag_of - lag) <= LOOP_TOLERANCE_MS
            needed[lag] = float(np.partition(np.where(near, score, np.inf).min(axis=1), k)[k])
        if self.axis_ratio() >= LOOP_AXIS_RATIO:
            return [lag for lag, value in needed.items() if value <= LOOP_RATIO]
        # One periodic motion along one axis (#136, rocking) recurs closely at its period: a near-exact match, or (#139)
        # a lag that matches clearly better than every shorter lag at which the motion also recurs. A replay repeats
        # everything at the clip's length, its sway, breathing and blinks too; a person rocking repeats only the rocking,
        # no better at any one multiple of its period than at the first.
        lags = []
        for lag, value in needed.items():
            if value <= LOOP_RATIO_ONE_AXIS:
                lags.append(lag)
            elif value <= LOOP_RATIO:
                shorter = [v for l, v in needed.items() if l <= lag - LOOP_DIP_GAP_MS and v <= LOOP_RATIO]
                if shorter and value <= LOOP_DIP * min(shorter):
                    lags.append(lag)
                    self._dips.add(lag)
        return lags

    def observe(self, at: int, frame, authorized: bool) -> list[Finding]:
        """One sampled frame. Only time in the exam counts; leaving it closes an open episode."""
        if not authorized:
            return self.close(at)
        thumb = thumbnail(frame)
        if thumb is None:
            return []
        if self.previous is not None and at - self.previous_at > GAP_RESET_MS:
            # A long gap (the track gone a while): nothing from before it counts.
            ended = self.close(at)
            if ended:
                return ended
        if self.previous is not None:
            self.max_gap = max(self.max_gap, at - self.previous_at)
        dark = float(thumb.mean()) < DARK_MEAN and float(thumb.std()) < DARK_STD
        self.dark_since = (self.dark_since if self.dark_since is not None else at) if dark else None
        looped = False
        if self.motion:
            blurred = smooth(thumb)
            small = frozen_thumbnail(frame)
            averaged, canonical = smooth(small), canonical_thumbnail(small)
            canonical_near = canonical_thumbnail(thumb, nearest=True)
            # Each shape is compared with its own latest sample, whatever its age (#139, #140, #143: a camera sending one
            # frame every 13 s; gaps over GAP_RESET_MS start over), and with its reference from 5-10 s earlier:
            # thumbnails of two resolutions cannot be compared pixel by pixel, and a still alternating between shapes is
            # still a still. The times (frozen, dark, the loop) carry on across a switch. Keyed by the frame's resolution,
            # not the thumbnail's (#143): 640x480 and 160x120 frames give thumbnails of one shape, resampled differently.
            state = self.shapes.pop(frame.shape[:2], None)
            comparisons, central = [], []
            reference = None if state is None else self._reference(state, at)
            skip = False
            for n, earlier in enumerate((None if state is None else state.averaged, None if reference is None else reference.astype(np.float32))):
                if earlier is not None:
                    # Matched photometrically first (#148): a change of exposure, gamma, white balance or light alone is static.
                    # The central area alone (#136): an animated patch elsewhere must not hide a still face.
                    # Only what can still change the outcome is judged (#152 F1): once one comparison changed, all() is False.
                    needed = (all(comparisons), all(central))
                    if not any(needed) and not (n == 0 and dim_and_flat(blurred)):
                        continue
                    whole, middle, matched = judge(averaged, earlier, needed=needed)
                    comparisons.append(whole)
                    central.append(middle)
                    if n == 0 and dim_and_flat(blurred):
                        # The low-contrast skip (#138, #139) is tuned on the nearest-pixel thumbnail's noise; the photometric
                        # change found on the averaged thumbnails is taken out of it first, so jitter is no noise.
                        before = state.blurred if matched is None else state.blurred + (matched - earlier)
                        skip = low_contrast(blurred, before)
            if skip:
                # Too little contrast for the noise (#138, a dark room): a person's small movements drown in it, so
                # "nothing changed" means nothing. Not judged; the dark check and the quality signals cover it.
                comparisons, central = [False], [False]
            if state is None and self.previous_canonical is not None:
                # A shape with no state (new, or evicted: a still cycling through more shapes than FROZEN_SHAPES, #143) is
                # compared with the previous sample on the canonical thumbnail. Static there carries the frozen time on or
                # starts it; a change there is not judged: resampling to a small size (nearest-pixel, bilinear) leaves
                # differences in a still that no blur removes, and a change of resolution alone is no movement. Only a
                # comparison of the same shape resets the time, and an honest camera, which changes resolution now and
                # then, has one on nearly every sample.
                whole, middle, matched = judge(canonical, self.previous_canonical, CANONICAL_PHOTO_BLOCK, gate=False)
                # The low-contrast skip (#149): its noise from the area-averaged canonicals (scaled to the nearest-pixel
                # thumbnail's), where a grainy or finely patterned still does not alias into noise; the largest of the
                # last CANONICAL_NOISE_SAMPLES (it varies with the pair of sizes, and a dark noisy room must be skipped on
                # every sample). Skipped means not judged at all here, never a reset.
                scale = CANONICAL_NOISE_SCALE * max(1.0, (frame.shape[1] + self.previous_width) / 2 / THUMB_WIDTH)
                noise = scale * noise_level(canonical, self.previous_canonical if matched is None else matched)
                self.canonical_noise = (self.canonical_noise + [noise])[-CANONICAL_NOISE_SAMPLES:]
                if dim_and_flat(canonical_near) and low_contrast(canonical_near, None, max(self.canonical_noise)):
                    whole = middle = False
                if whole:
                    comparisons = [True]
                if middle:
                    central = [True]
            if comparisons and all(comparisons):
                self.unchanged_since = self.unchanged_since if self.unchanged_since is not None else self.previous_at
            elif comparisons:
                self.unchanged_since = None
            if central and all(central):
                self.centre_since = self.centre_since if self.centre_since is not None else self.previous_at
            elif central:
                self.centre_since = None
            references = [] if state is None else state.references
            if not references or at - references[-1][0] >= REF_SPACING_MS:
                references.append((at, averaged.astype(np.float16)))
            references = [(t, r) for t, r in references if at - t <= REF_MAX_MS + REF_SPACING_MS]
            self.shapes[frame.shape[:2]] = _Shape(at, blurred, averaged, references)
            while len(self.shapes) > FROZEN_SHAPES:
                del self.shapes[next(iter(self.shapes))]
            area = loop_area(blurred)
            earlier = [(t, a) for t, a, _ in self.areas if LOOP_MIN_LAG_MS - LOOP_TOLERANCE_MS <= at - t <= LOOP_MAX_LAG_MS + LOOP_TOLERANCE_MS]
            if earlier:
                cached = (np.array([t for t, _ in earlier], np.int64),
                          block_distance(area[None], np.stack([a for _, a in earlier]).astype(np.float32)).astype(np.float32))
            else:
                cached = (np.zeros(0, np.int64), np.zeros((0, LOOP_BLOCKS[0] * LOOP_BLOCKS[1]), np.float32))
            self.areas.append((at, area.astype(np.float16), cached))
            self.flats.append((at, flat_area(blurred).astype(np.float16)))
            self.poses.append((at, pose(centre(blurred))))
            self.poses = [p for p in self.poses if at - p[0] <= LOOP_HISTORY_MS]
            self.areas = [entry for entry in self.areas if at - entry[0] <= LOOP_HISTORY_MS]
            self.flats = self.flats[-len(self.areas):]
            # A loop keeps one period: matches at a lag that wanders are poses that happen to recur.
            self._found, self._dips = None, set()
            lags = self._loop_lags(at, need_motion=self.loop_since is None)  # motion to find a loop, not to keep it
            same = [lag for lag in lags if self.loop_lag is not None and abs(lag - self.loop_lag) <= LOOP_TOLERANCE_MS]
            if same:
                self.loop_misses = 0
                self.loop_close = self.loop_close or any(lag not in self._dips for lag in same)
            elif lags and self.loop_since is None:
                self.loop_since, self.loop_lag, self.loop_misses = at, lags[0], 0
                self.loop_blocks, self.loop_scale = self._found
                self.loop_close = lags[0] not in self._dips
            elif self.loop_since is not None:
                self.loop_misses += 1
                if self.loop_misses > LOOP_MISSES:
                    self.loop_since = self.loop_lag = self.loop_blocks = None
            # A loop found only on a lag that matches better than the shorter ones (#139) must hold for longer.
            confirm = LOOP_CONFIRM_MS if self.loop_close else LOOP_DIP_CONFIRM_MS
            looped = self.loop_since is not None and at - self.loop_since >= confirm
            self.previous = blurred
            self.previous_canonical, self.previous_width = canonical, frame.shape[1]
        else:
            self.previous = thumb
        self.previous_at = at
        frozen = self.unchanged_since is not None and at - self.unchanged_since >= FROZEN_MS
        frozen_centre = self.centre_since is not None and at - self.centre_since >= FROZEN_MS
        dark_long = self.dark_since is not None and at - self.dark_since >= DARK_MS
        if self.episode.open:
            # Ends at the first sample that is neither dark, static nor part of a loop.
            if self.dark_since is None and self.unchanged_since is None and self.centre_since is None and not looped:
                return [self.episode.end(at, self._evidence(self.episode.started_at, at))]
            return []
        if dark_long:
            return [self._start(self.dark_since, at, details={"reason": "dark"})]
        if frozen:
            return [self._start(self.unchanged_since, at, details={"reason": "frozen"})]
        if frozen_centre:
            return [self._start(self.centre_since, at, details={"reason": "frozen", "region": "centre"})]
        if looped:
            return [self._start(max(self.areas[0][0], self.loop_since - LOOP_WINDOW_MS), at, details={"reason": "looped"})]
        return []

    def _start(self, since: int, at: int, details: dict) -> Finding:
        if self.max_gap > SPARSE_MS:
            # Judged on sparse samples (#134): a quality signal.
            details = {**details, "sample_gap_ms": self.max_gap}
        return self.episode.start(since, 0.8, self._evidence(since, at), details=details)

    def close(self, at: int) -> list[Finding]:
        """End an open episode and start over (#128: no dark or frozen time carries over a pause)."""
        self._reset()
        if not self.episode.open:
            return []
        return [self.episode.end(at, self._evidence(self.episode.started_at, at))]
