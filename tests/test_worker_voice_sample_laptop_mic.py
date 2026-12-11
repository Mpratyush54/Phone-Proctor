"""voice_sample with a real laptop microphone's levels, end to end through the worker's audio path.

The first real exam run scored a candidate reading the sentence aloud as ``no_speech, speech_ms:0``.
The desktop app publishes the microphone raw (no browser-style automatic gain), and a built-in laptop
microphone puts a voice at a desk around -45 to -55 dBFS (measured through pp_media's capture path
with desktop/crates/pp-media/examples/mic_probe.rs). The VAD's absolute floor was -48 dBFS, so no
frame ever counted. Earlier tests fed full-scale synthetic speech in one block and never saw it.

These tests feed audio the way LiveKit's AudioStream delivers it (10 ms frames at 16 kHz, the clock
advancing per frame) into ``AiWorker._audio`` while a voice_sample window is open, then post the verdict.
"""

from __future__ import annotations

import asyncio
import types

import numpy as np

from ai_worker import service
from ai_worker.control import WorkerConfig
from ai_worker.service import AiWorker
from ai_worker.vad import MIN_RMS

SESSION = "11111111-2222-4333-8444-555555555555"
T0 = 1_700_000_000_000
RATE = service.AUDIO_RATE
FRAME = RATE // 100  # 10 ms, as LiveKit's AudioStream delivers


class FakeControl:
    def __init__(self):
        self.verdicts = []

    def post_findings(self, findings):
        return {"results": []}

    def check_still(self, session_id, step):
        return None

    def post_check_result(self, session_id, step, verdict, reasons, detector_version, *, attempt, started_at):
        self.verdicts.append((step, verdict, reasons))
        return {"state": "x"}


def dbfs(level_db: float) -> float:
    return 10 ** (level_db / 20)


def room_noise(seconds: float, level_db: float, rng) -> np.ndarray:
    return rng.normal(0, dbfs(level_db), int(seconds * RATE))


def reading_aloud(seconds: float, level_db: float, rng) -> np.ndarray:
    """Words of 250-450 ms with short gaps; a voiced source (110-180 Hz with harmonics) whose syllables
    rise and fall; scaled so the speech itself sits at `level_db` RMS."""
    out = np.zeros(int(seconds * RATE))
    at = 0
    while at < out.size:
        word = int(rng.uniform(0.25, 0.45) * RATE)
        gap = int(rng.uniform(0.06, 0.2) * RATE)
        t = np.arange(min(word, out.size - at)) / RATE
        f0 = rng.uniform(110, 180)
        voice = sum(np.sin(2 * np.pi * f0 * k * t) / k for k in range(1, 10))
        syllables = 0.35 + 0.65 * np.abs(np.sin(np.pi * t * rng.uniform(4, 7)))
        out[at:at + t.size] = voice * syllables
        at += word + gap
    speech = out != 0
    out *= dbfs(level_db) / np.sqrt(np.mean(out[speech] ** 2))
    return out


def as_int16(signal: np.ndarray) -> np.ndarray:
    return np.clip(signal * 32768, -32768, 32767).astype(np.int16)


def run_window(monkeypatch, audio: np.ndarray):
    """A voice_sample window open for the whole clip, the clip streamed through `_audio`, then the verdict."""
    control = FakeControl()
    worker = AiWorker(WorkerConfig(api="http://cp", token="t", exam_id="e"), control=control)
    clock = {"t": T0}
    monkeypatch.setattr(service, "now_ms", lambda: clock["t"])
    window = {"step": "voice_sample", "state": "in_progress", "attempt": 1, "started_at": T0, "ended_at": None}
    state = {"status": "OPEN", "server_time": T0, "sessions": [{"session_id": SESSION, "in_exam": False, "checks": [window]}]}
    worker.apply_state(state)
    assert worker.prechecks.watching(SESSION, "laptop:microphone"), "pre-exam: the check listens"
    samples = as_int16(audio)

    class Frames:
        def __init__(self, track, **options):
            assert options.get("sample_rate") == RATE and options.get("num_channels") == 1
            self.at = 0

        def __aiter__(self):
            return self

        async def __anext__(self):
            if self.at + FRAME > samples.size:
                raise StopAsyncIteration
            chunk = samples[self.at:self.at + FRAME]
            self.at += FRAME
            clock["t"] += 10
            return types.SimpleNamespace(frame=types.SimpleNamespace(data=chunk.tobytes(), samples_per_channel=FRAME, sample_rate=RATE))

        async def aclose(self):
            pass

    worker._rtc = types.SimpleNamespace(AudioStream=Frames)
    work = types.SimpleNamespace(session_id=SESSION, stall=None, lock=asyncio.Lock())
    from ai_worker.vad import SpeechMonitor
    asyncio.run(worker._audio(work, object(), SpeechMonitor(SESSION, RATE, "TR_mic")))
    window.update(state="submitted", ended_at=clock["t"])
    clock["t"] += 2_000
    state["server_time"] = clock["t"]
    worker.apply_state(state)
    asyncio.run(worker.post_checks())
    return control.verdicts


def test_a_candidate_reading_aloud_into_a_raw_laptop_mic_passes(monkeypatch):
    rng = np.random.default_rng(118)
    # 1 s of room before reading, 6 s of reading, 1 s after; speech at -52 dBFS over a -70 dBFS room.
    speech = np.concatenate([np.zeros(RATE), reading_aloud(6.0, -52, rng), np.zeros(RATE)])
    audio = speech + room_noise(8.0, -70, rng)
    assert np.sqrt(np.mean(speech[speech != 0] ** 2)) < 0.004, "quieter than the former -48 dBFS floor"
    [(step, verdict, reasons)] = run_window(monkeypatch, audio)
    assert (step, verdict) == ("voice_sample", "pass"), reasons
    spoken = int(next(r for r in reasons if r.startswith("speech_ms:")).split(":")[1])
    assert spoken >= 2_000, reasons
    peak = int(next(r for r in reasons if r.startswith("peak_dbfs:")).split(":")[1])
    assert -50 <= peak <= -35, reasons


def test_a_quiet_room_or_a_steady_fan_at_the_same_level_is_still_no_speech(monkeypatch):
    rng = np.random.default_rng(7)
    t = np.arange(8 * RATE) / RATE
    # A fan: broadband noise plus its motor tone, steady, at the level of the speech above.
    fan = room_noise(8.0, -55, rng) + dbfs(-58) * np.sin(2 * np.pi * 120 * t)
    [(step, verdict, reasons)] = run_window(monkeypatch, fan)
    assert (step, verdict) == ("voice_sample", "review") and "no_speech" in reasons, reasons
    [(_s, verdict, reasons)] = run_window(monkeypatch, room_noise(8.0, -70, rng))
    assert verdict == "review" and "no_speech" in reasons, reasons


def test_a_published_mic_that_sends_no_sound_is_named_mic_silent(monkeypatch):
    """The desktop app's track carries libwebrtc's zero-filled frames when the device gives nothing
    (privacy setting, muted, not opened): the verdict says so instead of a bare no_speech."""
    [(_s, verdict, reasons)] = run_window(monkeypatch, np.zeros(5 * RATE))
    assert verdict == "review" and reasons[:2] == ["no_speech", "speech_ms:0"] and "mic_silent" in reasons, reasons


def test_voice_reasons_fit_the_check_results_contract():
    import re
    from ai_worker.prechecks import Observation, evaluate
    rows = [Observation(T0 + i * 30, 0, speech_ms=30, peak=900) for i in range(40)]
    verdict, reasons = evaluate("voice_sample", rows)
    assert verdict == "pass" and reasons == ["speech_present", "speech_ms:1200", "peak_dbfs:-31"]
    assert all(re.match(r"^[a-z0-9_.:-]{1,64}$", r) for r in reasons) and len(reasons) <= 10


def test_the_floor_is_below_a_raw_laptop_mic_voice():
    assert MIN_RMS <= dbfs(-58), "a voice at -55 dBFS on a raw laptop microphone must be able to count"
