"""Speech heard while the candidate's lips stay still: SPEECH_NOT_CANDIDATE (master ai/lip_reading.py
and ai/confidence_engine.py's "external voice" rule).

``SpeechTimeline`` keeps, per session, when the laptop microphone's voice activity detector
(vad.py) heard speech: runs of 30 ms speech frames, merged across gaps under MERGE_GAP_MS. The
microphone's SpeechMonitor feeds it; the laptop camera reads it.

``LipSyncMonitor`` takes the mouth opening (facemesh.mouth_opening: inner-lip gap over mouth
width) of each laptop-camera sample that has a frontal face, from Tier 0 (about 1 fps) and from
Tier 1 (which an open SPEECH_DETECTED episode triggers, so speech brings closer samples). Master
used the spread of that measure over a window (``np.var(mar_history) > 0.002``); speech opens and
closes the lips several times a second, so samples taken at random moments of real speech spread
over a wide range, while a still mouth stays within a few hundredths.

At each sample it looks back WINDOW_MS:

* at least SPEECH_MIN_MS of speech in the window,
* at least MIN_SAMPLES mouth samples taken while speech was heard (within SPEECH_SLACK_MS of a run),
* their spread (max - min) under STILL_RANGE.

Then someone the camera does not show is talking, or audio is playing: SPEECH_NOT_CANDIDATE opens,
dated from the first speech in the window. It ends when the lips are seen moving with the speech
(the last MIN_SAMPLES speech samples spread at least MOVING_RANGE), when no speech is heard for
END_SILENCE_MS (ending at the last speech), or when no frontal face is seen for FACE_LOST_MS. An
episode longer than MAX_EPISODE_MS is closed and must re-qualify. Without a microphone timeline,
or without a face, nothing is judged. The opposite case (lips moving, no sound: whispering into a
muted microphone) is not flagged: master had no such rule, and chewing or mouthing words while
reading cannot be told from it.
"""

from __future__ import annotations

import threading
from collections import deque
from typing import NamedTuple

from ai_worker.findings import SPEECH_NOT_CANDIDATE, Episode, Evidence, Finding

DETECTOR = "lip_sync"
#: Speech frames closer than this are one run.
MERGE_GAP_MS = 300
#: Runs are kept this long.
KEEP_MS = 120_000
WINDOW_MS = 10_000
SPEECH_MIN_MS = 3_000
#: A mouth sample counts as "during speech" within this of a speech run (camera and microphone clocks differ a little).
SPEECH_SLACK_MS = 250
MIN_SAMPLES = 5
#: Mouth-opening spread under which the lips are still, and at or over which they are moving.
STILL_RANGE = 0.05
MOVING_RANGE = 0.08
END_SILENCE_MS = 3_000
FACE_LOST_MS = 5_000
MAX_EPISODE_MS = 300_000
#: A face turned further than this (degrees of head yaw) has no reliable mouth reading.
MAX_YAW_DEG = 35.0


class SpeechTimeline:
    """When one session's laptop microphone heard speech. Thread-safe: the microphone writes, the camera reads."""

    def __init__(self, track_sid: str = "", stream: str = "laptop:microphone") -> None:
        self.track_sid = track_sid
        self.stream = stream
        self.runs: deque[list[int]] = deque()
        self._lock = threading.Lock()

    def speech(self, at: int, ms: int) -> None:
        """A speech frame at `at` lasting `ms`."""
        end = at + ms
        with self._lock:
            if self.runs and at - self.runs[-1][1] <= MERGE_GAP_MS and at >= self.runs[-1][0]:
                self.runs[-1][1] = max(self.runs[-1][1], end)
            else:
                self.runs.append([at, end])
            while self.runs and end - self.runs[0][1] > KEEP_MS:
                self.runs.popleft()

    def _snapshot(self) -> list[tuple[int, int]]:
        with self._lock:
            return [(a, b) for a, b in self.runs]

    def speech_ms(self, lo: int, hi: int) -> int:
        return sum(max(0, min(b, hi) - max(a, lo)) for a, b in self._snapshot())

    def first_in(self, lo: int, hi: int) -> int | None:
        starts = [max(a, lo) for a, b in self._snapshot() if b > lo and a < hi]
        return min(starts) if starts else None

    def last_speech(self) -> int | None:
        runs = self._snapshot()
        return runs[-1][1] if runs else None

    def during(self, at: int, slack: int = SPEECH_SLACK_MS) -> bool:
        return any(a - slack <= at <= b + slack for a, b in self._snapshot())


class MouthSample(NamedTuple):
    at: int
    opening: float


class LipSyncMonitor:
    """SPEECH_NOT_CANDIDATE for one session's laptop camera, against its microphone's timeline."""

    def __init__(self, session_id: str, track_sid: str = "", stream: str = "laptop:camera", version: str | None = None) -> None:
        self.track_sid = track_sid
        self.stream = stream
        self.episode = Episode(session_id, SPEECH_NOT_CANDIDATE, DETECTOR, version)
        self.samples: deque[MouthSample] = deque()
        self.last_face = 0
        self.last_at = 0

    def _evidence(self, timeline: SpeechTimeline | None, start: int, end: int) -> list[Evidence]:
        out = [Evidence(self.track_sid, self.stream, start, end)] if self.track_sid else []
        if timeline is not None and timeline.track_sid:
            out.append(Evidence(timeline.track_sid, timeline.stream, start, end))
        return out

    def observe(self, at: int, opening: float | None, timeline: SpeechTimeline | None) -> list[Finding]:
        """One camera sample: the mouth opening of a frontal face, or None (no face, turned away, no reading)."""
        out: list[Finding] = []
        if at < self.last_at:
            return out
        self.last_at = at
        if opening is not None:
            self.last_face = at
            self.samples.append(MouthSample(at, float(opening)))
        while self.samples and at - self.samples[0].at > WINDOW_MS:
            self.samples.popleft()
        if timeline is None:
            return out + self.close(at)
        if self.episode.open:
            last_speech = timeline.last_speech() or self.episode.started_at
            if at - last_speech >= END_SILENCE_MS:
                return out + self._end(timeline, max(self.episode.started_at, last_speech))
            if self.last_face and at - self.last_face >= FACE_LOST_MS:
                return out + self._end(timeline, self.last_face)
            speaking = [s for s in self.samples if timeline.during(s.at)][-MIN_SAMPLES:]
            if len(speaking) >= MIN_SAMPLES and _spread(speaking) >= MOVING_RANGE:
                return out + self._end(timeline, speaking[0].at)
            if at - self.episode.started_at >= MAX_EPISODE_MS:
                return out + self._end(timeline, at)
            return out
        if opening is None:
            return out
        lo = at - WINDOW_MS
        heard = timeline.speech_ms(lo, at + SPEECH_SLACK_MS)
        speaking = [s for s in self.samples if timeline.during(s.at)]
        if heard < SPEECH_MIN_MS or len(speaking) < MIN_SAMPLES or _spread(speaking) >= STILL_RANGE:
            return out
        start = timeline.first_in(lo, at) or speaking[0].at
        confidence = min(0.85, 0.5 + 0.05 * (len(speaking) - MIN_SAMPLES) + 0.1 * min(heard, WINDOW_MS) / WINDOW_MS)
        out.append(self.episode.start(start, confidence, self._evidence(timeline, start, at),
                                      details={"samples": len(speaking), "speech_ms": int(heard)}))
        return out

    def _end(self, timeline: SpeechTimeline | None, at: int) -> list[Finding]:
        finding = self.episode.end(at, self._evidence(timeline, self.episode.started_at, at))
        self.samples.clear()
        return [finding]

    def close(self, at: int, timeline: SpeechTimeline | None = None) -> list[Finding]:
        out = self._end(timeline, min(at, self.last_at or at)) if self.episode.open else []
        self.samples.clear()
        return out


def _spread(samples) -> float:
    values = [s.opening for s in samples]
    return max(values) - min(values) if values else 0.0
