"""Control-plane client: worker media token, session state, screen-code checks and finding reports.

Authenticated with the worker service credential (``Authorization: Bearer``). Finding
reports go through a bounded outbox that retries with jittered backoff; when the outbox
is full the oldest reports are dropped and counted.
"""

from __future__ import annotations

import asyncio
import logging
import random
from collections import deque
from dataclasses import dataclass
from typing import Any, Callable

from ai_worker.findings import Finding

log = logging.getLogger("ai_worker.control")


class ControlError(Exception):
    def __init__(self, status: int, message: str = "") -> None:
        super().__init__(f"control plane answered {status} {message}".strip())
        self.status = status


@dataclass
class WorkerConfig:
    api: str
    token: str
    exam_id: str
    livekit_url: str | None = None
    sample_fps: float = 1.0
    cpu_budget_ms: float = 250.0
    model_dir: str | None = None
    state_poll_s: float = 10.0
    outbox_limit: int = 1000


class ControlPlane:
    def __init__(self, config: WorkerConfig, session=None) -> None:
        import requests
        self.config = config
        self.http = session or requests.Session()
        self.http.headers.update({"Authorization": f"Bearer {config.token}", "User-Agent": "phone-proctor-ai-worker"})
        self.base = config.api.rstrip("/") + f"/api/v1/exams/{config.exam_id}"

    def _call(self, method: str, path: str, body: Any = None, timeout: float = 10.0) -> Any:
        response = self.http.request(method, self.base + path, json=body, timeout=timeout)
        if response.status_code >= 400:
            code = ""
            try:
                code = response.json().get("code", "")
            except ValueError:
                pass
            raise ControlError(response.status_code, code)
        return response.json()

    def media_token(self) -> dict[str, Any]:
        return self._call("POST", "/media/worker-token", {})

    def state(self) -> dict[str, Any]:
        return self._call("GET", "/worker/state")

    def check_code(self, session_id: str, code: str, observed_at: int) -> dict[str, Any]:
        return self._call("POST", "/worker/screen-code-check", {"session_id": session_id, "code": code, "observed_at": observed_at}, timeout=5.0)

    def post_findings(self, findings: list[Finding]) -> dict[str, Any]:
        return self._call("POST", "/worker/findings", {"findings": [f.to_json() for f in findings]})


class Outbox:
    """Bounded queue of finding reports with retry. Delivery order is preserved."""

    def __init__(self, send: Callable[[list[Finding]], Any], limit: int = 1000, batch: int = 50,
                 on_result: Callable[[dict[str, Any]], None] | None = None) -> None:
        self._send = send
        self._queue: deque[Finding] = deque()
        self.limit = limit
        self.batch = batch
        self.dropped = 0
        self.sent = 0
        self._wake = asyncio.Event()
        self._on_result = on_result

    def __len__(self) -> int:
        return len(self._queue)

    def put(self, findings: list[Finding]) -> None:
        for finding in findings:
            if len(self._queue) >= self.limit:
                self._queue.popleft()
                self.dropped += 1
            self._queue.append(finding)
        if findings:
            self._wake.set()

    async def run(self, stop: asyncio.Event, max_backoff: float = 30.0) -> None:
        delay = 0.5
        while True:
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
            except ControlError as error:
                if error.status in (400, 404, 409):
                    # The control plane refuses these reports for good (validation, ended exam): drop them.
                    log.warning("finding batch refused", extra={"status": error.status, "count": len(batch)})
                    self._drop(batch)
                    continue
                await self._backoff(stop, delay)
                delay = min(max_backoff, delay * 2)
                if stop.is_set() and delay >= 4:
                    return
                continue
            except Exception as error:  # network
                log.warning("finding delivery failed", extra={"error": type(error).__name__})
                await self._backoff(stop, delay)
                delay = min(max_backoff, delay * 2)
                if stop.is_set() and delay >= 4:
                    return
                continue
            delay = 0.5
            self._drop(batch)
            self.sent += len(batch)
            if self._on_result and isinstance(result, dict):
                self._on_result(result)

    def _drop(self, batch: list[Finding]) -> None:
        # Reports may have been evicted meanwhile: remove exactly the delivered ones.
        ids = {f.finding_id for f in batch}
        while self._queue and self._queue[0].finding_id in ids:
            self._queue.popleft()

    @staticmethod
    async def _backoff(stop: asyncio.Event, delay: float) -> None:
        try:
            await asyncio.wait_for(stop.wait(), timeout=random.uniform(0, delay))
        except asyncio.TimeoutError:
            pass
