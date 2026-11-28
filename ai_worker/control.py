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
"""

from __future__ import annotations

import asyncio
import json
import logging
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
    #: State poll interval while candidates are still doing pre-exam checks.
    check_poll_s: float = 2.0
    #: Tier 1 (tier1.py): triggered detectors and their budget. Off: Tier 0 only.
    tier1: bool = True
    #: COCO object detector: "nanodet" (fast, default) or "yolox" (slower, more accurate).
    object_model: str = "nanodet"
    tier1_fps: float = 4.0
    tier1_risk: float = 4.0
    audit_rate: float = 0.05
    audit_period_s: float = 300.0
    audit_duration_s: float = 60.0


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

    def state(self) -> dict[str, Any]:
        return self._call("GET", "/worker/state")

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

    def put_still(self, finding_id: str, state: str, created_at: int, meta: dict[str, Any], jpeg: bytes,
                  max_rows: int, max_bytes: int) -> list[str]:
        """Store one still, then evict the oldest beyond ``max_rows`` / ``max_bytes``. Returns the evicted ids."""
        with self._lock, self._conn:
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

    def still_state(self, finding_id: str, state: str) -> None:
        with self._lock, self._conn:
            self._conn.execute("UPDATE outbox_still SET state = ? WHERE finding_id = ?", (state, finding_id))

    def remove_stills(self, ids: list[str]) -> None:
        with self._lock, self._conn:
            self._delete_stills(ids)

    def clear_stills(self) -> None:
        with self._lock, self._conn:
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

    def add(self, findings: list[Any], evicted: list[str], dropped: int) -> None:
        with self._lock, self._conn:
            self._conn.executemany("INSERT OR IGNORE INTO outbox_finding(finding_id, type, body) VALUES (?, ?, ?)",
                                   [(f.finding_id, f.type, json.dumps(f.to_json(), separators=(",", ":"))) for f in findings])
            self._delete(evicted)
            self._conn.execute("UPDATE outbox_meta SET v = ? WHERE k = 'dropped'", (str(dropped),))

    def remove(self, ids: list[str], dropped: int | None = None) -> None:
        with self._lock, self._conn:
            self._delete(ids)
            if dropped is not None:
                self._conn.execute("UPDATE outbox_meta SET v = ? WHERE k = 'dropped'", (str(dropped),))

    def clear(self, dropped: int) -> None:
        with self._lock, self._conn:
            self._conn.execute("DELETE FROM outbox_finding")
            self._conn.execute("UPDATE outbox_meta SET v = ? WHERE k = 'dropped'", (str(dropped),))

    def _delete(self, ids: list[str]) -> None:
        for start in range(0, len(ids), 500):
            chunk = ids[start:start + 500]
            self._conn.execute(f"DELETE FROM outbox_finding WHERE finding_id IN ({','.join('?' * len(chunk))})", chunk)

    def close(self) -> None:
        with self._lock:
            self._conn.close()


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
        self._wake = asyncio.Event()
        self._on_result = on_result
        self._store = OutboxStore(path) if path else None
        if self._store:
            restored, self.dropped = self._store.load()
            self._queue.extend(restored)
            if restored:
                log.info("outbox restored undelivered findings", extra={"pending": len(restored)})
                self._wake.set()
            if self.dropped:
                log.warning("finding outbox has dropped reports", extra={"dropped": self.dropped})

    def __len__(self) -> int:
        return len(self._queue)

    @property
    def store(self) -> OutboxStore | None:
        """The SQLite store (None when memory only); flag stills persist in it as well (stills.py)."""
        return self._store

    def put(self, findings: list[Finding]) -> None:
        if self.closed:
            self._count_dropped(len(findings))
            return
        evicted: list[str] = []
        for finding in findings:
            if len(self._queue) >= self.limit:
                evicted.append(self._queue.popleft().finding_id)
            self._queue.append(finding)
        if evicted:
            self._count_dropped(len(evicted))
        if self._store and findings:
            # Persist before delivery may start, so a crash right after detection loses nothing.
            self._store.add(list(findings), evicted, self.dropped)
        if findings:
            self._wake.set()

    def _count_dropped(self, count: int) -> None:
        """Dropping reports means lost evidence: count it (exposed in the stats) and always warn."""
        if count <= 0:
            return
        self.dropped += count
        log.warning("finding outbox full: oldest reports dropped", extra={"dropped_now": count, "dropped": self.dropped, "limit": self.limit})

    async def run(self, stop: asyncio.Event, max_backoff: float = 30.0) -> None:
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
            batch = list(self._queue)[: self.batch]
            try:
                result = await asyncio.to_thread(self._send, batch)
            except ExamClosed:
                log.info("exam closed: finding delivery stopped", extra={"pending": len(self._queue)})
                self.close()
                return
            except ControlError as error:
                if error.status in (400, 404, 409):
                    # The control plane refuses the whole request for good (validation, unknown exam): drop it.
                    log.warning("finding batch refused", extra={"status": error.status, "count": len(batch)})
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

    def _settle(self, batch: list[Finding], result: Any) -> int:
        """Remove what the server settled; return how many findings it asked to retry."""
        rows = result.get("results") if isinstance(result, dict) else None
        by_id = {row.get("finding_id"): row for row in rows if isinstance(row, dict)} if isinstance(rows, list) else {}
        done: set[str] = set()
        retry = 0
        for finding in batch:
            row = by_id.get(finding.finding_id)
            status = row.get("status") if row else None
            if status == "rejected":
                if row.get("retryable"):
                    retry += 1
                    continue
                self.rejected += 1
                log.warning("finding refused", extra={"code": row.get("code"), "type": finding.type})
            else:
                # accepted, duplicate, or a server that answers without per-item results.
                self.sent += 1
                if row and self._on_result:
                    self._on_result(row)
            done.add(finding.finding_id)
        self._remove(done)
        if self._on_result and isinstance(result, dict) and not by_id:
            self._on_result(result)
        return retry

    def _remove(self, ids: set[str]) -> None:
        # Reports may have been evicted meanwhile: remove exactly the settled ones, keep the order.
        if ids:
            self._queue = deque(f for f in self._queue if f.finding_id not in ids)
            if self._store:
                self._store.remove(sorted(ids))

    def close(self) -> None:
        """The exam closed: nothing left can be delivered."""
        self.closed = True
        self._count_dropped(len(self._queue))
        self._queue.clear()
        if self._store:
            self._store.clear(self.dropped)
        self._wake.set()

    def shutdown(self) -> None:
        """Release the persistent store (undelivered findings stay on disk for the next start)."""
        if self._store:
            self._store.close()
            self._store = None

    @staticmethod
    async def _backoff(stop: asyncio.Event, delay: float) -> None:
        try:
            await asyncio.wait_for(stop.wait(), timeout=random.uniform(0, delay))
        except asyncio.TimeoutError:
            pass
