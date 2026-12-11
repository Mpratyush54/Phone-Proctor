"""Voice activity on microphone tracks (Tier 0), only where the exam policy allows microphones.

A 30 ms frame is a speech candidate when its energy is well above an adaptive noise floor and

* voiced: its zero-crossing rate is below that of broadband noise, or
* whispered: most of its energy lies in the 1-4 kHz band and the spectrum inside that band is
  noise-like (spectral flatness), as for breath noise shaped by the mouth. A tonal whine in the
  band is not flat; broadband noise is not concentrated in the band. No zero-crossing cap here:
  whispers cross zero as often as noise does.

Speech also varies: syllables make its level rise and fall by several dB a few times a second.
The level is measured on 90 ms blocks; a candidate counts as speech only while the median change
between consecutive blocks over the last second is at least VAR_DB. A stationary sound (mains or
motor hum, a fan, steady hiss) changes far less, and a sound switching on is one change, not a
median. Candidates that stay unvaried for VAR_GRACE_FRAMES let the floor adapt up to them;
during speech the floor still creeps towards the quietest recent frames, so a stationary sound
that started mid-speech is absorbed too. An episode starts at the first candidate frame of its
run (the variation needs a moment to show).

SPEECH_DETECTED opens after 10 of the last 15 frames (about 0.3 s) and closes after 0.9 s
without speech, with real start and end times. An episode longer than MAX_EPISODE_MS is closed
and must re-qualify from scratch, so nothing holds one open forever. Episodes never overlap: a
new one starts no earlier than the previous one ended (after a cap, at the cap boundary), and an
episode's close ends its run of candidate frames.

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
#: Absolute floor for a speech frame (about -60 dBFS). A laptop's built-in microphone, captured raw (no
#: browser-style automatic gain: the desktop app publishes what the device gives), puts a voice at a desk
#: around -45 to -55 dBFS (measured through pp_media's capture path); at the former -48 dBFS floor a
#: candidate reading aloud scored no speech at all. The adaptive noise floor (SNR) and the level
#: variation still keep steady fans, hum and hiss out.
MIN_RMS = 0.001
#: Whispers are quieter; their spectral shape carries the decision.
MIN_WHISPER_RMS = 0.0005
SNR = 3.0
MAX_ZCR = 0.30
#: Whisper band and its share of the frame's energy; flatness of the spectrum inside the band.
WHISPER_BAND_HZ = (1_000.0, 4_000.0)
WHISPER_BAND_RATIO = 0.6
WHISPER_MIN_FLATNESS = 0.2
#: Level variation: median absolute change between consecutive 90 ms blocks over about a second.
BLOCK_FRAMES = 3
VAR_BLOCKS = 13
MIN_VAR_DELTAS = 6
VAR_DB = 2.5
#: Unvaried candidates this long are a stationary sound: the floor adapts up to them.
VAR_GRACE_FRAMES = 40
#: Floor tracking window (quietest recent frame).
RECENT_FRAMES = 33
#: Floor update per frame while speech is detected, towards the quietest recent frame.
SPEECH_FLOOR_RATE = 0.0005
MAX_EPISODE_MS = 300_000


def frame_features(samples: np.ndarray) -> tuple[float, float]:
    """(RMS in full-scale units, zero-crossing rate per sample) of one frame of float samples in [-1, 1]."""
    if samples.size == 0:
        return 0.0, 0.0
    rms = float(np.sqrt(np.mean(samples.astype(np.float64) ** 2)))
    signs = np.signbit(samples)
    zcr = float(np.count_nonzero(signs[1:] != signs[:-1])) / max(samples.size - 1, 1)
    return rms, zcr


def band_features(samples: np.ndarray, sample_rate: int = 16_000) -> tuple[float, float]:
    """(share of the energy in the whisper band, spectral flatness inside that band)."""
    if samples.size < 16:
        return 0.0, 0.0
    windowed = samples.astype(np.float64) * np.hanning(samples.size)
    power = np.abs(np.fft.rfft(windowed)) ** 2
    freqs = np.fft.rfftfreq(samples.size, 1.0 / sample_rate)
    total = float(power[freqs >= 60].sum())
    band = power[(freqs >= WHISPER_BAND_HZ[0]) & (freqs <= WHISPER_BAND_HZ[1])]
    if total <= 0 or band.size == 0:
        return 0.0, 0.0
    floor = 1e-12 * max(float(band.max()), 1e-30)
    flatness = float(np.exp(np.mean(np.log(band + floor))) / (np.mean(band) + floor))
    return float(band.sum()) / total, flatness


class VoiceActivity:
    """Frame classifier with an adaptive noise floor."""

    def __init__(self, sample_rate: int = 16_000) -> None:
        self.sample_rate = sample_rate
        self.noise = MIN_RMS / SNR
        #: Block levels (dB) and the frame powers of the block being filled.
        self.blocks: deque[float] = deque(maxlen=VAR_BLOCKS)
        self._block: list[float] = []
        self.recent: deque[float] = deque(maxlen=RECENT_FRAMES)
        self.unvaried = 0
        #: The last frame was a candidate (loud enough and voice- or whisper-shaped).
        self.candidate = False

    def varied(self) -> bool:
        if len(self.blocks) < MIN_VAR_DELTAS + 1:
            return False
        levels = np.fromiter(self.blocks, dtype=np.float64)
        return float(np.median(np.abs(np.diff(levels)))) >= VAR_DB

    def whisper_like(self, samples: np.ndarray) -> bool:
        ratio, flatness = band_features(samples, self.sample_rate)
        return ratio >= WHISPER_BAND_RATIO and flatness >= WHISPER_MIN_FLATNESS

    def is_speech(self, samples: np.ndarray) -> bool:
        rms, zcr = frame_features(samples)
        threshold = self.noise * SNR
        voiced = rms >= max(MIN_RMS, threshold) and zcr <= MAX_ZCR
        candidate = voiced or (rms >= max(MIN_WHISPER_RMS, threshold) and self.whisper_like(samples))
        self.candidate = candidate
        self.recent.append(rms)
        self._block.append(rms * rms)
        if len(self._block) >= BLOCK_FRAMES:
            self.blocks.append(10 * np.log10(max(float(np.mean(self._block)), 1e-12)))
            self._block = []
        varied = self.varied()
        speech = candidate and varied
        self.unvaried = self.unvaried + 1 if candidate and not speech else 0
        if speech or (varied and self.unvaried == 0 and rms >= self.noise):
            # Speech, or the quieter frames between its syllables: the floor creeps, it does not jump.
            # Slowly, so a stationary sound that began during speech is absorbed in time.
            self.noise = max(1e-5, self.noise + SPEECH_FLOOR_RATE * (min(self.recent) - self.noise))
        elif candidate and self.unvaried < VAR_GRACE_FRAMES:
            pass  # maybe a speech onset whose variation has not shown yet: keep the floor
        else:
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
        self.vad = VoiceActivity(sample_rate)
        self.flags: deque[tuple[int, bool]] = deque(maxlen=OPEN_WINDOW)
        self.pending = np.zeros(0, dtype=np.float32)
        self.episode = Episode(session_id, SPEECH_DETECTED, DETECTOR)
        self.silent = 0
        self.last_speech = 0
        self.clock: int | None = None
        #: First frame of the current run of candidate frames (gaps shorter than the hangover allowed).
        self.run_start: int | None = None
        self.run_gap = 0
        #: End of the previous episode: a new one never starts before it (no overlap, no backdating).
        self.floor_at: int | None = None
        #: When speech was heard, for the laptop camera's lip check (lips.SpeechTimeline), if any.
        self.timeline = None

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
            speech = self.vad.is_speech(chunk)
            if self.vad.candidate:
                self.run_start = self.clock if self.run_start is None else self.run_start
                self.run_gap = 0
            else:
                self.run_gap += 1
                if self.run_gap >= HANGOVER_FRAMES:
                    self.run_start = None
            out.extend(self._frame(self.clock, speech))
            self.clock += FRAME_MS
        return out

    def _frame(self, at: int, speech: bool) -> list[Finding]:
        self.flags.append((at, speech))
        if speech:
            self.silent = 0
            self.last_speech = at + FRAME_MS
            if self.timeline is not None:
                self.timeline.speech(at, FRAME_MS)
        else:
            self.silent += 1
        if not self.episode.open:
            hits = [t for t, s in self.flags if s]
            if len(hits) >= OPEN_MIN:
                start = min(hits[0], self.run_start) if self.run_start is not None else hits[0]
                if self.floor_at is not None:
                    start = max(start, self.floor_at)
                return [self.episode.start(start, len(hits) / len(self.flags), self._evidence(start, at + FRAME_MS))]
            return []
        if self.silent >= HANGOVER_FRAMES:
            self.flags.clear()
            end = self.last_speech
            # The run that started this episode is over: the next episode needs a run of its own.
            self.run_start = None
            self.floor_at = end
            return [self.episode.end(end, self._evidence(self.episode.started_at, end))]
        if at + FRAME_MS - self.episode.started_at >= MAX_EPISODE_MS:
            # Re-evaluate: close it; a sound that is still speech-like opens a fresh episode.
            self.flags.clear()
            self.silent = 0
            end = min(self.last_speech, self.episode.started_at + MAX_EPISODE_MS)
            # Speech that goes on continues from the cap boundary, never from this episode's start.
            self.run_start = end if self.run_start is not None else None
            self.floor_at = end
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
        self.run_start = None
        self.run_gap = 0
        if out:
            self.floor_at = out[-1].ended_at
        return out


class VoiceSampler:
    """Pre-exam ``voice_sample`` check (#118): one observation per 30 ms VAD frame of the laptop
    microphone (``speech_ms`` 30 for speech, 0 otherwise), for prechecks.CheckTracker."""

    def __init__(self, sample_rate: int = 16_000) -> None:
        self.sample_rate = sample_rate
        self.frame = sample_rate * FRAME_MS // 1000
        self.vad = VoiceActivity(sample_rate)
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
            peak = int(min(32767, round(float(np.abs(chunk).max()) * 32768))) if chunk.size else 0
            out.append(Observation(self.clock, 0, speech_ms=FRAME_MS if self.vad.is_speech(chunk) else 0, peak=peak))
            self.clock += FRAME_MS
        return out
