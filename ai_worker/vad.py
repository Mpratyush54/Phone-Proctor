"""Voice activity on microphone tracks (Tier 0), only where the exam policy allows microphones.

Energy plus zero-crossing VAD over 30 ms frames: a frame is speech-like when its energy is
well above an adaptive noise floor and its zero-crossing rate is below that of broadband
noise. SPEECH_DETECTED opens after 10 of the last 15 frames (about 0.3 s) and closes after
0.9 s without speech, with real start and end times.

``VoiceSampler`` runs the same frame classifier for the pre-exam ``voice_sample`` check (#118),
also before the exam, while that check's window is open.
"""

from __future__ import annotations

from collections import deque

import numpy as np

from ai_worker.findings import SPEECH_DETECTED, Episode, Evidence, Finding

DETECTOR = "voice_activity"
FRAME_MS = 30
OPEN_WINDOW, OPEN_MIN = 15, 10
HANGOVER_FRAMES = 30
MIN_RMS = 0.004  # about -48 dBFS
SNR = 3.0
MAX_ZCR = 0.30


def frame_features(samples: np.ndarray) -> tuple[float, float]:
    """(RMS in full-scale units, zero-crossing rate per sample) of one frame of float samples in [-1, 1]."""
    if samples.size == 0:
        return 0.0, 0.0
    rms = float(np.sqrt(np.mean(samples.astype(np.float64) ** 2)))
    signs = np.signbit(samples)
    zcr = float(np.count_nonzero(signs[1:] != signs[:-1])) / max(samples.size - 1, 1)
    return rms, zcr


class VoiceActivity:
    """Frame classifier with an adaptive noise floor."""

    def __init__(self) -> None:
        self.noise = MIN_RMS / SNR

    def is_speech(self, samples: np.ndarray) -> bool:
        rms, zcr = frame_features(samples)
        speech = rms >= max(MIN_RMS, self.noise * SNR) and zcr <= MAX_ZCR
        if not speech:
            # Track the floor quickly downwards and slowly upwards (steady fans, hum).
            rate = 0.2 if rms < self.noise else 0.02
            self.noise = max(1e-5, self.noise + rate * (rms - self.noise))
        return speech


class SpeechMonitor:
    """Segments speech on one session's microphone track. Feed it audio in any chunk size."""

    def __init__(self, session_id: str, sample_rate: int = 16_000, track_sid: str = "", stream: str = "laptop:microphone") -> None:
        self.sample_rate = sample_rate
        self.frame = sample_rate * FRAME_MS // 1000
        self.track_sid = track_sid
        self.stream = stream
        self.vad = VoiceActivity()
        self.flags: deque[tuple[int, bool]] = deque(maxlen=OPEN_WINDOW)
        self.pending = np.zeros(0, dtype=np.float32)
        self.episode = Episode(session_id, SPEECH_DETECTED, DETECTOR)
        self.silent = 0
        self.last_speech = 0
        self.clock: int | None = None

    def _evidence(self, start: int, end: int) -> list[Evidence]:
        return [Evidence(self.track_sid, self.stream, start, end)] if self.track_sid else []

    def feed(self, at: int, samples: np.ndarray) -> list[Finding]:
        """`samples` (int16 or float) start at epoch ms `at`."""
        if samples.dtype == np.int16:
            samples = samples.astype(np.float32) / 32768.0
        if self.clock is None or not self.pending.size:
            self.clock = at - int(self.pending.size * 1000 / self.sample_rate)
        self.pending = np.concatenate([self.pending, samples.astype(np.float32)])
        out: list[Finding] = []
        while self.pending.size >= self.frame:
            chunk, self.pending = self.pending[:self.frame], self.pending[self.frame:]
            out.extend(self._frame(self.clock, self.vad.is_speech(chunk)))
            self.clock += FRAME_MS
        return out

    def _frame(self, at: int, speech: bool) -> list[Finding]:
        self.flags.append((at, speech))
        if speech:
            self.silent = 0
            self.last_speech = at + FRAME_MS
        else:
            self.silent += 1
        if not self.episode.open:
            hits = [t for t, s in self.flags if s]
            if len(hits) >= OPEN_MIN:
                return [self.episode.start(hits[0], len(hits) / len(self.flags), self._evidence(hits[0], at + FRAME_MS))]
            return []
        if self.silent >= HANGOVER_FRAMES:
            self.flags.clear()
            end = self.last_speech
            return [self.episode.end(end, self._evidence(self.episode.started_at, end))]
        return []

    def close(self, at: int | None = None) -> list[Finding]:
        """Track gone, session out of the exam, or worker stopping: close and start afresh."""
        out = []
        if self.episode.open:
            end = self.last_speech or (at or 0)
            out.append(self.episode.end(end, self._evidence(self.episode.started_at, end)))
        self.flags.clear()
        self.pending = np.zeros(0, dtype=np.float32)
        self.silent = 0
        self.clock = None
        return out


class VoiceSampler:
    """Pre-exam ``voice_sample`` check (#118): one observation per 30 ms VAD frame of the laptop
    microphone (``speech_ms`` 30 for speech, 0 otherwise), for prechecks.CheckTracker."""

    def __init__(self, sample_rate: int = 16_000) -> None:
        self.sample_rate = sample_rate
        self.frame = sample_rate * FRAME_MS // 1000
        self.vad = VoiceActivity()
        self.pending = np.zeros(0, dtype=np.float32)
        self.clock: int | None = None

    def feed(self, at: int, samples: np.ndarray) -> list:
        """`samples` (int16 or float) start at epoch ms `at`. Returns prechecks.Observation rows."""
        from ai_worker.prechecks import Observation
        if samples.dtype == np.int16:
            samples = samples.astype(np.float32) / 32768.0
        if self.clock is None or not self.pending.size:
            self.clock = at - int(self.pending.size * 1000 / self.sample_rate)
        self.pending = np.concatenate([self.pending, samples.astype(np.float32)])
        out = []
        while self.pending.size >= self.frame:
            chunk, self.pending = self.pending[:self.frame], self.pending[self.frame:]
            out.append(Observation(self.clock, 0, speech_ms=FRAME_MS if self.vad.is_speech(chunk) else 0))
            self.clock += FRAME_MS
        return out
