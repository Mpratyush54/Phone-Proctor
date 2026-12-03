"""Audio beacon playback on the laptop (#97).

The server picks chirp times (20-90 s apart) and near-ultrasonic frequencies, signs the
schedule and keeps it. During an active exam the desktop app fetches the schedule with its
device credential, plays each chirp at its time and journals ``BEACON_PLAYED`` with the
moment the tone was handed to the audio output, so the server can align the laptop's and
the phone's recordings against the issued schedule.

Limits (documented, not hidden):
- ``played_at`` is when the samples were handed to the output API. Device latency after that
  (typically 10-60 ms on Windows shared mode, more over Bluetooth) is not observable here.
- Laptop speakers often roll off above 18 kHz, and Bluetooth codecs may drop it entirely. The
  server can then ask for ``audible_fallback`` (2-4 kHz at low volume).
- The app sets its own stream volume; it never changes the system volume or unmutes a muted
  laptop, so a muted machine plays nothing audible while still reporting the hand-off.
"""
from __future__ import annotations

import asyncio
import io
import logging
import math
import sys
import time
import wave
from typing import Any, Callable, Protocol

import numpy as np

log = logging.getLogger("agent.beacon")

SAMPLE_RATE = 48_000
CHIRP_MS = 150
FADE_MS = 10
# Linear amplitude (full scale = 1.0): moderate for the near-ultrasonic tone, quiet when audible.
ULTRASONIC_LEVEL = 0.35
AUDIBLE_LEVEL = 0.08
# Fetch more chirps when fewer than this many remain.
LOW_WATER = 2
FETCH_COUNT = 5
# At most one schedule request this often, whatever the queue looks like.
MIN_FETCH_GAP_S = 5.0
# A served schedule is clamped to what a laptop can play: tone length, and a frequency below the
# 48 kHz output's Nyquist limit and above the speech band.
MIN_CHIRP_MS, MAX_CHIRP_MS = 20, 1000
MIN_FREQ_HZ, MAX_FREQ_HZ = 1_000.0, 23_000.0


def _finite(value: Any) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value)


def _frequency(value: Any) -> bool:
    return _finite(value) and MIN_FREQ_HZ <= value <= MAX_FREQ_HZ


def chirp_duration_ms(chirp: dict[str, Any]) -> int:
    """The chirp's length, clamped; the default when missing or not a positive finite number."""
    value = chirp.get("duration_ms")
    if not _finite(value) or value <= 0:
        return CHIRP_MS
    return int(min(MAX_CHIRP_MS, max(MIN_CHIRP_MS, value)))


def chirp_samples(freq_hz: float, duration_ms: int = CHIRP_MS, *, rate: int = SAMPLE_RATE, fade_ms: int = FADE_MS,
                  level: float = ULTRASONIC_LEVEL) -> np.ndarray:
    """A pure tone with raised-cosine fade in and out (no clicks), as 16-bit mono PCM."""
    count = max(1, int(round(rate * duration_ms / 1000)))
    t = np.arange(count, dtype=np.float64) / rate
    tone = np.sin(2 * np.pi * float(freq_hz) * t)
    fade = min(count // 2, int(round(rate * fade_ms / 1000)))
    if fade > 0:
        ramp = 0.5 - 0.5 * np.cos(np.linspace(0, np.pi, fade, endpoint=False))
        tone[:fade] *= ramp
        tone[-fade:] *= ramp[::-1]
    return np.clip(tone * max(0.0, min(1.0, level)) * 32767, -32768, 32767).astype("<i2")


def wav_bytes(samples: np.ndarray, rate: int = SAMPLE_RATE) -> bytes:
    """A complete in-memory WAV file (for winsound.PlaySound with SND_MEMORY)."""
    buffer = io.BytesIO()
    with wave.open(buffer, "wb") as out:
        out.setnchannels(1)
        out.setsampwidth(2)
        out.setframerate(rate)
        out.writeframes(np.asarray(samples, dtype="<i2").tobytes())
    return buffer.getvalue()


class AudioSink(Protocol):
    def play(self, samples: np.ndarray, rate: int) -> float | None:
        """Hand the samples to the audio output; return the epoch time (s) they were handed over, or None."""


class WinsoundSink:
    """Fallback for Windows without Qt Multimedia: synchronous PlaySound of an in-memory WAV.

    PlaySound cannot combine SND_MEMORY with SND_ASYNC, so this blocks its worker thread for
    the 150 ms of the tone. It uses the default output device at the system's volume.
    """

    def __init__(self, player: Callable[[bytes, int], Any] | None = None, clock: Callable[[], float] = time.time) -> None:
        if player is None:
            import winsound  # noqa: PLC0415 - Windows only
            player = winsound.PlaySound
            self.flags = winsound.SND_MEMORY | winsound.SND_NODEFAULT
        else:
            self.flags = 0
        self.player = player
        self.clock = clock

    def play(self, samples: np.ndarray, rate: int) -> float | None:
        data = wav_bytes(samples, rate)
        started = self.clock()
        self.player(data, self.flags)
        return started


def default_sink(qt_sink: AudioSink | None = None) -> AudioSink | None:
    """Qt Multimedia when the GUI provides it; otherwise winsound on Windows; otherwise none."""
    if qt_sink is not None:
        return qt_sink
    if sys.platform == "win32":
        try:
            return WinsoundSink()
        except Exception:
            return None
    return None


class BeaconRefused(Exception):
    def __init__(self, status: int) -> None:
        super().__init__(f"beacon schedule refused ({status})")
        self.status = status


def fetch_beacon_schedule(api: str, credentials: dict[str, Any], *, cert=None, get: Callable | None = None,
                          count: int = FETCH_COUNT) -> dict[str, Any]:
    """The laptop's next chirps, authenticated with the device credential."""
    if get is None:
        import requests
        get = requests.get
    response = get(api.rstrip("/") + f"/api/v1/desktop/{credentials['session_id']}/beacon-schedule", params={"count": count}, headers={
        "Authorization": "Bearer " + credentials["refresh_token"],
        "X-Device-Credential-Id": credentials["device_credential_id"],
    }, timeout=(5, 10), allow_redirects=False, cert=cert)
    if response.status_code != 200:
        raise BeaconRefused(response.status_code)
    body = response.json()
    if not isinstance(body, dict) or not isinstance(body.get("chirps"), list) or not isinstance(body.get("server_time"), (int, float)):
        raise ValueError("beacon schedule is malformed")
    return body


class BeaconPlayer:
    """Plays the server's chirps at their times while ``active()`` holds.

    Server times are mapped to the laptop clock with the offset measured on each fetch
    (server_time against the request's local midpoint). Chirps whose time passed by more
    than ``late_s`` (e.g. after a pause) are skipped, never played late.
    """

    def __init__(self, *, fetch: Callable[[], dict[str, Any]], sink: AudioSink | None, active: Callable[[], bool],
                 report: Callable[[dict[str, Any]], None], clock: Callable[[], float] = time.time,
                 sleep: Callable[[float], Any] = asyncio.sleep, late_s: float = 1.0, retry_s: float = 30.0) -> None:
        self.fetch = fetch
        self.sink = sink
        self.active = active
        self.report = report
        self.clock = clock
        self.sleep = sleep
        self.late_s = late_s
        self.retry_s = retry_s
        self.queue: list[dict[str, Any]] = []
        self.audible = False
        self.offset_ms = 0.0
        self.played: set[int] = set()
        # Chirps that are finished (played or expired): never queued again. Pending chirps are
        # not in here, so a pause that empties the queue does not lose them; the next fetch
        # returns them again and they play at their time.
        self.done: set[int] = set()
        self.next_fetch = 0.0
        self.unavailable_reported = False

    def _accept(self, schedule: dict[str, Any], sent: float, received: float) -> None:
        if not _finite(schedule.get("server_time")) or not isinstance(schedule.get("chirps"), list):
            raise ValueError("beacon schedule is malformed")
        self.offset_ms = float(schedule["server_time"]) - (sent + received) / 2 * 1000
        self.audible = schedule.get("audible_fallback") is True
        for chirp in schedule["chirps"]:
            if (not isinstance(chirp, dict) or type(chirp.get("seq")) is not int or not _finite(chirp.get("at"))
                    or not _frequency(chirp.get("fallback_freq_hz") if self.audible else chirp.get("freq_hz"))):
                continue
            if chirp["seq"] not in self.done and all(queued["seq"] != chirp["seq"] for queued in self.queue):
                self.queue.append(chirp)
        if len(self.done) > 4096:
            # Server sequence numbers only grow: anything older than the oldest pending chirp is safe to forget.
            floor = min((c["seq"] for c in self.queue), default=max(self.done))
            self.done = {seq for seq in self.done if seq >= floor - 64}
        self.queue.sort(key=lambda chirp: chirp["at"])

    def local_due(self, chirp: dict[str, Any]) -> float:
        """Epoch seconds on this laptop's clock at which the chirp should start."""
        return (float(chirp["at"]) - self.offset_ms) / 1000

    async def refill(self) -> bool:
        sent = self.clock()
        self.next_fetch = sent + MIN_FETCH_GAP_S
        try:
            schedule = await asyncio.to_thread(self.fetch)
            self._accept(schedule, sent, self.clock())
        except Exception as error:
            log.info("Beacon schedule unavailable (%s)", type(error).__name__)
            return False
        return True

    async def play_due(self, chirp: dict[str, Any]) -> dict[str, Any] | None:
        audible = self.audible
        frequency = chirp.get("fallback_freq_hz") if audible else chirp.get("freq_hz")
        if not _frequency(frequency) or self.sink is None:
            return None
        samples = chirp_samples(frequency, chirp_duration_ms(chirp), level=AUDIBLE_LEVEL if audible else ULTRASONIC_LEVEL)
        started = await asyncio.to_thread(self.sink.play, samples, SAMPLE_RATE)
        if started is None:
            return None
        self.played.add(chirp["seq"])
        event = {"event_type": "BEACON_PLAYED", "beacon_id": chirp["seq"], "scheduled_at": chirp["at"],
                 "played_at": int(round(started * 1000 + self.offset_ms)), "played_at_local": int(round(started * 1000)),
                 "clock_offset_ms": int(round(self.offset_ms)), "freq_hz": frequency, "audible": audible,
                 "observed_at": started}
        self.report(event)
        return event

    async def run(self, stop: asyncio.Event) -> None:
        while not stop.is_set():
            if not self.active():
                self.queue.clear()
                await self._wait(stop, 1.0)
                continue
            if len(self.queue) < LOW_WATER and self.clock() >= self.next_fetch:
                if not await self.refill():
                    # Retry later, but keep playing what is already queued in the meantime.
                    self.next_fetch = self.clock() + self.retry_s
                # The exam may have paused or ended while the request was in flight.
                continue
            if not self.queue:
                await self._wait(stop, max(0.0, self.next_fetch - self.clock()) or 1.0)
                continue
            chirp = self.queue[0]
            remaining = self.local_due(chirp) - self.clock()
            if remaining < -self.late_s:
                self.done.add(self.queue.pop(0)["seq"])
                continue
            if remaining > 0.02:
                await self._wait(stop, min(remaining, 1.0))
                continue
            if not self.active():
                continue
            self.queue.pop(0)
            self.done.add(chirp["seq"])
            if self.sink is None:
                if not self.unavailable_reported:
                    self.unavailable_reported = True
                    try:
                        self.report({"event_type": "OBSERVATION_UNAVAILABLE", "capability": "beacon", "reason": "no_audio_output",
                                     "observed_at": self.clock()})
                    except Exception as error:
                        log.warning("Beacon unavailability could not be journaled (%s)", type(error).__name__)
                continue
            try:
                await self.play_due(chirp)
            except Exception as error:
                log.warning("Beacon chirp could not play (%s)", type(error).__name__)

    async def _wait(self, stop: asyncio.Event, seconds: float) -> None:
        if self.sleep is not asyncio.sleep:
            await self.sleep(seconds)
            return
        try:
            await asyncio.wait_for(stop.wait(), max(0.0, seconds))
        except asyncio.TimeoutError:
            pass


__all__ = ["BeaconPlayer", "BeaconRefused", "WinsoundSink", "chirp_samples", "default_sink", "fetch_beacon_schedule", "wav_bytes",
           "SAMPLE_RATE"]
