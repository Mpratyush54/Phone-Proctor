"""The worker loop: join the exam room hidden, subscribe to every candidate track, sample, detect, report.

Robustness: reconnects with full-jitter backoff, keeps at most two undecoded frames per
track (older frames are dropped), adapts each track's sampling interval to a CPU budget,
and on shutdown closes open episodes and flushes the outbox before leaving the room.
"""

from __future__ import annotations

import asyncio
import logging
import random
import re
import time
from dataclasses import dataclass, field
from typing import Any, Callable

import numpy as np

from ai_worker.control import ControlError, ControlPlane, Outbox, WorkerConfig
from ai_worker.faces import FaceCounter, FacePresenceMonitor
from ai_worker.findings import Finding, now_ms
from ai_worker.placement import PlacementMonitor, ViewComparator
from ai_worker.screen_code import Check, QrReader, ScreenCodeMonitor
from ai_worker.vad import SpeechMonitor

log = logging.getLogger("ai_worker.service")

IDENTITY = re.compile(r"^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}):([0-9a-f-]{36}):(laptop|phone)$", re.I)
AUDIO_RATE = 16_000
CODE_CACHE_MS = 6_000
MAX_INTERVAL_S = 5.0


def parse_identity(identity: str) -> tuple[str, str] | None:
    """`<session>:<device>:<kind>` -> (session id, kind); staff and workers -> None."""
    match = IDENTITY.match(identity or "")
    return (match.group(1).lower(), match.group(3).lower()) if match else None


class Pacer:
    """Per-track sampling interval that backs off when processing exceeds the CPU budget."""

    def __init__(self, fps: float, budget_ms: float) -> None:
        self.base = 1.0 / max(fps, 0.05)
        self.interval = self.base
        self.budget = budget_ms / 1000.0
        self.next_at = 0.0

    def due(self, now: float) -> bool:
        return now >= self.next_at

    def done(self, started: float, cost: float) -> None:
        if cost > self.budget:
            self.interval = min(MAX_INTERVAL_S, self.interval * 1.5)
        elif cost < self.budget / 2:
            self.interval = max(self.base, self.interval / 1.25)
        self.next_at = started + self.interval


@dataclass
class PhoneView:
    """Everything the worker keeps for one session's phone camera."""
    session_id: str
    track_sid: str
    code: ScreenCodeMonitor
    placement: PlacementMonitor
    reader: QrReader = field(default_factory=QrReader)
    comparator: ViewComparator = field(default_factory=ViewComparator)
    checks: dict[str, tuple[int, Check]] = field(default_factory=dict)


class AiWorker:
    def __init__(self, config: WorkerConfig, control: ControlPlane | None = None, rtc_module: Any = None) -> None:
        self.config = config
        self.control = control or ControlPlane(config)
        self._rtc = rtc_module
        self.outbox = Outbox(self.control.post_findings, limit=config.outbox_limit)
        self.placements: dict[str, int] = {}
        self.tasks: dict[str, asyncio.Task] = {}
        self.closers: dict[str, Callable[[int], list[Finding]]] = {}
        self.counters = {"samples": 0, "findings": 0}

    @property
    def rtc(self):
        if self._rtc is None:
            from livekit import rtc
            self._rtc = rtc
        return self._rtc

    def emit(self, findings: list[Finding]) -> None:
        if findings:
            self.counters["findings"] += len(findings)
            for finding in findings:
                log.info("finding", extra={"session_id": finding.session_id, "type": finding.type, "phase": finding.phase})
            self.outbox.put(findings)

    # ------------------------------------------------------------ main loop

    async def run(self, stop: asyncio.Event) -> None:
        outbox = asyncio.create_task(self.outbox.run(stop))
        poller = asyncio.create_task(self._poll_state(stop))
        try:
            await self._room_loop(stop)
        finally:
            for key in list(self.tasks):
                self._stop_track(key)
            poller.cancel()
            try:
                await asyncio.wait_for(outbox, timeout=5.0)
            except asyncio.TimeoutError:
                log.warning("outbox not drained at shutdown", extra={"pending": len(self.outbox)})
            log.info("stopped", extra={"sent": self.outbox.sent, "dropped": self.outbox.dropped, **self.counters})

    async def _room_loop(self, stop: asyncio.Event) -> None:
        attempt = 0
        while not stop.is_set():
            room = None
            try:
                grant = await asyncio.to_thread(self.control.media_token)
                room = self.rtc.Room()
                disconnected = asyncio.Event()
                self._wire(room, disconnected)
                await room.connect(self.config.livekit_url or grant["url"], grant["token"])
                log.info("joined exam room", extra={"room": grant.get("room")})
                attempt = 0
                for participant in room.remote_participants.values():
                    for publication in participant.track_publications.values():
                        if publication.track is not None:
                            self._track_subscribed(publication.track, publication, participant)
                waiter = asyncio.create_task(disconnected.wait())
                stopper = asyncio.create_task(stop.wait())
                await asyncio.wait({waiter, stopper}, return_when=asyncio.FIRST_COMPLETED)
                waiter.cancel()
                stopper.cancel()
            except ControlError as error:
                log.warning("media token refused", extra={"status": error.status})
                attempt = max(attempt, 3)
            except Exception as error:
                log.warning("room connection failed", extra={"error": type(error).__name__})
            finally:
                for key in list(self.tasks):
                    self._stop_track(key)
                if room is not None:
                    try:
                        await room.disconnect()
                    except Exception:
                        pass
            if stop.is_set():
                return
            attempt += 1
            delay = random.uniform(0, min(30.0, 2 ** attempt))
            try:
                await asyncio.wait_for(stop.wait(), timeout=delay)
            except asyncio.TimeoutError:
                pass

    def _wire(self, room, disconnected: asyncio.Event) -> None:
        room.on("track_subscribed", self._track_subscribed)
        room.on("track_unsubscribed", lambda track, publication, participant: self._stop_track(publication.sid))
        room.on("participant_disconnected", lambda participant: [self._stop_track(p.sid) for p in participant.track_publications.values()])
        room.on("disconnected", lambda *args: disconnected.set())

    async def _poll_state(self, stop: asyncio.Event) -> None:
        while not stop.is_set():
            try:
                state = await asyncio.to_thread(self.control.state)
                for row in state.get("sessions", []):
                    if row.get("placement_accepted_at"):
                        self.placements[row["session_id"]] = int(row["placement_accepted_at"])
            except Exception as error:
                log.debug("state poll failed", extra={"error": type(error).__name__})
            try:
                await asyncio.wait_for(stop.wait(), timeout=self.config.state_poll_s)
            except asyncio.TimeoutError:
                pass

    # ------------------------------------------------------------ tracks

    def _track_subscribed(self, track, publication, participant) -> None:
        who = parse_identity(participant.identity)
        if who is None or publication.sid in self.tasks:
            return
        session_id, kind = who
        rtc = self.rtc
        source = publication.source
        if kind == "laptop" and source == rtc.TrackSource.SOURCE_CAMERA:
            monitor = FacePresenceMonitor(session_id, publication.sid)
            counter = FaceCounter(self.config.model_dir)
            log.info("watching laptop camera", extra={"session_id": session_id, "backend": counter.backend})

            def faces(frame: np.ndarray, at: int) -> list[Finding]:
                count, score = counter.count(frame)
                return monitor.observe(at, count, score)
            self._start(publication.sid, self._video(track, faces), lambda at: monitor.close(at))
        elif kind == "phone" and source == rtc.TrackSource.SOURCE_CAMERA:
            view = PhoneView(session_id, publication.sid, ScreenCodeMonitor(session_id, publication.sid), PlacementMonitor(session_id, publication.sid))
            view.code.track_live(now_ms())
            view.placement.baseline_at = self.placements.get(session_id, 0)
            log.info("watching phone camera", extra={"session_id": session_id})
            self._start(publication.sid, self._video(track, lambda frame, at: self.phone_sample(view, frame, at)),
                        lambda at: view.code.close(at) + view.placement.close(at))
        elif kind == "laptop" and source == rtc.TrackSource.SOURCE_MICROPHONE:
            monitor = SpeechMonitor(session_id, AUDIO_RATE, publication.sid)
            log.info("listening to laptop microphone", extra={"session_id": session_id})
            self._start(publication.sid, self._audio(track, monitor), lambda at: monitor.close(at))

    def phone_sample(self, view: PhoneView, frame: np.ndarray, at: int) -> list[Finding]:
        """One phone frame: screen code, then placement. Runs in a worker thread."""
        out: list[Finding] = []
        accepted = self.placements.get(view.session_id, 0)
        if accepted > view.placement.baseline_at:
            out += view.placement.rebaseline(accepted)
            view.code.rebaseline(at)
        code = view.reader.read(frame)
        check = None
        if code:
            cached = view.checks.get(code)
            if cached and at - cached[0] < CODE_CACHE_MS:
                check = cached[1]
            else:
                try:
                    result = self.control.check_code(view.session_id, code, at)
                    check = Check(bool(result.get("valid")), bool(result.get("stale")))
                    view.checks = {k: v for k, v in view.checks.items() if at - v[0] < CODE_CACHE_MS}
                    view.checks[code] = (at, check)
                except Exception as error:
                    log.debug("screen code check failed", extra={"error": type(error).__name__})
        out += view.code.observe(at, code, check)
        # The badge rotates its code by design: its area never counts as a placement change.
        if view.placement.needs_reference:
            view.comparator.set_reference(frame, view.reader.badge)
            view.placement.needs_reference = False
        else:
            changed, confidence = view.comparator.changed(frame, view.reader.badge)
            out += view.placement.observe(at, changed, confidence)
        return out

    def _start(self, key: str, work, closer: Callable[[int], list[Finding]]) -> None:
        self.closers[key] = closer
        self.tasks[key] = asyncio.create_task(work)

    def _stop_track(self, key: str) -> None:
        task = self.tasks.pop(key, None)
        if task:
            task.cancel()
        closer = self.closers.pop(key, None)
        if closer:
            self.emit(closer(now_ms()))

    async def _video(self, track, process: Callable[[np.ndarray, int], list[Finding]]) -> None:
        import cv2
        rtc = self.rtc
        pacer = Pacer(self.config.sample_fps, self.config.cpu_budget_ms)
        stream = rtc.VideoStream(track, format=rtc.VideoBufferType.RGB24, capacity=2)
        try:
            async for event in stream:
                started = time.monotonic()
                if not pacer.due(started):
                    continue
                frame = event.frame
                rgb = np.frombuffer(frame.data, dtype=np.uint8).reshape(frame.height, frame.width, 3)
                bgr = cv2.cvtColor(rgb, cv2.COLOR_RGB2BGR)
                self.counters["samples"] += 1
                findings = await asyncio.to_thread(process, bgr, now_ms())
                pacer.done(started, time.monotonic() - started)
                self.emit(findings)
        except asyncio.CancelledError:
            raise
        except Exception as error:
            log.warning("video track failed", extra={"error": type(error).__name__})
        finally:
            try:
                await stream.aclose()
            except Exception:
                pass

    async def _audio(self, track, monitor: SpeechMonitor) -> None:
        rtc = self.rtc
        stream = rtc.AudioStream(track, sample_rate=AUDIO_RATE, num_channels=1, capacity=50)
        try:
            async for event in stream:
                frame = event.frame
                samples = np.frombuffer(frame.data, dtype=np.int16)
                at = now_ms() - int(frame.samples_per_channel * 1000 / frame.sample_rate)
                self.emit(monitor.feed(at, samples))
        except asyncio.CancelledError:
            raise
        except Exception as error:
            log.warning("audio track failed", extra={"error": type(error).__name__})
        finally:
            try:
                await stream.aclose()
            except Exception:
                pass
