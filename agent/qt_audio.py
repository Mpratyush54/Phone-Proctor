"""Qt Multimedia audio for the desktop app: beacon output (#97) and the consented microphone (#95).

Both objects live on the GUI thread (Qt audio devices need its event loop) and are called
from the agent's worker threads through queued signals.

The microphone is opened only while the LiveKit publisher is actually reading from it (live
media during the exam, with consent and policy) and is closed again within ``idle_s`` after
reads stop, so the operating system's microphone indicator reflects real use.
"""
from __future__ import annotations

import threading
import time
from collections import deque
from typing import Callable

import numpy as np
from PySide6.QtCore import QObject, Qt, QTimer, Signal, Slot
from PySide6.QtMultimedia import QAudioFormat, QAudioSink, QAudioSource, QMediaDevices

MIC_RATE = 48_000
#: A failed microphone open is retried after 1, 2, 4 ... seconds, at most this far apart.
MIC_RETRY_BASE_S = 1.0
MIC_RETRY_CAP_S = 30.0
FRAME_SAMPLES = MIC_RATE // 100  # 10 ms frames for the WebRTC audio source


def _format(rate: int, channels: int, sample_format=QAudioFormat.SampleFormat.Int16) -> QAudioFormat:
    fmt = QAudioFormat()
    fmt.setSampleRate(rate)
    fmt.setChannelCount(channels)
    fmt.setSampleFormat(sample_format)
    return fmt


def _resample(samples: np.ndarray, source_rate: int, target_rate: int) -> np.ndarray:
    if source_rate == target_rate or not len(samples):
        return samples
    count = max(1, int(round(len(samples) * target_rate / source_rate)))
    return np.interp(np.linspace(0, len(samples) - 1, count), np.arange(len(samples)), samples)


def to_device(samples: np.ndarray, rate: int, fmt: QAudioFormat) -> bytes:
    """Mono int16 PCM converted to an output device's preferred rate, channels and sample type."""
    data = _resample(samples.astype(np.float64) / 32768.0, rate, fmt.sampleRate())
    data = np.repeat(data[:, None], max(1, fmt.channelCount()), axis=1).reshape(-1)
    if fmt.sampleFormat() == QAudioFormat.SampleFormat.Float:
        return data.astype("<f4").tobytes()
    if fmt.sampleFormat() == QAudioFormat.SampleFormat.Int32:
        return np.clip(data * 2147483647, -2147483648, 2147483647).astype("<i4").tobytes()
    if fmt.sampleFormat() == QAudioFormat.SampleFormat.UInt8:
        return np.clip(data * 127 + 128, 0, 255).astype("u1").tobytes()
    return np.clip(data * 32767, -32768, 32767).astype("<i2").tobytes()


def from_device(raw: bytes, fmt: QAudioFormat) -> np.ndarray:
    """Captured audio in any device format to 48 kHz mono int16."""
    sample = fmt.sampleFormat()
    if sample == QAudioFormat.SampleFormat.Float:
        data = np.frombuffer(raw[:len(raw) // 4 * 4], dtype="<f4").astype(np.float64)
    elif sample == QAudioFormat.SampleFormat.Int32:
        data = np.frombuffer(raw[:len(raw) // 4 * 4], dtype="<i4") / 2147483648.0
    elif sample == QAudioFormat.SampleFormat.UInt8:
        data = (np.frombuffer(raw, dtype="u1").astype(np.float64) - 128) / 128.0
    else:
        data = np.frombuffer(raw[:len(raw) // 2 * 2], dtype="<i2") / 32768.0
    channels = max(1, fmt.channelCount())
    data = data[:len(data) // channels * channels].reshape(-1, channels).mean(axis=1)
    data = _resample(data, fmt.sampleRate(), MIC_RATE)
    return np.clip(data * 32767, -32768, 32767).astype("<i2")


class QtToneSink(QObject):
    """Beacon output through QAudioSink. ``play`` may be called from any thread."""

    _requested = Signal(object)

    def __init__(self, parent: QObject | None = None, clock: Callable[[], float] = time.time,
                 device_factory: Callable[[], object] = QMediaDevices.defaultAudioOutput) -> None:
        super().__init__(parent)
        self.clock = clock
        self.device_factory = device_factory
        self._sink: QAudioSink | None = None
        self._io = None
        self._format: QAudioFormat | None = None
        self._requested.connect(self._play, Qt.ConnectionType.QueuedConnection)

    def play(self, samples: np.ndarray, rate: int) -> float | None:
        reply = {"ready": threading.Event(), "samples": samples, "rate": rate}
        if threading.current_thread() is threading.main_thread():
            self._play(reply)
        else:
            self._requested.emit(reply)
        return reply.get("started") if reply["ready"].wait(2) else None

    def _open(self, rate: int) -> bool:
        if self._io is not None:
            return True
        device = self.device_factory()
        if device is None or device.isNull():
            return False
        wanted = _format(rate, 1)
        fmt = wanted if device.isFormatSupported(wanted) else device.preferredFormat()
        self._sink = QAudioSink(device, fmt, self)
        self._sink.setBufferSize(int(fmt.bytesForDuration(400_000)))
        self._io = self._sink.start()
        self._format = fmt
        return self._io is not None

    @Slot(object)
    def _play(self, reply) -> None:
        try:
            if not self._open(reply["rate"]):
                return
            data = to_device(reply["samples"], reply["rate"], self._format)
            started = self.clock()
            if self._io.write(data) > 0:
                reply["started"] = started
        except Exception:
            reply.pop("started", None)
        finally:
            reply["ready"].set()

    def close(self) -> None:
        if self._sink is not None:
            self._sink.stop()
        self._sink = self._io = None


class MicrophoneCapture(QObject):
    """Default microphone as 10 ms, 48 kHz mono int16 frames for the LiveKit audio source.

    ``read()`` is called from the publisher's worker thread. The device opens on the first
    read and closes after ``idle_s`` without reads.
    """

    _start_requested = Signal()
    _stop_requested = Signal()

    def __init__(self, parent: QObject | None = None, *, idle_s: float = 2.0, clock: Callable[[], float] = time.monotonic,
                 device_factory: Callable[[], object] = QMediaDevices.defaultAudioInput, max_buffer_s: float = 1.0) -> None:
        super().__init__(parent)
        self.clock = clock
        self.idle_s = idle_s
        self.device_factory = device_factory
        self._lock = threading.Lock()
        self._buffer: deque[np.ndarray] = deque()
        self._buffered = 0
        self._max = int(MIC_RATE * max_buffer_s)
        self._source: QAudioSource | None = None
        self._io = None
        self._format: QAudioFormat | None = None
        self._last_read = 0.0
        # The last open failed (no device, busy, denied); the next attempt waits until _retry_at.
        self.failed = False
        self._failures = 0
        self._retry_at = 0.0
        self._start_requested.connect(self._start, Qt.ConnectionType.QueuedConnection)
        self._stop_requested.connect(self.stop, Qt.ConnectionType.QueuedConnection)
        self._idle = QTimer(self)
        self._idle.setInterval(500)
        self._idle.timeout.connect(self._check_idle)

    @property
    def running(self) -> bool:
        return self._io is not None

    def available(self) -> bool:
        device = self.device_factory()
        return device is not None and not device.isNull()

    def read(self) -> bytes | None:
        self._last_read = self.clock()
        if not self.running:
            if not self.failed or self._last_read >= self._retry_at:
                # Pending until _start runs (or fails again) on the GUI thread.
                self._retry_at = float("inf")
                self._start_requested.emit()
            return None
        with self._lock:
            if self._buffered < FRAME_SAMPLES:
                return None
            joined = np.concatenate(list(self._buffer))
            usable = len(joined) // FRAME_SAMPLES * FRAME_SAMPLES
            self._buffer.clear()
            rest = joined[usable:]
            if len(rest):
                self._buffer.append(rest)
            self._buffered = len(rest)
        return joined[:usable].tobytes()

    @Slot()
    def _start(self) -> None:
        if self.running:
            return
        device = self.device_factory()
        if device is None or device.isNull():
            self._failed()
            return
        wanted = _format(MIC_RATE, 1)
        fmt = wanted if device.isFormatSupported(wanted) else device.preferredFormat()
        self._source = QAudioSource(device, fmt, self)
        self._io = self._source.start()
        if self._io is None:
            self._source = None
            self._failed()
            return
        self.failed = False
        self._failures = 0
        self._format = fmt
        self._io.readyRead.connect(self._drain)
        self._idle.start()

    def _failed(self) -> None:
        """Not sticky: the next read after the backoff tries again (device plugged in, freed by another app)."""
        self.failed = True
        self._failures += 1
        self._retry_at = self.clock() + min(MIC_RETRY_CAP_S, MIC_RETRY_BASE_S * 2 ** (self._failures - 1))

    @Slot()
    def _drain(self) -> None:
        if self._io is None:
            return
        self.accept(bytes(self._io.readAll()), self._format)

    def accept(self, raw: bytes, fmt: QAudioFormat) -> None:
        if not raw:
            return
        samples = from_device(raw, fmt)
        with self._lock:
            self._buffer.append(samples)
            self._buffered += len(samples)
            while self._buffered > self._max and len(self._buffer) > 1:
                self._buffered -= len(self._buffer.popleft())

    @Slot()
    def _check_idle(self) -> None:
        if self.running and self.clock() - self._last_read > self.idle_s:
            self.stop()

    def request_stop(self) -> None:
        """Close the device now, from any thread (consent withdrawn, exam paused or ended)."""
        with self._lock:
            # Audio captured before the withdrawal is never handed out afterwards.
            self._buffer.clear()
            self._buffered = 0
        self._stop_requested.emit()

    @Slot()
    def stop(self) -> None:
        self._idle.stop()
        if self._source is not None:
            self._source.stop()
            self._source.deleteLater()
        self._source = self._io = None
        with self._lock:
            self._buffer.clear()
            self._buffered = 0
