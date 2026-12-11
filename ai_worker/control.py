"""Control-plane client: worker credential, media token, session state, screen-code checks and findings.

Every worker endpoint is authorized by a short-lived (at most 30 min) credential bound to one
exam (#108). The worker obtains it from ``POST /exams/:id/worker/credential`` with either the
bootstrap WORKER_SERVICE_TOKEN (which can do nothing else) or its current credential, and
refreshes it before it expires and once after a 401. Credentials are never logged.

Finding reports go through a bounded outbox that retries with jittered backoff. With a path it
is persisted in SQLite (like the agent WAL), so reports survive a worker crash or restart. When
the outbox is full the oldest reports are dropped, counted (also across restarts) and logged as
a warning. The server answers a batch with one result per finding, and only the findings it asks
to retry are sent again.

SQLite commits (synchronous=FULL: an fsync each) run on a dedicated writer thread, never on the
event loop (#126). Everything waiting when the writer wakes is committed in one transaction. A
finding is delivered only after its commit, so a report the server has seen is always also on
disk until the server settles it.
"""

from __future__ import annotations

import asyncio
import json
import logging
import queue
import random
import sqlite3
import threading
import time
from collections import deque
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable

from ai_worker.findings import Finding

log = logging.getLogger("ai_worker.control")

#: Refresh the exam credential when less than this much of its lifetime remains.
REFRESH_MARGIN_S = 600.0


class ControlError(Exception):
    def __init__(self, status: int, message: str = "") -> None:
        super().__init__(f"control plane answered {status} {message}".strip())
        self.status = status
        self.code = message


class ExamClosed(ControlError):
    """The exam is no longer open: the worker must stop watching and reporting."""

    def __init__(self) -> None:
        super().__init__(409, "EXAM_CLOSED")


@dataclass
class WorkerConfig:
    api: str
    #: Bootstrap WORKER_SERVICE_TOKEN: it can only mint exam credentials. May be empty when a credential is given.
    token: str
    exam_id: str
    livekit_url: str | None = None
    sample_fps: float = 1.0
    cpu_budget_ms: float = 250.0
    model_dir: str | None = None
    state_poll_s: float = 10.0
    outbox_limit: int = 1000
    #: SQLite file that keeps undelivered findings across a crash or restart (None: memory only).
    outbox_path: str | None = None
    #: Initial exam credential minted by an exam admin (WORKER_CREDENTIAL). Refreshed with itself.
    credential: str | None = None
    #: Aggregate counters are logged this often (seconds).
    stats_interval_s: float = 60.0
    #: Sampling rate while a pre-exam check window is open on a track (optical flow needs close frames).
    check_fps: float = 4.0
    #: Sampling rate on the phone camera while a room_scan window is open (frame-to-frame pan of a
    #: handheld turn: 30-60 degrees a second is 5-10 degrees between samples at 6 fps).
    room_scan_fps: float = 6.0
    #: State poll interval while candidates are still doing pre-exam checks.
    check_poll_s: float = 2.0
    #: Tier 1 (tier1.py): triggered detectors and their budget. Off: Tier 0 only.
    tier1: bool = True
    #: COCO object detector: "nanodet" (fast, default) or "yolox" (slower, more accurate).
    object_model: str = "nanodet"
    tier1_fps: float = 4.0
    #: Pose bucket (tier1.Tier1Config): at least tier1_pose_fps, tier1_pose_fps_per_track per expected
    #: laptop track, at most tier1_pose_fps_max.
    tier1_pose_fps: float = 4.0
    tier1_pose_fps_per_track: float = 0.75
    tier1_pose_fps_max: float = 48.0
    tier1_risk: float = 4.0
    #: Routine object pass on each phone desk view every this many seconds (0: only when Tier 1 is triggered).
    desk_objects_s: float = 30.0
    #: Face mesh on the laptop camera (eyes for gaze, lips for SPEECH_NOT_CANDIDATE).
    mesh: bool = True
    audit_rate: float = 0.05
    audit_period_s: float = 300.0
    audit_duration_s: float = 60.0
    #: Exam sharding (#127): this worker watches the sessions that hash to shard_index of shard_count.
    shard_index: int = 0
    shard_count: int = 1
    #: OpenCV threads in this process (cv2.setNumThreads); 0 leaves OpenCV's default (one per core).
    cv_threads: int = 1


class ControlPlane:
    def __init__(self, config: WorkerConfig, session=None, clock: Callable[[], float] = time.monotonic) -> None:
        import requests
        if not (config.token or config.credential):
            raise ValueError("a bootstrap token or an exam credential is required")
        self.config = config
        self.http = session or requests.Session()
        self.http.headers.update({"User-Agent": "phone-proctor-ai-worker"})
        self.base = config.api.rstrip("/") + f"/api/v1/exams/{config.exam_id}"
        self._clock = clock
        self._lock = threading.Lock()
        self._credential: str | None = config.credential or None
        # An operator-supplied credential has an unknown lifetime: exchange it on first use.
        self._expires_at = 0.0

    # ------------------------------------------------------------ credential

    def _request(self, method: str, path: str, bearer: str, body: Any, timeout: float):
        return self.http.request(method, self.base + path, json=body, timeout=timeout, headers={"Authorization": f"Bearer {bearer}"})

    @staticmethod
    def _error(response) -> ControlError:
        code = ""
        try:
            code = response.json().get("code", "")
        except (ValueError, AttributeError):
            pass
        if response.status_code == 409 and code == "EXAM_CLOSED":
            return ExamClosed()
        return ControlError(response.status_code, code)

    def _mint(self) -> None:
        """Get a fresh exam credential: refresh with the current one, else use the bootstrap token."""
        bearers = []
        if self._credential:
            bearers.append(self._credential)
        if self.config.token:
            bearers.append(self.config.token)
        last: ControlError | None = None
        for bearer in bearers:
            response = self._request("POST", "/worker/credential", bearer, {}, 10.0)
            if response.status_code < 400:
                body = response.json()
                credential = body.get("credential")
                if not isinstance(credential, str) or not credential:
                    raise ControlError(502, "BAD_CREDENTIAL")
                lifetime = float(body.get("expires_in_s") or 0) or 1800.0
                self._credential = credential
                self._expires_at = self._clock() + min(lifetime, 1800.0)
                log.debug("worker credential renewed", extra={"expires_in_s": int(lifetime)})
                return
            last = self._error(response)
            if isinstance(last, ExamClosed) or last.status != 401:
                raise last
        raise last or ControlError(401, "NO_CREDENTIAL")

    def credential(self, force: bool = False) -> str:
        with self._lock:
            if force or not self._credential or self._expires_at - self._clock() < REFRESH_MARGIN_S:
                try:
                    self._mint()
                except ControlError as error:
                    # A transient refresh failure (5xx) keeps a credential that has not expired yet.
                    still_valid = self._expires_at == 0 or self._expires_at > self._clock()
                    if force or isinstance(error, ExamClosed) or error.status == 401 or not self._credential or not still_valid:
                        raise
            return self._credential  # type: ignore[return-value]

    # ------------------------------------------------------------ calls

    def _call(self, method: str, path: str, body: Any = None, timeout: float = 10.0) -> Any:
        response = self._request(method, path, self.credential(), body, timeout)
        if response.status_code == 401:
            # Revoked or expired early: renew once and retry.
            response = self._request(method, path, self.credential(force=True), body, timeout)
        if response.status_code >= 400:
            raise self._error(response)
        return response.json()

    def media_token(self) -> dict[str, Any]:
        return self._call("POST", "/media/worker-token", {})

    #: The worker's load signal (#154 item 4, AiWorker.health()), sent with each state poll; None: nothing to report yet.
    health: dict[str, Any] | None = None

    def state(self) -> dict[str, Any]:
        params = []
        if self.config.shard_count > 1:
            # Only this shard's sessions (#127); the worker filters locally as well.
            params.append(f"shard={self.config.shard_index}&shards={self.config.shard_count}")
        health = self.health
        if isinstance(health, dict):
            # Is this shard behind (#154 item 4)? The control plane raises an exam-wide warning while one is.
            params.append(f"behind={1 if health.get('behind') else 0}")
            ratio, scale = health.get("tier0_ratio"), health.get("tier1_scale")
            if isinstance(ratio, (int, float)):
                params.append(f"tier0={min(max(float(ratio), 0.0), 1.0):.2f}")
            if isinstance(scale, (int, float)):
                params.append(f"tier1={min(max(float(scale), 0.0), 1.0):.2f}")
        return self._call("GET", "/worker/state" + ("?" + "&".join(params) if params else ""))

    def check_code(self, session_id: str, code: str, observed_at: int) -> dict[str, Any]:
        return self._call("POST", "/worker/screen-code-check", {"session_id": session_id, "code": code, "observed_at": observed_at}, timeout=5.0)

    def post_check_result(self, session_id: str, step: str, verdict: str, reasons: list[str], detector_version: str, *,
                          attempt: int, started_at: int) -> dict[str, Any]:
        """Verdict on a submitted pre-exam check step (docs/prechecks-contract.md). ``attempt`` and
        ``started_at`` (server time, as listed in /worker/state) bind it to one window: the control
        plane answers 409 STALE_VERDICT when the step has moved on to another attempt."""
        return self._call("POST", "/worker/check-results", {"session_id": session_id, "step": step, "verdict": verdict,
                                                            "reasons": reasons, "detector_version": detector_version,
                                                            "attempt": attempt, "started_at": started_at})

    def check_still(self, session_id: str, step: str) -> bytes | None:
        """The still a device attached to a submitted check (JPEG), or None when there is none.
        Read once for the verdict and never written to disk or logged."""
        path = f"/worker/check-still?session_id={session_id}&step={step}"
        response = self._request("GET", path, self.credential(), None, 10.0)
        if response.status_code == 401:
            response = self._request("GET", path, self.credential(force=True), None, 10.0)
        if response.status_code == 404:
            return None
        if response.status_code >= 400:
            raise self._error(response)
        return response.content

    def put_baseline(self, body: dict[str, Any]) -> dict[str, Any]:
        """Store a baseline derived from a session's pre-exam checks (baselines.py). Never logged."""
        return self._call("PUT", "/worker/baselines", body)

    def get_baselines(self, session_id: str) -> dict[str, Any]:
        """A session's stored baselines, for a worker that (re)joins the exam."""
        return self._call("GET", f"/worker/baselines?session_id={session_id}")

    def post_still(self, body: dict[str, Any]) -> dict[str, Any]:
        """The frame that triggered an accepted finding (stills.py): a JPEG of at most 300 KB. Never logged."""
        return self._call("POST", "/worker/stills", body)

    def post_findings(self, findings: list[Finding]) -> dict[str, Any]:
        return self._call("POST", "/worker/findings", {"findings": [f.to_json() for f in findings]})


@dataclass
class StoredFinding:
    """A finding reloaded from the persistent outbox: only what delivery needs."""

    finding_id: str
    type: str
    body: dict[str, Any]

    def to_json(self) -> dict[str, Any]:
        return dict(self.body)


class OutboxStore:
    """SQLite persistence for the outbox (WAL journal, synchronous=FULL, like the agent's EventWal)."""

    def __init__(self, path: str | Path) -> None:
        self.path = Path(path)
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self._lock = threading.Lock()
        self._conn = sqlite3.connect(str(self.path), check_same_thread=False)
        self._conn.execute("PRAGMA journal_mode=WAL")
        self._conn.execute("PRAGMA synchronous=FULL")
        self._conn.executescript(
            """
            CREATE TABLE IF NOT EXISTS outbox_finding (
                seq INTEGER PRIMARY KEY AUTOINCREMENT,
                finding_id TEXT NOT NULL UNIQUE,
                type TEXT NOT NULL,
                body TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS outbox_meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
            INSERT OR IGNORE INTO outbox_meta(k, v) VALUES ('dropped', '0');
            CREATE TABLE IF NOT EXISTS outbox_still (
                seq INTEGER PRIMARY KEY AUTOINCREMENT,
                finding_id TEXT NOT NULL UNIQUE,
                state TEXT NOT NULL,
                created_at INTEGER NOT NULL,
                meta TEXT NOT NULL,
                jpeg BLOB NOT NULL
            );
            """
        )
        self._conn.commit()

    # Flag stills (#121): the frame of a finding still in the outbox (``pending``) or accepted and
    # waiting for its upload (``queued``), so a restarted worker can still send it.

    # Each write below commits on its own (tests, direct use); the worker commits them on the
    # outbox's writer thread instead, in the same group commit as the findings (StillWrites, #126).
    STILL_WRITES = frozenset({"put_still", "still_state", "remove_stills", "clear_stills"})

    def put_still(self, finding_id: str, state: str, created_at: int, meta: dict[str, Any], jpeg: bytes,
                  max_rows: int, max_bytes: int) -> list[str]:
        """Store one still, then evict the oldest beyond ``max_rows`` / ``max_bytes``. Returns the evicted ids."""
        with self._lock, self._conn:
            return self._put_still(finding_id, state, created_at, meta, jpeg, max_rows, max_bytes)

    def still_state(self, finding_id: str, state: str) -> None:
        with self._lock, self._conn:
            self._still_state(finding_id, state)

    def remove_stills(self, ids: list[str]) -> None:
        with self._lock, self._conn:
            self._delete_stills(ids)

    def clear_stills(self) -> None:
        with self._lock, self._conn:
            self._clear_stills()

    def _put_still(self, finding_id: str, state: str, created_at: int, meta: dict[str, Any], jpeg: bytes,
                   max_rows: int, max_bytes: int) -> list[str]:
        self._conn.execute("INSERT OR REPLACE INTO outbox_still(finding_id, state, created_at, meta, jpeg) VALUES (?, ?, ?, ?, ?)",
                           (finding_id, state, created_at, json.dumps(meta, separators=(",", ":")), sqlite3.Binary(jpeg)))
        rows = self._conn.execute("SELECT finding_id, length(jpeg) FROM outbox_still ORDER BY seq DESC").fetchall()
        evicted: list[str] = []
        total = 0
        for index, (fid, size) in enumerate(rows):
            total += size
            if index >= max_rows or total > max_bytes:
                evicted.append(fid)
        self._delete_stills(evicted)
        return evicted

    def _still_state(self, finding_id: str, state: str) -> None:
        self._conn.execute("UPDATE outbox_still SET state = ? WHERE finding_id = ?", (state, finding_id))

    def _remove_stills(self, ids: list[str]) -> None:
        self._delete_stills(ids)

    def _clear_stills(self) -> None:
        self._conn.execute("DELETE FROM outbox_still")

    def load_stills(self, expired_before: int) -> list[tuple[str, str, int, dict[str, Any], bytes]]:
        """Delete stills created before ``expired_before`` (ms) and return the rest, oldest first."""
        with self._lock, self._conn:
            self._conn.execute("DELETE FROM outbox_still WHERE created_at < ?", (expired_before,))
            rows = self._conn.execute("SELECT finding_id, state, created_at, meta, jpeg FROM outbox_still ORDER BY seq").fetchall()
        return [(fid, state, created, json.loads(meta), bytes(jpeg)) for fid, state, created, meta, jpeg in rows]

    def _delete_stills(self, ids: list[str]) -> None:
        for start in range(0, len(ids), 500):
            chunk = ids[start:start + 500]
            self._conn.execute(f"DELETE FROM outbox_still WHERE finding_id IN ({','.join('?' * len(chunk))})", chunk)

    def load(self) -> tuple[list[StoredFinding], int]:
        with self._lock:
            rows = self._conn.execute("SELECT finding_id, type, body FROM outbox_finding ORDER BY seq").fetchall()
            dropped = int(self._conn.execute("SELECT v FROM outbox_meta WHERE k = 'dropped'").fetchone()[0])
        return [StoredFinding(fid, kind, json.loads(body)) for fid, kind, body in rows], dropped

    def apply(self, ops: list[tuple]) -> None:
        """Several outbox operations in one transaction (one fsync): ("add", findings, evicted, dropped),
        ("remove", ids, dropped or None), ("clear", dropped), and flag-still writes ("still", method,
        args, done or None) where ``done`` receives the method's result after the commit (#121, #126)."""
        done: list[tuple[Any, Any]] = []
        with self._lock, self._conn:
            for op in ops:
                if op[0] == "add":
                    _, findings, evicted, dropped = op
                    self._conn.executemany("INSERT OR IGNORE INTO outbox_finding(finding_id, type, body) VALUES (?, ?, ?)",
                                           [(f.finding_id, f.type, json.dumps(f.to_json(), separators=(",", ":"))) for f in findings])
                    self._delete(evicted)
                    self._conn.execute("UPDATE outbox_meta SET v = ? WHERE k = 'dropped'", (str(dropped),))
                elif op[0] == "remove":
                    _, ids, dropped = op
                    self._delete(ids)
                    if dropped is not None:
                        self._conn.execute("UPDATE outbox_meta SET v = ? WHERE k = 'dropped'", (str(dropped),))
                elif op[0] == "clear":
                    self._conn.execute("DELETE FROM outbox_finding")
                    self._conn.execute("UPDATE outbox_meta SET v = ? WHERE k = 'dropped'", (str(op[1]),))
                elif op[0] == "still" and op[1] in self.STILL_WRITES:
                    _, method, args, callback = op
                    result = getattr(self, "_" + method)(*args)
                    if callback is not None:
                        done.append((callback, result))
        for callback, result in done:
            try:
                callback(result)
            except Exception as error:  # a counter callback must never fail the writer
                log.debug("still store callback failed", extra={"error": type(error).__name__})

    def _delete(self, ids: list[str]) -> None:
        for start in range(0, len(ids), 500):
            chunk = ids[start:start + 500]
            self._conn.execute(f"DELETE FROM outbox_finding WHERE finding_id IN ({','.join('?' * len(chunk))})", chunk)

    def close(self) -> None:
        with self._lock:
            self._conn.close()


class StillWrites:
    """The flag-still side of an outbox's store (#121) with every write queued to the outbox's writer
    thread (#126): put_still, still_state, remove_stills and clear_stills never block on disk, and
    commit in submission order with the findings, so a still is stored after its finding and its
    later state changes after it. ``put_still`` returns no evictions (they are counted on commit
    through ``on_evicted``). ``load_stills`` (startup only) reads the store directly."""

    def __init__(self, outbox: "Outbox") -> None:
        self._outbox = outbox
        #: Called from the writer thread with the ids a commit evicted beyond the bounds.
        self.on_evicted: Callable[[list[str]], None] | None = None

    def load_stills(self, expired_before: int) -> list[tuple[str, str, int, dict[str, Any], bytes]]:
        store = self._outbox.store
        if store is None:
            raise RuntimeError("outbox store closed")
        self._outbox.wait_stored()
        return store.load_stills(expired_before)

    def put_still(self, finding_id: str, state: str, created_at: int, meta: dict[str, Any], jpeg: bytes,
                  max_rows: int, max_bytes: int) -> list[str]:
        on_evicted = self.on_evicted
        self._outbox._submit_still("put_still", (finding_id, state, created_at, meta, jpeg, max_rows, max_bytes),
                                   (lambda evicted: on_evicted(evicted) if evicted else None) if on_evicted else None)
        return []

    def still_state(self, finding_id: str, state: str) -> None:
        self._outbox._submit_still("still_state", (finding_id, state))

    def remove_stills(self, ids: list[str]) -> None:
        self._outbox._submit_still("remove_stills", (list(ids),))

    def clear_stills(self) -> None:
        self._outbox._submit_still("clear_stills", ())


class Outbox:
    """Bounded queue of finding reports with retry. Delivery order is preserved.

    The control plane answers a batch with a result per finding: ``accepted`` and
    ``duplicate`` are done, ``rejected`` is dropped unless it is marked ``retryable``,
    and only the retryable ones are sent again. A closed exam ends delivery.
    """

    def __init__(self, send: Callable[[list[Finding]], Any], limit: int = 1000, batch: int = 50,
                 on_result: Callable[[dict[str, Any]], None] | None = None, path: str | Path | None = None) -> None:
        self._send = send
        self._queue: deque[Any] = deque()
        self.limit = limit
        self.batch = batch
        self.dropped = 0
        self.sent = 0
        self.rejected = 0
        self.closed = False
        self.store_failures = 0
        self._wake = asyncio.Event()
        self._on_result = on_result
        self._loop: asyncio.AbstractEventLoop | None = None
        #: Put but not committed yet: not deliverable (crash safety). Guarded by _lock, like _queue.
        self._staged: deque[Any] = deque()
        self._lock = threading.RLock()
        self._ops: queue.SimpleQueue = queue.SimpleQueue()
        self._idle = threading.Condition(self._lock)
        self._pending_ops = 0
        self._writer: threading.Thread | None = None
        self._store = OutboxStore(path) if path else None
        if self._store:
            restored, self.dropped = self._store.load()
            self._queue.extend(restored)
            if restored:
                log.info("outbox restored undelivered findings", extra={"pending": len(restored)})
                self._wake.set()
            if self.dropped:
                log.warning("finding outbox has dropped reports", extra={"dropped": self.dropped})
            self._writer = threading.Thread(target=self._write_loop, args=(self._store,), name="outbox-writer", daemon=True)
            self._writer.start()

    def __len__(self) -> int:
        with self._lock:
            return len(self._queue) + len(self._staged)

    # ------------------------------------------------------------ persistence (writer thread)

    def _submit(self, op: tuple) -> None:
        """Queue a store operation for the writer (never blocks on disk). Caller holds _lock."""
        self._pending_ops += 1
        self._ops.put(op)

    def _write_loop(self, store: OutboxStore) -> None:
        while True:
            op = self._ops.get()
            if op is None:
                return
            ops = [op]
            stop = False
            while len(ops) < 1000:  # group commit: everything already waiting goes in this transaction
                try:
                    more = self._ops.get_nowait()
                except queue.Empty:
                    break
                if more is None:
                    stop = True
                    break
                ops.append(more)
            try:
                store.apply(ops)
            except Exception as error:  # a full or broken disk must not stop delivery: degrade to memory
                self.store_failures += 1
                log.warning("finding outbox commit failed", extra={"error": type(error).__name__, "ops": len(ops)})
            committed = {f.finding_id for op in ops if op[0] == "add" for f in op[1]}
            with self._lock:
                if committed and self._staged:
                    keep: deque[Any] = deque()
                    for finding in self._staged:
                        (self._queue if finding.finding_id in committed else keep).append(finding)
                    self._staged = keep
                self._pending_ops -= len(ops)
                self._idle.notify_all()
            if committed:
                self._notify()
            if stop:
                return

    def _notify(self) -> None:
        """Wake delivery (from the writer thread)."""
        loop = self._loop
        if loop is not None and not loop.is_closed():
            try:
                loop.call_soon_threadsafe(self._wake.set)
                return
            except RuntimeError:
                pass
        self._wake.set()

    def wait_stored(self, timeout: float | None = 10.0) -> bool:
        """Block until every operation submitted so far is committed (tests, shutdown)."""
        with self._idle:
            return self._idle.wait_for(lambda: self._pending_ops == 0, timeout)

    @property
    def store(self) -> OutboxStore | None:
        """The SQLite store (None when memory only); flag stills persist in it as well (stills.py)."""
        return self._store

    def still_writes(self) -> "StillWrites | None":
        """The store's flag-still operations with their writes committed by this outbox's writer thread
        (#126), in order with the findings' own commits (None when memory only). The worker attaches
        this to its StillSink, so no still fsync runs on the event loop either."""
        return StillWrites(self) if self._store else None

    def _submit_still(self, method: str, args: tuple, done: Callable[[Any], None] | None = None) -> None:
        with self._lock:
            if self._store is None:
                raise RuntimeError("outbox store closed")
            self._submit(("still", method, args, done))

    def put(self, findings: list[Finding]) -> None:
        """Queue reports. Without a store they are deliverable at once; with one they are staged and
        become deliverable once the writer has committed them. Never blocks on disk."""
        if self.closed:
            self._count_dropped(len(findings))
            return
        if not findings:
            return
        with self._lock:
            target = self._staged if self._store else self._queue
            evicted: list[str] = []
            for finding in findings:
                if len(self._queue) + len(self._staged) >= self.limit:
                    oldest = self._queue if self._queue else self._staged
                    evicted.append(oldest.popleft().finding_id)
                target.append(finding)
            if evicted:
                self._count_dropped(len(evicted))
            if self._store:
                self._submit(("add", list(findings), evicted, self.dropped))
        if not self._store:
            self._wake.set()

    def _count_dropped(self, count: int) -> None:
        """Dropping reports means lost evidence: count it (exposed in the stats) and always warn."""
        if count <= 0:
            return
        self.dropped += count
        log.warning("finding outbox full: oldest reports dropped", extra={"dropped_now": count, "dropped": self.dropped, "limit": self.limit})

    async def run(self, stop: asyncio.Event, max_backoff: float = 30.0) -> None:
        self._loop = asyncio.get_running_loop()
        delay = 0.5

        async def back_off() -> bool:
            nonlocal delay
            await self._backoff(stop, delay)
            delay = min(max_backoff, delay * 2)
            return stop.is_set() and delay >= 4

        while not self.closed:
            if not self._queue:
                if stop.is_set():
                    return
                self._wake.clear()
                waiter = asyncio.create_task(self._wake.wait())
                stopper = asyncio.create_task(stop.wait())
                await asyncio.wait({waiter, stopper}, return_when=asyncio.FIRST_COMPLETED)
                waiter.cancel()
                stopper.cancel()
                continue
            with self._lock:
                batch = list(self._queue)[: self.batch]
            try:
                result = await asyncio.to_thread(self._send, batch)
            except ExamClosed:
                log.info("exam closed: finding delivery stopped", extra={"pending": len(self._queue)})
                self.close()
                return
            except ControlError as error:
                if error.status in (400, 409) and len(batch) > 1:
                    # One bad report must not cost the whole batch (#134): send them one by one and drop
                    # only those refused for good.
                    log.warning("finding batch refused: retrying one by one", extra={"status": error.status, "count": len(batch)})
                    try:
                        retry = await self._send_singly(batch)
                    except ExamClosed:
                        log.info("exam closed: finding delivery stopped", extra={"pending": len(self._queue)})
                        self.close()
                        return
                    except Exception as failure:  # network or a server error: keep the rest for later
                        log.warning("finding delivery failed", extra={"error": type(failure).__name__})
                        retry = 1
                    if retry:
                        if await back_off():
                            return
                    else:
                        delay = 0.5
                    continue
                if error.status in (400, 404, 409):
                    # The control plane refuses the request for good (validation, unknown exam): drop it.
                    log.warning("finding refused", extra={"status": error.status, "code": error.code, "count": len(batch),
                                                          "types": sorted({f.type for f in batch})})
                    self.rejected += len(batch)
                    self._remove({f.finding_id for f in batch})
                    continue
                if await back_off():
                    return
                continue
            except Exception as error:  # network
                log.warning("finding delivery failed", extra={"error": type(error).__name__})
                if await back_off():
                    return
                continue
            retry = self._settle(batch, result)
            if retry:
                if await back_off():
                    return
            else:
                delay = 0.5

    async def _send_singly(self, batch: list[Finding]) -> int:
        """Send each report on its own (after the batch was refused): settle the delivered ones, drop those
        refused for good (logged), and return how many are left to retry. Other errors propagate, and the
        reports not sent yet stay queued."""
        retry = 0
        for finding in batch:
            try:
                result = await asyncio.to_thread(self._send, [finding])
            except ExamClosed:
                raise
            except ControlError as error:
                if error.status not in (400, 404, 409):
                    raise
                log.warning("finding refused", extra={"status": error.status, "code": error.code, "type": finding.type,
                                                      "finding_id": finding.finding_id})
                self.rejected += 1
                self._remove({finding.finding_id})
                continue
            retry += self._settle([finding], result)
        return retry

    def _settle(self, batch: list[Finding], result: Any) -> int:
        """Remove what the server settled; return how many findings it asked to retry."""
        rows = result.get("results") if isinstance(result, dict) else None
        rows = [row for row in rows if isinstance(row, dict)] if isinstance(rows, list) else []
        by_id = {row["finding_id"]: row for row in rows if row.get("finding_id")}
        # A row without a finding_id (a malformed finding, #134) is matched by its request index.
        by_index = {row["index"]: row for row in rows if not row.get("finding_id") and isinstance(row.get("index"), int)}
        done: set[str] = set()
        retry = 0
        for index, finding in enumerate(batch):
            row = by_id.get(finding.finding_id) or by_index.get(index)
            status = row.get("status") if row else None
            if status == "rejected":
                if row.get("retryable"):
                    retry += 1
                    continue
                self.rejected += 1
                log.warning("finding refused", extra={"code": row.get("code"), "type": finding.type, "finding_id": finding.finding_id})
            else:
                # accepted, duplicate, or a server that answers without per-item results.
                if rows and row is None:
                    log.warning("finding without a result row: counted as delivered", extra={"type": finding.type, "finding_id": finding.finding_id})
                self.sent += 1
                if row and self._on_result:
                    self._on_result(row)
            done.add(finding.finding_id)
        self._remove(done)
        if self._on_result and isinstance(result, dict) and not rows:
            self._on_result(result)
        return retry

    def _remove(self, ids: set[str]) -> None:
        # Reports may have been evicted meanwhile: remove exactly the settled ones, keep the order.
        if ids:
            with self._lock:
                self._queue = deque(f for f in self._queue if f.finding_id not in ids)
                if self._store:
                    self._submit(("remove", sorted(ids), None))

    def close(self) -> None:
        """The exam closed: nothing left can be delivered."""
        self.closed = True
        with self._lock:
            self._count_dropped(len(self._queue) + len(self._staged))
            self._queue.clear()
            self._staged.clear()
            if self._store:
                self._submit(("clear", self.dropped))
        self._wake.set()

    def shutdown(self) -> None:
        """Commit what is queued and release the persistent store (undelivered findings stay on
        disk for the next start)."""
        if self._store:
            self.wait_stored()
            self._ops.put(None)
            if self._writer is not None:
                self._writer.join(timeout=10.0)
            self._store.close()
            self._store = None

    @staticmethod
    async def _backoff(stop: asyncio.Event, delay: float) -> None:
        try:
            await asyncio.wait_for(stop.wait(), timeout=random.uniform(0, delay))
        except asyncio.TimeoutError:
            pass
