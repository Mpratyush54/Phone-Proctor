"""Flag stills (#107): the frame that triggered a finding, kept as evidence for the invigilator.

When a detector on a video track raises a finding (``start`` or ``instant``), the worker keeps a
downscaled JPEG (at most ``STILL_MAX_BYTES``) of the frame it was computed from. The still is
sent only after the control plane accepted the finding (the outbox reports each result), so the
server can link it to a stored episode; a refused or duplicate finding drops its still.

Limits: at most one still per session every ``min_gap_s`` (the server enforces its own limits as
well), a bounded set of stills waiting for their finding's result, and a bounded upload queue.
Still contents are never logged.

Persistence (#121): with a persistent finding outbox (``attach``), each still is also stored in
the outbox's SQLite file, so a finding restored after a crash or restart still delivers its still.
The stored set is bounded (rows and bytes, oldest evicted) and expires after ``ttl_s``. A still is
deleted from disk once uploaded, refused for good, no longer wanted (its finding was not accepted,
eviction) or expired, and all of them when the exam closes. Raw frames never touch the disk.
"""

from __future__ import annotations

import asyncio
import base64
import hashlib
import logging
import random
import threading
import time
from collections import OrderedDict, deque
from dataclasses import dataclass
from typing import Any, Callable

import numpy as np

from ai_worker.control import ControlError, ExamClosed
from ai_worker.findings import Finding, now_ms

log = logging.getLogger("ai_worker.stills")

#: The control plane refuses larger stills.
STILL_MAX_BYTES = 300_000
#: Longest side of a still: enough to see a person, a phone or a book; far below a live frame.
STILL_MAX_SIDE = 640
_QUALITIES = (80, 70, 60, 50, 40)
#: Streams a still may come from (the server's still schema): cameras only, never the screen. The
#: phone's room view (`phone:front`, the back camera, #115): its people findings get a still too (#126).
STILL_STREAMS = {"laptop:camera", "phone:camera", "phone:front"}
#: Stored stills older than this are deleted (a finding that old is past any review of the moment).
STILL_TTL_S = 3600.0
#: Bound on the bytes of stills stored on disk.
STILL_STORE_MAX_BYTES = 16_000_000


def encode_still(frame: np.ndarray, max_side: int = STILL_MAX_SIDE, max_bytes: int = STILL_MAX_BYTES) -> bytes | None:
    """A BGR frame as a JPEG of at most ``max_bytes``: downscaled to ``max_side``, then lower
    quality, then smaller again. None when the frame cannot be encoded."""
    import cv2
    if frame is None or frame.ndim not in (2, 3) or frame.size == 0:
        return None
    image = frame
    side = max_side
    for _ in range(4):
        height, width = image.shape[:2]
        scale = min(1.0, side / max(height, width))
        resized = cv2.resize(image, (max(1, round(width * scale)), max(1, round(height * scale))), interpolation=cv2.INTER_AREA) if scale < 1 else image
        for quality in _QUALITIES:
            ok, buffer = cv2.imencode(".jpg", resized, [int(cv2.IMWRITE_JPEG_QUALITY), quality])
            if ok and len(buffer) <= max_bytes:
                return buffer.tobytes()
        side = max(16, side // 2)
    return None


@dataclass
class PendingStill:
    session_id: str
    episode_id: str
    finding_id: str
    stream: str
    track_sid: str
    captured_at: int
    jpeg: bytes
    tries: int = 0

    def meta(self) -> dict[str, Any]:
        return {"session_id": self.session_id, "episode_id": self.episode_id, "stream": self.stream,
                "track_sid": self.track_sid, "captured_at": self.captured_at}

    def body(self) -> dict[str, Any]:
        return {"session_id": self.session_id, "episode_id": self.episode_id, "finding_id": self.finding_id, "stream": self.stream,
                "track_sid": self.track_sid, "captured_at": self.captured_at, "content_type": "image/jpeg",
                "data_base64": base64.b64encode(self.jpeg).decode("ascii"), "sha256": hashlib.sha256(self.jpeg).hexdigest()}


class StillSink:
    """Captures triggering frames and uploads them once their finding is accepted.

    ``capture`` runs in the frame-processing thread; ``accepted`` is the outbox's result hook
    (event-loop thread); ``run`` uploads in the background.
    """

    encode = staticmethod(encode_still)

    def __init__(self, send: Callable[[dict[str, Any]], Any] | None, counters: Any = None, min_gap_s: float = 5.0,
                 pending_limit: int = 64, queue_limit: int = 32, max_tries: int = 3, clock: Callable[[], float] = time.monotonic,
                 ttl_s: float = STILL_TTL_S, store_max_bytes: int = STILL_STORE_MAX_BYTES, wall: Callable[[], float] = time.time) -> None:
        self._send = send
        self.ttl_s = ttl_s
        self.store_max_bytes = store_max_bytes
        self._wall = wall
        #: The persistent outbox's SQLite store (control.OutboxStore), or None (memory only).
        self._store: Any = None
        self.counters = counters if counters is not None else {}
        self.min_gap_s = min_gap_s
        self.pending_limit = pending_limit
        self.queue_limit = queue_limit
        self.max_tries = max_tries
        self._clock = clock
        self._lock = threading.Lock()
        self._pending: OrderedDict[str, PendingStill] = OrderedDict()
        self._last: dict[str, float] = {}
        self._queue: deque[PendingStill] = deque()
        self._wake: asyncio.Event | None = None
        self._loop: asyncio.AbstractEventLoop | None = None
        self.closed = False

    @property
    def enabled(self) -> bool:
        return self._send is not None and not self.closed

    def _count(self, key: str, n: int = 1) -> None:
        self.counters[key] = self.counters.get(key, 0) + n

    # ------------------------------------------------------------ persistence (#121)

    def _db(self, method: str, *args: Any) -> Any:
        """Call the store; a failing (or already closed) store never costs a finding or an upload."""
        store = self._store
        if store is None:
            return None
        try:
            return getattr(store, method)(*args)
        except Exception as error:
            self._count("stills.store_errors")
            log.debug("still store failed", extra={"error": type(error).__name__})
            return None

    def attach(self, store: Any) -> int:
        """Persist stills in the outbox's store and restore those a previous worker left: stills of
        findings still in the outbox wait for their result, accepted ones are queued for upload.
        Expired ones are deleted. Returns how many were restored."""
        self._store = store
        rows = self._db("load_stills", int((self._wall() - self.ttl_s) * 1000)) or []
        restored = 0
        for finding_id, state, _created, meta, jpeg in rows:
            try:
                still = PendingStill(meta["session_id"], meta["episode_id"], finding_id, meta["stream"], meta["track_sid"],
                                     int(meta["captured_at"]), jpeg)
            except (KeyError, TypeError, ValueError):
                self._db("remove_stills", [finding_id])
                continue
            with self._lock:
                if state == "queued":
                    self._queue.append(still)
                else:
                    self._pending[still.finding_id] = still
            restored += 1
        if restored:
            self._count("stills.restored", restored)
            log.info("restored stored flag stills", extra={"stills": restored})
        return restored

    def _persist(self, still: PendingStill, state: str) -> None:
        evicted = self._db("put_still", still.finding_id, state, int(self._wall() * 1000), still.meta(), still.jpeg,
                           self.pending_limit + self.queue_limit, self.store_max_bytes)
        if evicted:
            self._count("stills.store_evicted", len(evicted))

    def _forget(self, *finding_ids: str) -> None:
        if finding_ids:
            self._db("remove_stills", list(finding_ids))

    def capture(self, findings: list[Finding], frame: np.ndarray, stream: str, track_sid: str) -> int:
        """Keep a still for each raised finding of this frame (rate-limited per session). Returns how many."""
        if not self.enabled or stream not in STILL_STREAMS or frame is None:
            return 0
        raised = [f for f in findings if f.phase in ("start", "instant")]
        if not raised:
            return 0
        kept = 0
        jpeg: bytes | None = None
        for finding in raised:
            now = self._clock()
            with self._lock:
                last = self._last.get(finding.session_id)
                if last is not None and now - last < self.min_gap_s:
                    self._count("stills.rate_limited")
                    continue
            if jpeg is None:
                jpeg = encode_still(frame)
                if jpeg is None:
                    self._count("stills.unencodable")
                    return kept
            still = PendingStill(finding.session_id, finding.episode_id, finding.finding_id, stream, track_sid, now_ms(), jpeg)
            evicted: list[str] = []
            with self._lock:
                self._last[finding.session_id] = now
                self._pending[finding.finding_id] = still
                while len(self._pending) > self.pending_limit:
                    evicted.append(self._pending.popitem(last=False)[0])
                    self._count("stills.evicted")
            self._persist(still, "pending")
            self._forget(*evicted)
            kept += 1
            self._count("stills.captured")
        return kept

    def accepted(self, row: dict[str, Any]) -> None:
        """Outbox result for one finding: an accepted finding's still is queued for upload."""
        finding_id = row.get("finding_id") if isinstance(row, dict) else None
        if not isinstance(finding_id, str):
            return
        with self._lock:
            still = self._pending.pop(finding_id, None)
        if still is None or not self.enabled:
            return
        if row.get("status") != "accepted":
            self._count("stills.dropped_finding_not_accepted")
            self._forget(still.finding_id)
            return
        self._enqueue(still)

    def _enqueue(self, still: PendingStill) -> None:
        dropped: PendingStill | None = None
        with self._lock:
            if len(self._queue) >= self.queue_limit:
                dropped = self._queue.popleft()
                self._count("stills.dropped_queue_full")
            self._queue.append(still)
        self._db("still_state", still.finding_id, "queued")
        if dropped is not None:
            self._forget(dropped.finding_id)
        if self._wake is not None and self._loop is not None:
            self._loop.call_soon_threadsafe(self._wake.set)

    def __len__(self) -> int:
        return len(self._queue)

    def release(self) -> None:
        """The worker stops: forget every frame in memory and detach from the store. Stored stills stay
        on disk for the next worker (call before the outbox closes its store)."""
        with self._lock:
            self._pending.clear()
            self._queue.clear()
            self._last.clear()
        self._store = None

    def clear(self) -> None:
        """The exam closed: forget every frame, in memory and on disk."""
        self._db("clear_stills")
        with self._lock:
            self._pending.clear()
            self._queue.clear()
            self._last.clear()

    def close(self) -> None:
        self.closed = True
        self.clear()
        if self._wake is not None and self._loop is not None and not self._loop.is_closed():
            self._loop.call_soon_threadsafe(self._wake.set)

    async def run(self, stop: asyncio.Event) -> None:
        """Upload queued stills until ``stop`` is set and the queue is empty (or the exam closed)."""
        self._loop = asyncio.get_running_loop()
        self._wake = asyncio.Event()
        while not self.closed:
            with self._lock:
                still = self._queue.popleft() if self._queue else None
            if still is None:
                if stop.is_set() or self._send is None:
                    return
                self._wake.clear()
                waiter = asyncio.create_task(self._wake.wait())
                stopper = asyncio.create_task(stop.wait())
                await asyncio.wait({waiter, stopper}, return_when=asyncio.FIRST_COMPLETED)
                waiter.cancel()
                stopper.cancel()
                continue
            try:
                await asyncio.to_thread(self._send, still.body())
                self._count("stills.sent")
                self._forget(still.finding_id)
            except ExamClosed:
                self.close()
                return
            except ControlError as error:
                if error.status >= 500 and still.tries + 1 < self.max_tries:
                    still.tries += 1
                    self._requeue(still)
                    await self._pause(stop, 0.5 * 2 ** still.tries)
                else:
                    # Refused for good: rate limit (429), unknown finding (404), validation (400), closed (409).
                    # A server still failing (5xx) after the retries keeps the stored copy for the next worker.
                    self._count(f"stills.refused.{error.status}")
                    log.debug("still refused", extra={"status": error.status})
                    if error.status < 500:
                        self._forget(still.finding_id)
            except Exception as error:  # network
                if still.tries + 1 < self.max_tries and not stop.is_set():
                    still.tries += 1
                    self._requeue(still)
                    await self._pause(stop, 0.5 * 2 ** still.tries)
                else:
                    # Unreachable: the stored copy (if any) is sent by the next worker, until it expires.
                    self._count("stills.failed")
                    log.debug("still upload failed", extra={"error": type(error).__name__})

    def _requeue(self, still: PendingStill) -> None:
        with self._lock:
            self._queue.appendleft(still)

    @staticmethod
    async def _pause(stop: asyncio.Event, seconds: float) -> None:
        try:
            await asyncio.wait_for(stop.wait(), timeout=random.uniform(seconds / 2, seconds))
        except asyncio.TimeoutError:
            pass
