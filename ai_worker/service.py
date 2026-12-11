"""The worker loop: join the exam room hidden, subscribe to every candidate track, sample, detect, report.

Robustness: reconnects with full-jitter backoff, keeps at most two undecoded frames per
track (older frames are dropped), adapts each track's sampling interval to a CPU budget,
supervises each detector (a failed one closes its episodes and restarts with bounded
backoff), and on shutdown closes open episodes and flushes the outbox before leaving.

Lifecycle: the control plane's /worker/state is authoritative. Only sessions it reports as
in the exam are analysed for findings, a session leaving the exam has its open episodes closed,
and a closed exam stops the worker. Before the exam, a track is sampled only while the state
lists an open or just-closed pre-exam check window for it (prechecks.py): those observations
feed check verdicts, never findings.

Restarts (#113): the baselines a session's pre-exam checks produced (enrolled identity template,
head-pose baseline, each phone camera's placement reference) are stored by the control plane (baselines.py).

Phone cameras (#115): track names carry the view's role. `phone-main` (`phone-back` from older apps,
or an unnamed camera track) is the main view (PhoneView: screen code and placement, stream
`phone:camera`): since the 2026-12-11 product decision it is the phone's FRONT camera, facing the
candidate from beside them (candidate, desk, laptop screen). `phone-room` (`phone-front` from older
apps) is the room view, the back camera (RoomView: people and its own placement reference, stream
`phone:front`, a legacy key name). A muted track (glances) is not judged.
The worker uploads each one when it derives it, and fetches what it lacks for the sessions the
state lists, before it joins the room, so a restarted worker keeps checking against the same
references instead of re-baselining on whatever the cameras show after the restart.

Logging: aggregate counters at INFO; session ids appear only at DEBUG.
"""

from __future__ import annotations

import asyncio
import logging
import math
import random
import re
import time
from collections import Counter
from dataclasses import dataclass, field
from typing import Any, Awaitable, Callable

import numpy as np

from ai_worker import DETECTOR_VERSION
from ai_worker.baselines import (BaselineSync, PlacementReference, decode_pose, decode_reference, decode_template, encode_pose,
                                 encode_reference, encode_template, slot_of)
from ai_worker.control import ControlError, ControlPlane, ExamClosed, Outbox, WorkerConfig
from ai_worker.desk_view import LAPTOP_STREAMS, DeskViewWatch, TrackPresenceWatch
from ai_worker.faces import FaceCounter, FacePresenceMonitor, RoomPeopleMonitor
from ai_worker.findings import Finding, now_ms
from ai_worker.health import LoadHealth
from ai_worker.placement import PlacementMonitor, ViewComparator
from ai_worker.prechecks import CHECK_DETECTOR, CheckTracker, Observation, PanEstimator, evaluate, evaluate_gaze, view_signature
from ai_worker.screen_code import Check, QrReader, ScreenCodeMonitor, cache_fresh
from ai_worker.shard import shard_of
from ai_worker.stills import StillSink
from ai_worker.stall import CONTENT_WATCHED, REPUBLISH_KEEP_MS, TICK_S, WATCHED, ContentMonitor, SilenceMonitor, StallMonitor
from ai_worker.tier1 import Tier1Config, Tier1Runtime, TrackTier1
from ai_worker.vad import SpeechMonitor, VoiceSampler

log = logging.getLogger("ai_worker.service")

#: `session:device:kind`, and since #129 a per-token suffix `:<hex>` (one LiveKit identity per token).
IDENTITY = re.compile(r"^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}):([0-9a-f-]{36}):(laptop|phone)(?::[0-9a-f]{8,32})?$", re.I)
AUDIO_RATE = 16_000
CODE_CACHE_MS = 6_000
MAX_INTERVAL_S = 5.0
#: A detector that keeps failing is restarted this many times, then its track is unregistered.
MAX_RESTARTS = 5
RESTART_BASE_S = 1.0
RESTART_MAX_S = 30.0
#: The phone's camera tracks (#115), named by role: the main view (front camera since 2026-12-11;
#: `phone-back` from older apps) and the room view (back camera; `phone-front` from older apps).
PHONE_MAIN_TRACK, PHONE_ROOM_TRACK = "phone-main", "phone-room"
PHONE_ROOM_TRACKS = frozenset({PHONE_ROOM_TRACK, "phone-front"})


def parse_identity(identity: str) -> tuple[str, str] | None:
    """`<session>:<device>:<kind>[:<token suffix>]` -> (session id, kind); staff and workers -> None."""
    match = IDENTITY.match(identity or "")
    return (match.group(1).lower(), match.group(3).lower()) if match else None


def view_for(track_name: str | None) -> str:
    """Which view a phone camera track carries: `room` for `phone-room` (or `phone-front` from older apps),
    else `main` (`phone-main`, `phone-back` from older apps, or an unnamed track)."""
    return "room" if track_name in PHONE_ROOM_TRACKS else "main"


def camera_for(track_name: str | None) -> str:
    """The placement-reference slot of a phone camera track, as the control plane names it (#115): `front`
    for the room view, `back` for the main view. The names predate the 2026-12-11 role swap (the main view
    is now the front camera): they name the slot, not the lens, so references stored before still match."""
    return "front" if view_for(track_name) == "room" else "back"


def not_muted() -> bool:
    return False


def frame_to_bgr(frame: Any, kinds: Any) -> np.ndarray:
    """One sampled frame as BGR (#127). Streams deliver I420, so frames between samples are never
    converted; a sampled one goes I420 -> BGR in a single OpenCV call. RGB24 (and frames without a
    type: older SDKs, test doubles) and NV12 are read directly; anything else, or odd sizes, goes
    through the SDK's own conversion."""
    import cv2
    kind = getattr(frame, "type", None)
    width, height = frame.width, frame.height
    data = np.frombuffer(frame.data, dtype=np.uint8)
    rgb24 = getattr(kinds, "RGB24", None)
    even = width % 2 == 0 and height % 2 == 0
    if kind is None or kind == rgb24:
        return cv2.cvtColor(data[:width * height * 3].reshape(height, width, 3), cv2.COLOR_RGB2BGR)
    if even and kind == getattr(kinds, "I420", None):
        return cv2.cvtColor(data[:width * height * 3 // 2].reshape(height * 3 // 2, width), cv2.COLOR_YUV2BGR_I420)
    if even and kind == getattr(kinds, "NV12", None):
        return cv2.cvtColor(data[:width * height * 3 // 2].reshape(height * 3 // 2, width), cv2.COLOR_YUV2BGR_NV12)
    converted = frame.convert(rgb24)
    data = np.frombuffer(converted.data, dtype=np.uint8)
    return cv2.cvtColor(data[:converted.width * converted.height * 3].reshape(converted.height, converted.width, 3), cv2.COLOR_RGB2BGR)


def upright(bgr: np.ndarray, rotation: Any) -> np.ndarray:
    """The frame as the camera's user saw it. A phone sends its sensor's landscape buffer with the
    rotation (WebRTC's video-orientation metadata, livekit VideoRotation 0-3 or degrees) that turns it
    upright: held upright, the picture arrives sideways, so faces lie on their side and turning the
    phone moves the picture vertically. Unknown values leave the frame as it is."""
    import cv2
    try:
        value = int(rotation or 0)
    except (TypeError, ValueError):
        return bgr
    quarter = {1: 1, 2: 2, 3: 3, 90: 1, 180: 2, 270: 3}.get(value)
    if quarter is None:
        return bgr
    return cv2.rotate(bgr, (cv2.ROTATE_90_CLOCKWISE, cv2.ROTATE_180, cv2.ROTATE_90_COUNTERCLOCKWISE)[quarter - 1])


def tier0_cost(elapsed: float, tier1_spent: float) -> float:
    """What a Tier 0 sample cost (#154 item 4): the sample's time without the Tier 1 work that ran
    inside it. Tier 1 has its own budget (the load governor); charging it to the pacer backed the
    light checks off whenever Tier 1 ran on their frames."""
    return max(0.0, elapsed - max(0.0, tier1_spent))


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
    """Everything the worker keeps for one session's phone main view (front camera on the candidate, desk and
    laptop screen: screen code and placement)."""
    session_id: str
    track_sid: str
    code: ScreenCodeMonitor
    placement: PlacementMonitor
    reader: QrReader = field(default_factory=QrReader)
    comparator: ViewComparator = field(default_factory=ViewComparator)
    checks: dict[str, tuple[int, Check]] = field(default_factory=dict)
    #: Pre-exam checks only: camera panning and a face counter, created on first use.
    pan: PanEstimator | None = None
    faces: Any = None
    #: Tier 1 detectors for this track (None when Tier 1 is off).
    tier1: TrackTier1 | None = None
    #: Placement-reference slot (camera_for): "back" names the main view's slot.
    camera: str = "back"
    #: True while the phone has muted this track (it shows its room camera for a moment).
    muted: Callable[[], bool] = not_muted


@dataclass
class RoomView:
    """Everything the worker keeps for one session's phone room view (back camera, #115): people
    in the room and its own placement reference. It never sees the screen code."""
    session_id: str
    track_sid: str
    people: RoomPeopleMonitor
    placement: PlacementMonitor
    counter: FaceCounter
    comparator: ViewComparator = field(default_factory=ViewComparator)
    #: Placement-reference slot (camera_for): "front" names the room view's slot.
    camera: str = "front"
    #: True between glances: most phones show this camera for 3-5 s every 45-120 s.
    muted: Callable[[], bool] = not_muted


@dataclass
class LaptopView:
    """Everything the worker keeps for one session's laptop camera."""
    session_id: str
    track_sid: str
    monitor: FacePresenceMonitor
    counter: FaceCounter
    tier1: TrackTier1 | None = None
    #: True while the laptop has muted its camera: a stall (STREAM_STALLED), not a frame without a face (#154).
    muted: Callable[[], bool] = not_muted


@dataclass
class TrackWork:
    """One watched track: its detector loop, the closer for its episodes, and the lock that
    serializes processing (including a frame still running in a worker thread) with cleanup."""
    key: str
    session_id: str
    kind: str
    run: Callable[["TrackWork"], Awaitable[None]]
    closer: Callable[[int], list[Finding]]
    lock: asyncio.Lock = field(default_factory=asyncio.Lock)
    task: asyncio.Task | None = None
    inflight: asyncio.Future | None = None
    failures: int = 0
    retired: bool = False
    tier1: TrackTier1 | None = None
    #: Frame watchdog (stall.py) for watched streams and the LiveKit publication (mute state). Missing
    #: frames are the watchdog's finding only, never fed to the track's detectors (#154 item 1).
    stall: StallMonitor | None = None
    publication: Any = None
    #: Frozen or dark content on a camera track (stall.ContentMonitor, #121); None for other streams.
    content: ContentMonitor | None = None


class AiWorker:
    def __init__(self, config: WorkerConfig, control: ControlPlane | None = None, rtc_module: Any = None) -> None:
        self.config = config
        if config.cv_threads > 0:
            # One OpenCV thread per worker process (#127): the default pool (one thread per core in
            # every process) oversubscribed hosts running a worker per core, 3-6x slower per call.
            import cv2
            cv2.setNumThreads(config.cv_threads)
        #: Exam sharding (#127): sessions this worker watches (rendezvous hash of the session id).
        self._owned: dict[str, bool] = {}
        self.control = control or ControlPlane(config)
        self._rtc = rtc_module
        self.counters: Counter[str] = Counter(samples=0, findings=0)
        #: Flag stills (#107): the triggering frame of each raised finding, sent once the finding is accepted.
        self.stills = StillSink(getattr(self.control, "post_still", None), self.counters)
        #: Findings persist in SQLite (outbox_path, #117) until the control plane settles them.
        self.outbox = Outbox(self.control.post_findings, limit=config.outbox_limit, on_result=self.stills.accepted,
                             path=config.outbox_path)
        still_writes = self.outbox.still_writes()
        if still_writes is not None:
            # Stills persist with their findings (#121), so findings restored after a restart keep their still.
            # Their writes are committed by the outbox's writer thread with the findings, never on the event loop (#126).
            still_writes.on_evicted = lambda ids: self.stills._count("stills.store_evicted", len(ids))
            self.stills.attach(still_writes)
        self.placements: dict[str, int] = {}
        self.tasks: dict[str, TrackWork] = {}
        self.cleanups: set[asyncio.Task] = set()
        #: Sessions the control plane reports as in the exam. Nothing else is analysed.
        self.in_exam: set[str] = set()
        self.exam_closed = False
        self.halt: asyncio.Event | None = None
        self._loop: asyncio.AbstractEventLoop | None = None
        #: Pre-exam check windows and their observations (prechecks.py).
        self.prechecks = CheckTracker()
        #: Some session is still before its exam: poll the state more often.
        self.pre_exam = False
        #: Tier 1: triggered, budgeted detectors (tier1.py). None when switched off.
        self.tier1: Tier1Runtime | None = None
        self._identity_cache: dict[tuple[str, str, int], Any] = {}
        #: Baselines kept by the control plane (baselines.py): upload queue and restore bookkeeping.
        self.baselines = BaselineSync(self.control, self.counters)
        #: Phone placement reference per (session, camera) (the latest acceptance), shared by every view of
        #: that camera's track: the back camera's desk view and the front camera's room view differ (#115).
        self.placement_refs: dict[tuple[str, str], PlacementReference] = {}
        #: Expected desk view missing from the room (desk_view.py, #124): the exam requires the phone
        #: camera (state `phone_camera`), sessions whose loss the server reports itself, and one watch per session.
        self.phone_camera_required = False
        self.desk_view_lost: set[str] = set()
        self.desk_views: dict[str, DeskViewWatch] = {}
        #: The same for the laptop's required streams (#128): which the exam requires (state `laptop_camera`,
        #: `screen`, `microphone`), which the server reports lost per session (`streams_lost`), one watch each.
        self.laptop_required: set[str] = set()
        self.streams_lost: dict[str, set[str]] = {}
        self.track_watches: dict[tuple[str, str], TrackPresenceWatch] = {}
        #: Frame watchdogs per (session, stream), kept across a republish (a new track SID, #128).
        self.stalls: dict[tuple[str, str], StallMonitor] = {}
        #: Load (#154 item 4): does Tier 0 keep its rate, Tier 1's share (the governor), and the behind
        #: signal reported with each state poll (health.py).
        self.load = LoadHealth()
        if config.tier1:
            self.tier1 = Tier1Runtime(
                Tier1Config(fps_budget=config.tier1_fps, risk_threshold=config.tier1_risk, audit_rate=config.audit_rate,
                            audit_period_s=config.audit_period_s, audit_duration_s=config.audit_duration_s,
                            pose_fps_budget=config.tier1_pose_fps, pose_fps_per_track=config.tier1_pose_fps_per_track,
                            pose_fps_max=config.tier1_pose_fps_max, desk_objects_s=config.desk_objects_s, mesh=config.mesh),
                model_dir=config.model_dir, object_model=config.object_model, counters=self.counters)
            # A head-pose baseline derived in the exam (no usable calibration) is stored like the others.
            self.tier1.on_baseline = lambda session_id, baseline: self.baselines.queue(
                session_id, "head_pose", encode_pose(baseline), f"head_pose@{DETECTOR_VERSION}")

    @property
    def rtc(self):
        if self._rtc is None:
            from livekit import rtc
            self._rtc = rtc
        return self._rtc

    def emit(self, findings: list[Finding]) -> None:
        if findings:
            if self.tier1 is not None:
                self.tier1.note(findings)
            self.counters["findings"] += len(findings)
            for finding in findings:
                self.counters[f"finding.{finding.type}.{finding.phase}"] += 1
                # Session ids only at DEBUG: INFO carries aggregate counters (see stats()).
                log.debug("finding", extra={"session_id": finding.session_id, "type": finding.type, "phase": finding.phase})
            self.outbox.put(findings)

    def authorized(self, session_id: str) -> bool:
        return not self.exam_closed and session_id in self.in_exam

    def owns(self, session_id: str) -> bool:
        """True when this worker's shard watches the session (always, unsharded)."""
        if self.config.shard_count <= 1:
            return True
        owned = self._owned.get(session_id)
        if owned is None:
            if len(self._owned) > 100_000:
                self._owned.clear()
            owned = self._owned[session_id] = shard_of(session_id, self.config.shard_count) == self.config.shard_index
        return owned

    def room_options_auto_subscribe(self) -> bool:
        """An unsharded worker takes every track; a shard subscribes only to its own sessions' tracks."""
        return self.config.shard_count <= 1

    def _close_exam(self) -> None:
        """The exam closed: stop watching. Safe to call from worker threads."""
        if self.exam_closed:
            return
        self.exam_closed = True
        if self.tier1 is not None:
            self.tier1.clear()  # biometric templates are deleted at exam close
        self.baselines.clear()
        self.placement_refs.clear()
        self.stills.close()
        log.info("exam closed: worker stopping")
        if self.halt is not None and self._loop is not None:
            self._loop.call_soon_threadsafe(self.halt.set)

    def stats(self) -> dict[str, Any]:
        extra = {}
        if self.tier1 is not None:
            extra = {"tier1_admitted": self.tier1.scheduler.admitted, "tier1_skipped": self.tier1.scheduler.skipped,
                     "tier1_templates": len(self.tier1.templates), "tier1_audits": len(self.tier1.scheduler.audits)}
        load = self.load.report()
        return {**self.counters, "tracks": len(self.tasks), "sessions_in_exam": len(self.in_exam),
                "outbox_pending": len(self.outbox), "outbox_sent": self.outbox.sent, "outbox_dropped": self.outbox.dropped,
                "outbox_rejected": self.outbox.rejected, "health_behind": load["behind"], "health_tier0_ratio": load["tier0_ratio"],
                "health_loop_lag_ms": load["loop_lag_ms"], "tier1_scale": load["tier1_scale"], **extra}

    def health(self) -> dict[str, Any]:
        """This worker's (shard's) load signal (#154 item 4), sent with each state poll."""
        return self.load.report()

    def load_tick(self, lag: float) -> None:
        """Once a second (the watchdog): the governor sets Tier 1's share from how well Tier 0 keeps its
        rate, and the behind signal follows (health.py)."""
        was = self.load.behind
        scale = self.load.tick(time.monotonic(), lag)
        if self.tier1 is not None:
            self.tier1.scheduler.scale = scale
        if self.load.behind != was:
            self.counters["health.behind" if self.load.behind else "health.caught_up"] += 1
            log.warning("worker behind: light checks first, Tier 1 reduced" if self.load.behind else "worker caught up",
                        extra={**self.load.report(), "shard": self.config.shard_index, "shards": self.config.shard_count})

    # ------------------------------------------------------------ main loop

    async def run(self, stop: asyncio.Event) -> None:
        self._loop = asyncio.get_running_loop()
        self.halt = asyncio.Event()
        drained = asyncio.Event()
        relay = asyncio.create_task(self._relay(stop, self.halt))
        outbox = asyncio.create_task(self.outbox.run(drained))
        stills = asyncio.create_task(self.stills.run(drained))
        poller = asyncio.create_task(self._poll_state(self.halt))
        watchdog = asyncio.create_task(self._watchdog(self.halt))
        try:
            # Know who is in the exam (and that it is open) before watching anyone.
            await self.refresh_state()
            if not self.halt.is_set() and not self.exam_closed:
                await self._room_loop(self.halt)
        finally:
            self.halt.set()
            for key in list(self.tasks):
                self._stop_track(key)
            poller.cancel()
            watchdog.cancel()
            relay.cancel()
            if self.cleanups:
                await asyncio.wait(set(self.cleanups), timeout=10.0)
            closing = now_ms()
            for watch in [*self.desk_views.values(), *self.track_watches.values()]:
                self.emit(watch.close(closing))
            self.desk_views.clear()
            self.track_watches.clear()
            for monitor in self.stalls.values():
                self.emit(monitor.close(monitor.detached_at or closing))
            self.stalls.clear()
            drained.set()
            try:
                await asyncio.wait_for(outbox, timeout=5.0)
            except asyncio.TimeoutError:
                log.warning("outbox not drained at shutdown", extra={"pending": len(self.outbox)})
            try:
                await asyncio.wait_for(stills, timeout=5.0)
            except asyncio.TimeoutError:
                log.warning("stills not sent at shutdown", extra={"pending": len(self.stills)})
            # Frames leave memory; stored stills, like undelivered findings, stay for the next start
            # (both were already deleted if the exam closed).
            self.stills.release()
            # Undelivered findings stay in the persistent outbox for the next start.
            self.outbox.shutdown()
            if not self.exam_closed and self.baselines.pending:
                # Baselines derived just before a stop must reach the control plane, or the next worker lacks them.
                try:
                    await asyncio.wait_for(asyncio.to_thread(self.baselines.flush), timeout=5.0)
                except Exception as error:
                    log.warning("baselines not stored at shutdown", extra={"error": type(error).__name__})
            if self.tier1 is not None:
                self.tier1.clear()
            self.baselines.clear()
            self.placement_refs.clear()
            log.info("stopped", extra=self.stats())

    @staticmethod
    async def _relay(stop: asyncio.Event, halt: asyncio.Event) -> None:
        await stop.wait()
        halt.set()

    async def _room_loop(self, stop: asyncio.Event) -> None:
        attempt = 0
        while not stop.is_set():
            room = None
            try:
                grant = await asyncio.to_thread(self.control.media_token)
                room = self.rtc.Room()
                disconnected = asyncio.Event()
                self._wire(room, disconnected)
                url = self.config.livekit_url or grant["url"]
                if self.room_options_auto_subscribe():
                    await room.connect(url, grant["token"])
                else:
                    # A shard (#127) never receives (or decodes) another shard's tracks.
                    await room.connect(url, grant["token"], self.rtc.RoomOptions(auto_subscribe=False))
                log.info("joined exam room", extra={"shard": self.config.shard_index, "shards": self.config.shard_count})
                attempt = 0
                for participant in room.remote_participants.values():
                    for publication in participant.track_publications.values():
                        if publication.track is not None:
                            self._track_subscribed(publication.track, publication, participant)
                        elif not self.room_options_auto_subscribe():
                            self._track_published(publication, participant)
                waiter = asyncio.create_task(disconnected.wait())
                stopper = asyncio.create_task(stop.wait())
                await asyncio.wait({waiter, stopper}, return_when=asyncio.FIRST_COMPLETED)
                waiter.cancel()
                stopper.cancel()
            except ExamClosed:
                self._close_exam()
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
            if stop.is_set() or self.exam_closed:
                return
            attempt += 1
            delay = random.uniform(0, min(30.0, 2 ** attempt))
            try:
                await asyncio.wait_for(stop.wait(), timeout=delay)
            except asyncio.TimeoutError:
                pass

    def _wire(self, room, disconnected: asyncio.Event) -> None:
        room.on("track_subscribed", self._track_subscribed)
        if not self.room_options_auto_subscribe():
            room.on("track_published", self._track_published)
        room.on("track_unsubscribed", lambda track, publication, participant: self._stop_track(publication.sid))
        room.on("participant_disconnected", lambda participant: [self._stop_track(p.sid) for p in participant.track_publications.values()])
        room.on("disconnected", lambda *args: disconnected.set())

    async def refresh_state(self) -> None:
        """Apply the control plane's view of the exam: who is in it, accepted placements, closure.
        The poll carries this worker's load signal (#154 item 4: ControlPlane.state reads `health`)."""
        try:
            self.control.health = self.health()
        except AttributeError:  # a control that takes no attributes (tests): nothing to report
            pass
        try:
            state = await asyncio.to_thread(self.control.state)
        except ExamClosed:
            self._close_exam()
            return
        except Exception as error:
            self.counters["state_poll_failures"] += 1
            log.debug("state poll failed", extra={"error": type(error).__name__})
            return
        if not isinstance(state, dict):
            self.counters["state_poll_failures"] += 1
            return
        self.apply_state(state)
        await self.restore_baselines(state)
        await self.post_checks()
        await self.flush_baselines()

    async def restore_baselines(self, state: dict[str, Any]) -> None:
        """Fetch the baselines the control plane holds for listed sessions that this worker lacks
        (after a restart: every session that already did its checks)."""
        if self.exam_closed:
            return
        rows = [row for row in state.get("sessions", []) if isinstance(row, dict)]
        for session_id in self.baselines.missing(rows):
            try:
                found = await asyncio.to_thread(self.baselines.fetch, session_id)
            except ExamClosed:
                self._close_exam()
                return
            except Exception as error:
                self.counters["baseline.fetch_failures"] += 1
                log.debug("baseline fetch failed", extra={"error": type(error).__name__})
                continue
            self.apply_baselines(session_id, found)

    def apply_baselines(self, session_id: str, rows: list[dict[str, Any]]) -> None:
        """Use restored baselines. A baseline this worker derived itself is never replaced."""
        for row in rows:
            kind, data = row.get("kind"), row.get("data")
            if kind == "identity_template" and self.tier1 is not None:
                template = decode_template(data)
                if template is not None and session_id not in self.tier1.templates:
                    self.tier1.templates.enroll(session_id, template)
                    self.counters["baseline.restored.identity_template"] += 1
            elif kind == "head_pose" and self.tier1 is not None:
                baseline = decode_pose(data)
                if baseline is not None and session_id not in self.tier1.baselines:
                    self.tier1.baselines[session_id] = baseline
                    self.counters["baseline.restored.head_pose"] += 1
            elif kind == "placement_reference":
                camera = "front" if row.get("camera") == "front" else "back"
                reference = decode_reference(data, row.get("accepted_at"))
                current = self.placement_refs.get((session_id, camera))
                if reference is not None and (current is None or reference.accepted_at > current.accepted_at):
                    self.placement_refs[(session_id, camera)] = reference
                    self.counters[f"baseline.restored.{slot_of(kind, camera)}"] += 1

    async def flush_baselines(self) -> None:
        if self.exam_closed or not self.baselines.pending:
            return
        try:
            await asyncio.to_thread(self.baselines.flush)
        except ExamClosed:
            self._close_exam()

    async def post_checks(self) -> None:
        """Evaluate submitted check windows and post their verdicts, each bound to its attempt and
        window start. Refusals that retrying cannot fix (already decided, redone, a stale attempt,
        unknown) are dropped; other failures retry."""
        if self.tier1 is not None:
            for window in self.prechecks.calibrations_due(now_ms()):
                assert window.ended_at is not None
                # Short of head poses: keep collecting a little longer (tier1.calibration_end).
                end = self._calibration_end(window)
                if end is None:
                    continue
                baseline = self.tier1.calibrate(window.session_id, window.started_at, end)
                if baseline is not None:
                    self.baselines.queue(window.session_id, "head_pose", encode_pose(baseline), f"head_pose@{DETECTOR_VERSION}")
                self.prechecks.mark_calibrated(window)
        for window, observations in self.prechecks.due(now_ms()):
            if window.step == "gaze_calibration":
                poses = None
                if self.tier1 is not None:
                    end = self._calibration_end(window)
                    if end is None:
                        continue  # still collecting head poses: evaluate later
                    poses = self.tier1.window_poses(window.session_id, window.started_at, end)
                verdict, reasons = evaluate_gaze(observations, poses)
                if self.tier1 is not None and window.session_id not in self.tier1.baselines:
                    # No head-pose baseline: LOOKING_AWAY needs one. Say so; Tier 1 retries in the exam.
                    verdict = "review"
                    reasons = (["no_pose_baseline", "baseline_retry_in_exam"] + [r for r in reasons if r != "head_movement"])[:10]
            else:
                verdict, reasons = evaluate(window.step, observations, window.motion)
            if window.step == "id_face" and self.tier1 is not None:
                verdict, reasons = await self._identity_verdict(window, verdict, reasons)
            try:
                await asyncio.to_thread(self.control.post_check_result, window.session_id, window.step, verdict, reasons, CHECK_DETECTOR,
                                        attempt=window.attempt, started_at=window.server_started_at)
                self.counters[f"check.{window.step}.{verdict}"] += 1
                self.prechecks.mark_posted(window)
            except ExamClosed:
                self._close_exam()
                return
            except ControlError as error:
                if error.status in (400, 404, 409):
                    self.prechecks.mark_posted(window)
                self.counters["check_post_failures"] += 1
                log.debug("check verdict refused", extra={"status": error.status, "step": window.step})
            except Exception as error:
                self.counters["check_post_failures"] += 1
                log.debug("check verdict failed", extra={"error": type(error).__name__})

    def _calibration_end(self, window) -> int | None:
        """A gaze_calibration window's effective end (None: still collecting head poses)."""
        assert self.tier1 is not None and window.ended_at is not None
        if window.session_id in self.tier1.baselines:
            return window.ended_at
        return self.tier1.calibration_end(window.session_id, window.started_at, window.ended_at, now_ms())

    async def _identity_verdict(self, window, verdict: str, reasons: list[str]) -> tuple[str, list[str]]:
        """Fold the ID-photo comparison into the id_face verdict: it can turn a pass into review,
        never into fail. Computed once per window (the selfie embeddings are consumed)."""
        cached = self._identity_cache.get(window.key)
        if cached is None:
            still = None
            try:
                still = await asyncio.to_thread(self.control.check_still, window.session_id, "id_face")
            except ExamClosed:
                self._close_exam()
            except Exception as error:
                self.counters["check_still_failures"] += 1
                log.debug("check still unavailable", extra={"error": type(error).__name__})
            before = self.tier1.templates.get(window.session_id)
            try:
                cached = await asyncio.to_thread(self.tier1.id_face, window.session_id, window.started_at, window.ended_at, still)
                enrolled = self.tier1.templates.get(window.session_id)
                if enrolled is not None and enrolled is not before:
                    self.baselines.queue(window.session_id, "identity_template", encode_template(enrolled), f"identity@{DETECTOR_VERSION}")
            except Exception as error:  # a broken model must not block the verdict
                self.counters["identity_failures"] += 1
                log.warning("identity check failed", extra={"error": type(error).__name__})
                cached = None
            self._identity_cache = {k: v for k, v in self._identity_cache.items() if k in self.prechecks.windows}
            self._identity_cache[window.key] = cached if cached is not None else False
        if not cached:
            return verdict, (reasons + ["identity_unchecked"])[:10]
        if verdict == "pass" and cached.verdict != "pass":
            verdict = "review"
        return verdict, (reasons + cached.reasons)[:10]

    def apply_state(self, state: dict[str, Any]) -> None:
        if state.get("status") != "OPEN":
            self._close_exam()
            return
        current: set[str] = set()
        listed_rows = state.get("sessions")
        # A shard keeps only its own sessions, even if the server listed them all (#127): baselines,
        # check windows, Tier 1 and the desk-view watch then follow the shard too.
        sessions = [row for row in listed_rows if isinstance(row, dict) and isinstance(row.get("session_id"), str)
                    and self.owns(row["session_id"])] if isinstance(listed_rows, list) else []
        for row in sessions:
            session_id = row.get("session_id")
            if not isinstance(session_id, str):
                continue
            accepted = row.get("placement_accepted_at")
            if isinstance(accepted, (int, float)) and not isinstance(accepted, bool) and math.isfinite(accepted) and accepted > 0:
                self.placements[session_id] = int(accepted)
            # in_exam is authoritative; without it only a session observed and desired IN_EXAM counts.
            in_exam = row.get("in_exam")
            if in_exam is None:
                in_exam = row.get("lifecycle") == "IN_EXAM" and row.get("desired", "IN_EXAM") == "IN_EXAM"
            if in_exam is True:
                current.add(session_id)
        self.prechecks.apply(sessions, state.get("server_time"), now_ms())
        listed_all = {row["session_id"] for row in sessions if isinstance(row.get("session_id"), str)}
        self.baselines.forget(listed_all)
        for key in [k for k in self.placement_refs if k[0] not in listed_all]:
            del self.placement_refs[key]
        if self.tier1 is not None:
            risks = {row["session_id"]: float(row["risk"]) for row in sessions
                     if isinstance(row.get("session_id"), str) and isinstance(row.get("risk"), (int, float))}
            listed = {row["session_id"] for row in sessions if isinstance(row.get("session_id"), str)}
            self.tier1.update(risks, current, listed)
        self.pre_exam = any(row.get("in_exam") is False for row in sessions)
        self.phone_camera_required = state.get("phone_camera") is True
        self.desk_view_lost = {row["session_id"] for row in sessions
                               if isinstance(row.get("session_id"), str) and row.get("desk_view_lost") is True}
        self.laptop_required = {stream for stream, flag in (("laptop:camera", "laptop_camera"), ("laptop:screen_share", "screen"),
                                                            ("laptop:microphone", "microphone")) if state.get(flag) is True}
        self.streams_lost = {row["session_id"]: {s for s in row["streams_lost"] if isinstance(s, str)} for row in sessions
                             if isinstance(row.get("session_id"), str) and isinstance(row.get("streams_lost"), list)}
        left = self.in_exam - current
        self.in_exam = current
        for work in list(self.tasks.values()):
            if work.session_id in left:
                # Out of the exam (paused, ended, back to checks): close what is open, keep the track.
                self._spawn(self._close_work(work))

    async def _poll_state(self, stop: asyncio.Event) -> None:
        last_stats = time.monotonic()
        while not stop.is_set():
            try:
                busy = self.pre_exam or self.prechecks.active
                interval = min(self.config.state_poll_s, self.config.check_poll_s) if busy else self.config.state_poll_s
                await asyncio.wait_for(stop.wait(), timeout=interval)
            except asyncio.TimeoutError:
                pass
            if stop.is_set():
                return
            try:
                await self.refresh_state()
            except asyncio.CancelledError:
                raise
            except Exception as error:
                # A bug or a malformed state must not end polling for good: the worker would keep
                # stale in-exam sessions and check windows forever. Log and poll again.
                self.counters["state_poll_errors"] += 1
                log.warning("state poll error", extra={"error": type(error).__name__})
            if time.monotonic() - last_stats >= self.config.stats_interval_s:
                last_stats = time.monotonic()
                log.info("worker stats", extra=self.stats())

    # ------------------------------------------------------------ tracks

    def _track_published(self, publication, participant) -> None:
        """Sharded worker (#127): subscribe to a track only when its session belongs to this shard."""
        who = parse_identity(participant.identity)
        if who is None or self.exam_closed or not self.owns(who[0]):
            return
        try:
            publication.set_subscribed(True)
        except Exception as error:
            self.counters["subscribe_failures"] += 1
            log.debug("subscribe failed", extra={"error": type(error).__name__})

    def _track_subscribed(self, track, publication, participant) -> None:
        who = parse_identity(participant.identity)
        if who is None or publication.sid in self.tasks or self.exam_closed:
            return
        session_id, kind = who
        if not self.owns(session_id):
            return
        rtc = self.rtc
        source = publication.source
        if kind == "laptop" and source == rtc.TrackSource.SOURCE_CAMERA:
            laptop = LaptopView(session_id, publication.sid, FacePresenceMonitor(session_id, publication.sid), FaceCounter(self.config.model_dir),
                                muted=lambda: bool(getattr(publication, "muted", False)))
            laptop.tier1 = TrackTier1(self.tier1, session_id, publication.sid, "laptop:camera") if self.tier1 is not None else None
            log.debug("watching laptop camera", extra={"session_id": session_id, "backend": laptop.counter.backend})
            work = self._start(publication.sid, session_id, "laptop:camera",
                               lambda work: self._video(work, track, lambda frame, at, tier0=True: self.laptop_frame(laptop, frame, at, tier0)),
                               lambda at: laptop.monitor.close(at) + (laptop.tier1.close(at) if laptop.tier1 else []), laptop.tier1)
            # No frames is a stall, not "no face" (#154 item 1): FACE_ABSENT needs frames seen without one.
            self._watch(work, publication)
        elif kind == "phone" and source == rtc.TrackSource.SOURCE_CAMERA and view_for(getattr(publication, "name", None)) == "room":
            # The room view (#115): people and its own placement reference; no screen code, no pre-exam checks.
            room = RoomView(session_id, publication.sid, RoomPeopleMonitor(session_id, publication.sid),
                            PlacementMonitor(session_id, publication.sid, stream="phone:front"), FaceCounter(self.config.model_dir),
                            muted=lambda: bool(getattr(publication, "muted", False)))
            room.placement.baseline_at = self.placements.get(session_id, 0)
            log.debug("watching phone room view", extra={"session_id": session_id})
            self._start(publication.sid, session_id, "phone:front",
                        lambda work: self._video(work, track, lambda frame, at, tier0=True: self.room_frame(room, frame, at, tier0)),
                        lambda at: room.people.close(at) + room.placement.close(at))
        elif kind == "phone" and source == rtc.TrackSource.SOURCE_CAMERA:
            view = PhoneView(session_id, publication.sid, ScreenCodeMonitor(session_id, publication.sid), PlacementMonitor(session_id, publication.sid),
                             muted=lambda: bool(getattr(publication, "muted", False)))
            view.placement.baseline_at = self.placements.get(session_id, 0)
            view.tier1 = TrackTier1(self.tier1, session_id, publication.sid, "phone:camera") if self.tier1 is not None else None
            log.debug("watching phone camera", extra={"session_id": session_id})
            work = self._start(publication.sid, session_id, "phone:camera",
                               lambda work: self._video(work, track, lambda frame, at, tier0=True: self.phone_frame(view, frame, at, tier0)),
                               lambda at: view.code.close(at) + view.placement.close(at) + (view.tier1.close(at) if view.tier1 else []),
                               view.tier1)
            # No frames is a stall, not a missing screen code (#154 item 1).
            self._watch(work, publication)
        elif kind == "laptop" and source == getattr(rtc.TrackSource, "SOURCE_SCREENSHARE", None):
            # Not analysed; only watched, so a frozen or muted screen share is reported. Frame arrival
            # is all the watchdog needs: take the lowest simulcast layer, not 1280x720 (#127).
            low = getattr(getattr(rtc, "VideoQuality", None), "VIDEO_QUALITY_LOW", None)
            if low is not None and hasattr(publication, "set_video_quality"):
                try:
                    publication.set_video_quality(low)
                except Exception as error:
                    log.debug("screen share quality not set", extra={"error": type(error).__name__})
            work = self._start(publication.sid, session_id, "laptop:screen_share", lambda work: self._drain(work, track), lambda at: [])
            self._watch(work, publication)
        elif kind == "laptop" and source == rtc.TrackSource.SOURCE_MICROPHONE:
            monitor = SpeechMonitor(session_id, AUDIO_RATE, publication.sid)
            if self.tier1 is not None:
                # The laptop camera's lip check reads when this microphone heard speech (lips.py).
                monitor.timeline = self.tier1.timeline(session_id, publication.sid)
            # Digital silence (OS mute, hardware switch) on a published, unmuted mic (#128).
            silence = SilenceMonitor(session_id, publication.sid)
            log.debug("listening to laptop microphone", extra={"session_id": session_id})
            work = self._start(publication.sid, session_id, "laptop:microphone", lambda work: self._audio(work, track, monitor, silence),
                               lambda at: monitor.close(at) + silence.close(at))
            # Muted in LiveKit or no audio arriving (#128).
            self._watch(work, publication)
        else:
            return
        self.counters[f"tracks.{kind}"] += 1

    def laptop_frame(self, view: LaptopView, frame: np.ndarray, at: int, tier0: bool = True) -> list[Finding]:
        """One webcam frame: Tier 0 face count (sampled frames), Tier 1 when triggered (tier1.py),
        and check observations while a window is open."""
        session_id = view.session_id
        authorized = self.authorized(session_id)
        watching = self.prechecks.watching(session_id, "laptop:camera")
        out: list[Finding] = []
        live = None
        if view.tier1 is not None:
            steps = self.prechecks.open_steps(session_id, "laptop:camera") if watching else set()
            found, live = view.tier1.frame(frame, at, authorized, steps)
            out += found
        id_face = watching and view.tier1 is not None and "id_face" in steps
        if id_face and live is not None:
            # With Tier 1, the ID card's printed photo is not a second person; a much smaller face
            # not on a detected card is unverified (review, never fail).
            self.prechecks.record(session_id, "laptop:camera", Observation(at, live, unverified=view.tier1.unverified_faces))
        if tier0:
            detect = getattr(view.counter, "detect", None)
            count, score, rows = detect(frame) if detect is not None else (*view.counter.count(frame), None)
            if view.tier1 is not None:
                view.tier1.note_faces(at, count)  # a face back or a new face: identity re-check at once
            if watching and not id_face:
                # An id_face window never takes the raw Tier 0 count: it counts the card's photo as a face.
                self.prechecks.record(session_id, "laptop:camera", Observation(at, live if live is not None else count))
            if authorized and not view.muted():
                # A frame that still arrives while the camera is muted is not the camera's view (#154).
                out = view.monitor.observe(at, count, score) + out
                if view.tier1 is not None:
                    # Looking away, eyes and lips on every Tier 0 sample (tier1.TrackTier1.tier0).
                    out += view.tier1.tier0(frame, at, rows, authorized)
        return out

    def phone_frame(self, view: PhoneView, frame: np.ndarray, at: int, tier0: bool = True) -> list[Finding]:
        """One phone frame: exam findings while in the exam, check observations while a window is open."""
        authorized = self.authorized(view.session_id)
        out = self.phone_sample(view, frame, at) if authorized and tier0 else []
        if tier0 and self.prechecks.watching(view.session_id, "phone:camera"):
            self.phone_check_sample(view, frame, at)
        if view.tier1 is not None:
            out += view.tier1.frame(frame, at, authorized, set(), muted=view.muted())[0]
        return out

    def phone_check_sample(self, view: PhoneView, frame: np.ndarray, at: int) -> None:
        """Pre-exam check observation: pan since the last frame, faces, and (placement) the screen code."""
        if view.pan is None:
            view.pan = PanEstimator()
        if view.faces is None:
            view.faces = FaceCounter(self.config.model_dir)
        pan = view.pan.update(frame, at)
        tilt = view.pan.last_tilt
        faces, _ = view.faces.count(frame)
        code_valid = None
        steps = self.prechecks.steps(view.session_id, "phone:camera")
        # A thumbnail for the room scan's loop closure (#151): only while a room scan is listed.
        signature = view_signature(frame) if "room_scan" in steps else None
        if "placement" in steps:
            code = view.reader.read(frame)
            if code:
                try:
                    code_valid = bool(self.control.check_code(view.session_id, code, at).get("valid"))
                except ExamClosed:
                    self._close_exam()
                except Exception as error:
                    self.counters["verifier_unavailable"] += 1
                    log.debug("screen code check failed", extra={"error": type(error).__name__})
        self.prechecks.record(view.session_id, "phone:camera", Observation(at, faces, pan, code_valid, view=signature, tilt_deg=tilt))

    def phone_sample(self, view: PhoneView, frame: np.ndarray, at: int) -> list[Finding]:
        """One phone frame: screen code, then placement. Runs in a worker thread."""
        out: list[Finding] = []
        accepted = self.placements.get(view.session_id, 0)
        if accepted > view.placement.baseline_at:
            out += view.placement.rebaseline(accepted)
            view.code.rebaseline(at)
        code = view.reader.read(frame)
        check = None
        unavailable = False
        if code:
            cached = view.checks.get(code)
            if cached and cache_fresh(cached[0], cached[1], at, CODE_CACHE_MS):
                check = cached[1]
            else:
                try:
                    result = self.control.check_code(view.session_id, code, at)
                    check = Check(bool(result.get("valid")), bool(result.get("stale")))
                    view.checks = {k: v for k, v in view.checks.items() if at - v[0] < CODE_CACHE_MS}
                    view.checks[code] = (at, check)
                except ExamClosed:
                    self._close_exam()
                    unavailable = True
                except Exception as error:
                    # The verifier is unavailable: a degraded observation, never "no code seen".
                    unavailable = True
                    self.counters["verifier_unavailable"] += 1
                    log.debug("screen code check failed", extra={"error": type(error).__name__})
        out += view.code.observe(at, code, check, unavailable=unavailable)
        if view.muted():
            # The phone is showing its room camera for a moment: this track's frames are not the main view.
            # The screen-code timer above keeps running (45 s covers a glance); placement waits.
            view.placement.pause()
            return out
        # The badge rotates its code by design: its area never counts as a placement change.
        if view.placement.needs_reference:
            self.take_reference(view, frame, view.reader.badge)
        else:
            changed, confidence = view.comparator.changed(frame, view.reader.badge)
            out += view.placement.observe(at, changed, confidence)
        return out

    def room_frame(self, view: RoomView, frame: np.ndarray, at: int, tier0: bool = True) -> list[Finding]:
        """One frame of the phone's room view (back camera, #115): people in the room, then its
        placement. Only in the exam, and nothing while the phone has the camera muted between glances
        (whatever frames still arrive then are not the room). A covered but unmuted camera is judged:
        its view changed."""
        if not tier0 or not self.authorized(view.session_id):
            return []
        if view.muted():
            view.placement.pause()
            return view.people.pause(at)
        count, score = view.counter.count(frame)
        out = view.people.observe(at, count, score)
        accepted = self.placements.get(view.session_id, 0)
        if accepted > view.placement.baseline_at:
            out += view.placement.rebaseline(accepted)
        if view.placement.needs_reference:
            self.take_reference(view, frame)
        else:
            changed, confidence = view.comparator.changed(frame)
            out += view.placement.observe(at, changed, confidence)
        return out

    def take_reference(self, view: PhoneView | RoomView, frame: np.ndarray, ignore=None) -> None:
        """A phone camera's reference: the stored one for its camera and the current placement acceptance
        (after a restart or a phone reconnect), else this frame, which is then stored for the next worker."""
        accepted = view.placement.baseline_at
        key = (view.session_id, view.camera)
        stored = self.placement_refs.get(key)
        if stored is not None and stored.accepted_at == accepted:
            try:
                view.comparator.load_reference(stored.image, stored.ignore_box, stored.frame_width)
                view.placement.needs_reference = False
                self.counters["placement.reference_reused"] += 1
                return
            except ValueError:
                self.counters["placement.reference_unusable"] += 1
        view.comparator.set_reference(frame, ignore)
        view.placement.needs_reference = False
        exported = view.comparator.export_reference()
        if exported is None:
            return
        image, box, width = exported
        reference = PlacementReference(image, tuple(int(v) for v in box) if box is not None else None, width, accepted)
        self.placement_refs[key] = reference
        try:
            self.baselines.queue(view.session_id, "placement_reference", encode_reference(reference),
                                 f"phone_placement@{DETECTOR_VERSION}", accepted_at=accepted, camera=view.camera)
        except ValueError:
            self.counters["placement.reference_unencodable"] += 1

    def _start(self, key: str, session_id: str, kind: str, run: Callable[[TrackWork], Awaitable[None]],
               closer: Callable[[int], list[Finding]], tier1: TrackTier1 | None = None) -> TrackWork:
        work = TrackWork(key, session_id, kind, run, closer, tier1=tier1)
        self.tasks[key] = work
        work.task = asyncio.create_task(self._supervise(work))
        return work

    def _watch(self, work: TrackWork, publication: Any) -> None:
        """Give a watched track a frame watchdog (stall.py); its episode closes with the track's."""
        if work is None or work.kind not in WATCHED:  # tests may stub _start
            return
        # One monitor per session and stream, kept across a republish (#128): toggling the track
        # (unpublish, publish again under a new SID) neither resets its mute history nor ends its episode.
        stall = self.stalls.get((work.session_id, work.kind))
        if stall is None:
            stall = self.stalls[(work.session_id, work.kind)] = StallMonitor(work.session_id, work.key, work.kind)
        stall.attach(work.key)
        work.stall = stall
        work.publication = publication
        closer = work.closer

        def close(at: int) -> list[Finding]:
            # The session left the exam: the episode ends now. The track went away: kept for a republish
            # (watch_tick ends it after REPUBLISH_KEEP_MS).
            if self.authorized(work.session_id) and not self.exam_closed:
                if stall.track_sid == work.key:
                    stall.detach(at)
                return closer(at)
            return closer(at) + (stall.close(at) if stall.track_sid == work.key else [])

        work.closer = close
        if work.kind in CONTENT_WATCHED:
            # Frozen or dark content (#121): a separate check with its own episode and reason.
            content = work.content = ContentMonitor(work.session_id, work.key, work.kind)
            watched = work.closer
            work.closer = lambda at: watched(at) + content.close(at)

    async def _watchdog(self, stop: asyncio.Event) -> None:
        while not stop.is_set():
            woke = time.monotonic() + TICK_S
            try:
                await asyncio.wait_for(stop.wait(), timeout=TICK_S)
            except asyncio.TimeoutError:
                pass
            if stop.is_set():
                return
            try:
                await self.watch_tick(now_ms())
            except Exception as error:
                self.counters["watchdog_errors"] += 1
                log.warning("watchdog error", extra={"error": type(error).__name__})
            try:
                # How late this tick ran: the stall checks share the event loop with every track (#154).
                self.load_tick(max(0.0, time.monotonic() - woke))
            except Exception as error:
                self.counters["load_errors"] += 1
                log.warning("load governor error", extra={"error": type(error).__name__})

    async def watch_tick(self, at: int) -> None:
        """One watchdog pass: STREAM_STALLED for muted or frame-less watched tracks. The missing time is
        the stall's alone (#154 item 1). A track busy processing a frame is not stalled: skipped."""
        attached: set[int] = set()
        for work in list(self.tasks.values()):
            if work.stall is None or work.retired:
                continue
            attached.add(id(work.stall))
            if work.lock.locked():
                continue
            async with work.lock:
                authorized = self.authorized(work.session_id)
                muted = bool(getattr(work.publication, "muted", False))
                if work.stall.detached_at is not None:
                    work.stall.attach(work.key)  # back after a detector restart
                # Missing or muted frames are a stream problem: STREAM_STALLED (no_frames, muted, muted_often,
                # low_rate), and the server's STREAM_LOST and media-outage alarm. They are not fed to the face
                # or screen-code detectors (#154 item 1): in AWS campaign 2 that flagged FACE_ABSENT and
                # SCREEN_CODE_MISSING on every candidate of a LiveKit restart, and at stream start and teardown.
                findings = work.stall.tick(at, authorized, muted)
                if not authorized and work.content is not None:
                    # Out of the exam (paused, ended): the content check starts over (#133), so a pause is
                    # never counted as frozen time; within the exam a gap between samples is.
                    findings = findings + work.content.close(at)
                if findings:
                    self.counters[f"stalled.{work.kind}"] += sum(1 for f in findings if f.type == "STREAM_STALLED" and f.phase == "start")
                self.emit(findings)
        self.emit(self.orphan_tick(at, attached))
        self.emit(self.desk_view_tick(at))

    def orphan_tick(self, at: int, attached: set[int]) -> list[Finding]:
        """Watchdogs whose track went away (#128): an open episode waits REPUBLISH_KEEP_MS for a republish of
        the same session and stream, then ends when the track went away; the monitor is dropped once its
        session is out of the exam."""
        out: list[Finding] = []
        for key, monitor in list(self.stalls.items()):
            if id(monitor) in attached:
                continue
            if monitor.detached_at is None:
                monitor.detached_at = at
            gone = monitor.detached_at
            if monitor.stalled and (not self.authorized(key[0]) or at - gone >= REPUBLISH_KEEP_MS):
                out += monitor.close(gone)
            if not self.authorized(key[0]):
                del self.stalls[key]
        return out

    def desk_view_tick(self, at: int) -> list[Finding]:
        """Expected desk view missing (desk_view.py): for each session in the exam, or with an episode
        still open, whether a desk-view (`phone:camera`) track is subscribed right now."""
        present = {work.session_id for work in self.tasks.values() if work.kind == "phone:camera" and not work.retired}
        out: list[Finding] = []
        for session_id in self.in_exam | set(self.desk_views):
            watch = self.desk_views.setdefault(session_id, DeskViewWatch(session_id))
            expected = self.phone_camera_required and self.authorized(session_id)
            found = watch.tick(at, expected, session_id in present, session_id in self.desk_view_lost)
            if found:
                self.counters["stalled.desk_view_missing"] += sum(1 for f in found if f.phase == "start")
            out += found
            if not expected and not watch.missing:
                del self.desk_views[session_id]
        # The laptop's required streams (#128): the same check, quiet for streams the server reports lost.
        live = {(work.session_id, work.kind) for work in self.tasks.values() if work.kind in LAPTOP_STREAMS and not work.retired}
        keys = {(session_id, stream) for session_id in self.in_exam for stream in self.laptop_required} | set(self.track_watches)
        for key in keys:
            session_id, stream = key
            watch = self.track_watches.setdefault(key, TrackPresenceWatch(session_id, stream))
            expected = stream in self.laptop_required and self.authorized(session_id)
            found = watch.tick(at, expected, key in live, stream in self.streams_lost.get(session_id, ()))
            if found:
                self.counters["stalled.laptop_stream_missing"] += sum(1 for f in found if f.phase == "start")
            out += found
            if not expected and not watch.missing:
                del self.track_watches[key]
        return out

    async def _drain(self, work: TrackWork, track) -> None:
        """Consume a track's frames only to feed the watchdog."""
        stream = self.rtc.VideoStream(track, capacity=1)
        try:
            async for _event in stream:
                if work.stall is not None:
                    work.stall.frame(now_ms())
        finally:
            try:
                await stream.aclose()
            except Exception:
                pass

    def _spawn(self, coro) -> asyncio.Task:
        task = asyncio.create_task(coro)
        self.cleanups.add(task)
        task.add_done_callback(self.cleanups.discard)
        return task

    async def _close_work(self, work: TrackWork) -> None:
        """Close the track's open episodes, after any frame still being processed in a thread."""
        async with work.lock:
            inflight, work.inflight = work.inflight, None
            if inflight is not None:
                try:
                    self.emit(await inflight)
                except Exception:
                    pass
            self.emit(work.closer(now_ms()))

    async def _supervise(self, work: TrackWork) -> None:
        """Run a detector; on failure close its episodes and restart with bounded backoff."""
        closed = False
        while True:
            try:
                await work.run(work)
                break  # the stream ended: the track is gone
            except asyncio.CancelledError:
                raise
            except Exception as error:
                work.failures += 1
                self.counters["detector_failures"] += 1
                log.warning("detector failed", extra={"stream": work.kind, "error": type(error).__name__, "failures": work.failures})
                await self._close_work(work)
                closed = True
                if work.failures > MAX_RESTARTS or work.retired:
                    self.counters["detector_gave_up"] += 1
                    log.error("detector gave up: track unwatched", extra={"stream": work.kind})
                    break
                delay = min(RESTART_MAX_S, RESTART_BASE_S * 2 ** (work.failures - 1))
                await asyncio.sleep(random.uniform(delay / 2, delay))
                closed = False
        # Ended or gave up: unregister so a later subscription can watch the track again.
        if self.tasks.get(work.key) is work:
            del self.tasks[work.key]
            work.retired = True
            if not closed:
                await self._close_work(work)

    def _stop_track(self, key: str) -> None:
        work = self.tasks.pop(key, None)
        if work is None:
            return
        work.retired = True
        self.load.forget(key)
        if work.task is not None:
            work.task.cancel()
        self._spawn(self._close_work(work))

    async def _process(self, work: TrackWork, process: Callable[..., list[Finding]], *args: Any) -> None:
        """Run `process` in a thread under the track's lock. If this task is cancelled meanwhile,
        the cleanup waits for the thread and keeps its result (no episode is lost or double-closed)."""
        async with work.lock:
            started = now_ms()
            future = asyncio.ensure_future(asyncio.to_thread(self._frame, work, process, *args))
            work.inflight = future
            try:
                findings = await asyncio.shield(future)
            finally:
                if work.stall is not None:
                    # Frames that arrived meanwhile were not read: not the candidate's low frame rate (#133).
                    work.stall.busy(started, now_ms())
            work.inflight = None
            self.emit(findings)

    def _frame(self, work: TrackWork, process: Callable[..., list[Finding]], *args: Any) -> list[Finding]:
        """Process one frame in a worker thread; keep the frame as a still for each finding it raised (stills.py)."""
        findings = process(*args)
        content = getattr(work, "content", None)
        if content is not None and len(args) >= 3 and isinstance(args[0], np.ndarray) and args[2]:
            # Tier 0 samples only (a steady 1 fps): frozen or dark content on the camera (#121).
            try:
                findings = findings + content.observe(args[1], args[0], self.authorized(work.session_id))
            except Exception as error:  # the content check must never cost the detectors' findings
                self.counters["content_check_failures"] += 1
                log.debug("content check failed", extra={"error": type(error).__name__})
        if findings and args and isinstance(args[0], np.ndarray):
            try:
                self.stills.capture(findings, args[0], work.kind, work.key)
            except Exception as error:  # a still must never cost a finding
                self.counters["stills.capture_failures"] += 1
                log.debug("still capture failed", extra={"error": type(error).__name__})
        return findings

    def _tier1_due(self, work: TrackWork, started: float, last: float) -> bool:
        """A triggered Tier 1 track samples at its fair share of the Tier 1 budget, between Tier 0 samples."""
        if work.tier1 is None:
            return False
        steps = self.prechecks.open_steps(work.session_id, work.kind)
        muted = work.kind == "phone:camera" and bool(getattr(work.publication, "muted", False))
        if not work.tier1.wanted(self.authorized(work.session_id), steps, now_ms(), muted):
            return False
        return started - last >= work.tier1.interval(steps)

    def _check_interval(self, work: TrackWork, pacer: Pacer) -> float:
        """Seconds between samples while a check window is open on this track: room_scan_fps during a room
        scan (the flow needs close frames: about 6 degrees apart at a steady turn), else check_fps. Both slow
        down with the track's CPU backoff (the pacer), so a busy worker never samples checks at full rate."""
        fps = self.config.check_fps
        if work.kind == "phone:camera" and "room_scan" in self.prechecks.open_steps(work.session_id, work.kind):
            fps = max(fps, self.config.room_scan_fps)
        return (1.0 / max(fps, 0.1)) * max(1.0, pacer.interval / pacer.base)

    async def _video(self, work: TrackWork, track, process: Callable[..., list[Finding]]) -> None:
        rtc = self.rtc
        pacer = Pacer(self.config.sample_fps, self.config.cpu_budget_ms)
        last = last1 = 0.0
        #: Seconds the previous iteration spent processing (the frame queue was not read meanwhile), for the ledger.
        busy = 0.0
        # I420, the decoder's own layout (#127): asking for RGB24 made the SDK convert every frame
        # (15/s) although about one a second is sampled. Sampled frames convert in frame_to_bgr.
        kinds = rtc.VideoBufferType
        stream = rtc.VideoStream(track, format=getattr(kinds, "I420", None) or kinds.RGB24, capacity=2)
        try:
            async for event in stream:
                if work.stall is not None:
                    work.stall.frame(now_ms())
                started = time.monotonic()
                checking = self.prechecks.watching(work.session_id, work.kind)
                tier0 = pacer.due(started) or (checking and started - last >= self._check_interval(work, pacer))
                tier1 = not tier0 and self._tier1_due(work, started, last1)
                watched = self.authorized(work.session_id) or checking
                if watched:
                    # Does Tier 0 keep its rate (#154 item 4)? Every watched frame is checked against the base schedule.
                    self.load.frame(work.key, started, pacer.base, tier0, busy)
                busy = 0.0
                if not (tier0 or tier1):
                    continue
                if not watched:
                    # Before the exam without an open check window, paused or ended: not analysed.
                    pacer.done(started, 0.0)
                    continue
                last1 = started
                if tier0:
                    last = started
                bgr = upright(frame_to_bgr(event.frame, kinds), getattr(event, "rotation", 0))
                self.counters["samples" if tier0 else "tier1_samples"] += 1
                spent = work.tier1.spent if work.tier1 is not None else 0.0
                if tier0 and work.tier1 is not None:
                    work.tier1.tier0_interval = pacer.interval  # bounds the gap between looking-away samples
                await self._process(work, process, bgr, now_ms(), tier0)
                busy = time.monotonic() - started
                if tier0:
                    # Tier 1 work done inside this sample is Tier 1's, not Tier 0's (#154 item 4).
                    pacer.done(started, tier0_cost(busy, (work.tier1.spent - spent) if work.tier1 is not None else 0.0))
                    if pacer.interval > 1.5 * pacer.base:
                        # Sampling backed off (CPU budget): a quality signal, not a reason to drop the checks (#134).
                        self.counters["samples_backed_off"] += 1
        finally:
            try:
                await stream.aclose()
            except Exception:
                pass

    def voice_check_sample(self, session_id: str, sampler: VoiceSampler, at: int, samples: np.ndarray) -> None:
        """voice_sample check (#118): speech observations on the laptop mic while its window is open, even pre-exam."""
        if self.prechecks.watching(session_id, "laptop:microphone"):
            for observation in sampler.feed(at, samples):
                self.prechecks.record(session_id, "laptop:microphone", observation)

    async def _audio(self, work: TrackWork, track, monitor: SpeechMonitor, silence: SilenceMonitor | None = None) -> None:
        rtc = self.rtc
        stream = rtc.AudioStream(track, sample_rate=AUDIO_RATE, num_channels=1, capacity=50)
        sampler = VoiceSampler(AUDIO_RATE)
        try:
            async for event in stream:
                frame = event.frame
                if work.stall is not None:
                    # Counted in milliseconds of audio (#133): the rate check does not depend on the frame size.
                    count = getattr(frame, "samples_per_channel", 0)
                    work.stall.frame(now_ms(), count * 1000 / (getattr(frame, "sample_rate", 0) or AUDIO_RATE) if count else 10.0)
                samples = np.frombuffer(frame.data, dtype=np.int16)
                at = now_ms() - int(frame.samples_per_channel * 1000 / frame.sample_rate)
                self.voice_check_sample(work.session_id, sampler, at, samples)
                authorized = self.authorized(work.session_id)
                if not authorized:
                    if silence is not None and silence.episode.open:
                        async with work.lock:
                            self.emit(silence.feed(at, samples, False))
                    continue
                async with work.lock:
                    self.emit(monitor.feed(at, samples) + (silence.feed(at, samples, True) if silence is not None else []))
        finally:
            try:
                await stream.aclose()
            except Exception:
                pass
