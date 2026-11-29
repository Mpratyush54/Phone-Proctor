"""AI worker credential, lifecycle, delivery and supervision (#111, #108).

Fakes only: the control plane is a scripted HTTP session, tracks are coroutines.
"""

from __future__ import annotations

import asyncio
import logging
import threading
import time

import numpy as np
import pytest

import ai_worker.service as service
from ai_worker.control import ControlError, ControlPlane, ExamClosed, Outbox, WorkerConfig
from ai_worker.findings import Finding
from ai_worker.placement import PlacementMonitor
from ai_worker.screen_code import MISSING_AFTER_MS, ScreenCodeMonitor
from ai_worker.service import AiWorker, PhoneView

SESSION = "11111111-2222-4333-8444-555555555555"
OTHER = "99999999-2222-4333-8444-555555555555"
EXAM = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"
T0 = 1_700_000_000_000


# ---------------------------------------------------------------- fakes


class Response:
    def __init__(self, status, body=None):
        self.status_code = status
        self._body = body if body is not None else {}

    def json(self):
        return self._body


class FakeHttp:
    """Scripted control plane: only fresh credentials open worker endpoints."""

    def __init__(self, bootstrap="boot", lifetime=1800, exam_open=True):
        self.headers = {}
        self.bootstrap = bootstrap
        self.lifetime = lifetime
        self.exam_open = exam_open
        self.valid: set[str] = set()
        self.minted = 0
        self.calls: list[tuple[str, str]] = []

    def revoke_all(self):
        self.valid.clear()

    def request(self, method, url, json=None, timeout=None, headers=None):
        bearer = (headers or {}).get("Authorization", "").removeprefix("Bearer ")
        path = url.split(f"/exams/{EXAM}", 1)[1]
        self.calls.append((path, bearer))
        if not self.exam_open:
            return Response(409, {"code": "EXAM_CLOSED"})
        if path == "/worker/credential":
            if bearer != self.bootstrap and bearer not in self.valid:
                return Response(401, {"code": "AUTH_DENIED"})
            self.minted += 1
            credential = f"cred-{self.minted}"
            self.valid.add(credential)
            return Response(201, {"credential": credential, "exam_id": EXAM, "expires_in_s": self.lifetime})
        if bearer not in self.valid:
            return Response(401, {"code": "AUTH_DENIED"})
        if path == "/worker/state":
            return Response(200, {"exam_id": EXAM, "status": "OPEN", "sessions": []})
        return Response(200, {"ok": True})


def plane(http, token="boot", credential=None, clock=None):
    config = WorkerConfig(api="http://cp", token=token, exam_id=EXAM, credential=credential)
    return ControlPlane(config, session=http, **({"clock": clock} if clock else {}))


def finding(i, session=SESSION):
    return Finding(session, "FACE_ABSENT", "instant", 0.9, T0, f"ep-{i}", "face_count", finding_id=f"f-{i:04d}")


# ---------------------------------------------------------------- #2 exam-scoped credential


def test_bootstrap_token_only_mints_and_the_credential_authorizes_calls():
    http = FakeHttp()
    control = plane(http)
    control.state()
    assert http.calls[0] == ("/worker/credential", "boot")
    assert http.calls[1] == ("/worker/state", "cred-1"), "the bootstrap token is never sent to a worker endpoint"
    control.state()
    assert http.minted == 1, "a fresh credential is reused"


def test_credential_is_refreshed_with_itself_before_it_expires():
    http = FakeHttp(lifetime=1800)
    now = {"t": 0.0}
    control = plane(http, clock=lambda: now["t"])
    control.state()
    now["t"] = 1800 - 599  # under ten minutes left
    control.state()
    assert http.minted == 2
    assert ("/worker/credential", "cred-1") in http.calls, "refreshed with the current credential, not the bootstrap"


def test_admin_minted_credential_works_without_a_bootstrap_token():
    http = FakeHttp(bootstrap="")
    http.valid.add("admin-cred")
    control = plane(http, token="", credential="admin-cred")
    control.state()
    assert http.calls[0] == ("/worker/credential", "admin-cred")
    assert http.calls[1] == ("/worker/state", "cred-1")


def test_a_401_renews_once_then_retries():
    http = FakeHttp()
    control = plane(http)
    control.state()
    http.revoke_all()
    assert control.state()["status"] == "OPEN"
    assert http.minted == 2


def test_closed_exam_raises_exam_closed():
    http = FakeHttp(exam_open=False)
    with pytest.raises(ExamClosed):
        plane(http).state()


def test_credentials_never_reach_the_logs(caplog):
    caplog.set_level(logging.DEBUG)
    http = FakeHttp(bootstrap="boot-secret-value")
    control = plane(http, token="boot-secret-value")
    control.state()
    text = " ".join(f"{r.getMessage()} {r.__dict__}" for r in caplog.records)
    assert "boot-secret-value" not in text and "cred-1" not in text


def test_a_config_needs_a_token_or_a_credential():
    with pytest.raises(ValueError):
        ControlPlane(WorkerConfig(api="http://cp", token="", exam_id=EXAM), session=FakeHttp())


# ---------------------------------------------------------------- #10 per-item results


def run_outbox(outbox, until, timeout=2.0):
    async def scenario():
        stop = asyncio.Event()
        task = asyncio.create_task(outbox.run(stop, max_backoff=0.02))
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline and not until():
            await asyncio.sleep(0.005)
        stop.set()
        await asyncio.wait_for(task, 2)
    asyncio.run(scenario())


def test_outbox_retries_only_the_findings_the_server_asks_to_retry():
    batches: list[list[str]] = []

    def send(batch):
        ids = [f.finding_id for f in batch]
        batches.append(ids)
        results = []
        for fid in ids:
            if fid == "f-0001" and len(batches) == 1:
                results.append({"finding_id": fid, "status": "rejected", "code": "UNAVAILABLE", "retryable": True})
            elif fid == "f-0002":
                results.append({"finding_id": fid, "status": "rejected", "code": "SESSION_NOT_IN_EXAM", "retryable": False})
            elif fid == "f-0003":
                results.append({"finding_id": fid, "status": "duplicate"})
            else:
                results.append({"finding_id": fid, "status": "accepted"})
        return {"results": results}

    outbox = Outbox(send)
    outbox.put([finding(i) for i in range(4)])
    run_outbox(outbox, lambda: not len(outbox))
    assert batches[0] == ["f-0000", "f-0001", "f-0002", "f-0003"]
    assert batches[1:] == [["f-0001"]], "accepted, duplicate and refused findings are not sent again"
    assert outbox.sent == 3 and outbox.rejected == 1 and len(outbox) == 0


def test_outbox_stops_delivery_when_the_exam_closed():
    calls = []

    def send(batch):
        calls.append(len(batch))
        raise ExamClosed()

    outbox = Outbox(send)
    outbox.put([finding(i) for i in range(3)])
    run_outbox(outbox, lambda: outbox.closed)
    assert outbox.closed and calls == [3] and len(outbox) == 0
    outbox.put([finding(9)])
    assert len(outbox) == 0


def test_outbox_still_drops_a_whole_request_the_server_refuses():
    def send(batch):
        raise ControlError(400, "VALIDATION")

    outbox = Outbox(send)
    outbox.put([finding(1)])
    run_outbox(outbox, lambda: not len(outbox))
    assert len(outbox) == 0 and outbox.rejected == 1


# ---------------------------------------------------------------- #9 lifecycle


class StubControl:
    def __init__(self, states):
        self.states = list(states)
        self.media_calls = 0
        self.post_findings = lambda batch: {"results": [{"finding_id": f.finding_id, "status": "accepted"} for f in batch]}

    def state(self):
        state = self.states[0] if len(self.states) == 1 else self.states.pop(0)
        if isinstance(state, Exception):
            raise state
        return state

    def media_token(self):
        self.media_calls += 1
        raise ConnectionError("no media in this test")


def make_worker(control):
    return AiWorker(WorkerConfig(api="http://cp", token="boot", exam_id=EXAM, state_poll_s=0.01), control=control)


def state(*rows, status="OPEN"):
    return {"exam_id": EXAM, "status": status, "sessions": list(rows)}


def row(session, in_exam, lifecycle="IN_EXAM"):
    return {"session_id": session, "lifecycle": lifecycle, "desired": lifecycle, "in_exam": in_exam, "placement_accepted_at": None}


def test_only_sessions_in_the_exam_are_analysed():
    worker = make_worker(StubControl([state()]))
    worker.apply_state(state(row(SESSION, True), row(OTHER, False, "READY")))
    assert worker.authorized(SESSION) and not worker.authorized(OTHER)
    # A server without in_exam: observed and desired must both be IN_EXAM.
    worker.apply_state(state({"session_id": OTHER, "lifecycle": "IN_EXAM", "desired": "PAUSED"}))
    assert not worker.authorized(OTHER)


def test_a_closed_exam_stops_the_worker_before_it_joins_the_room():
    control = StubControl([state(status="CLOSED")])
    worker = make_worker(control)

    async def scenario():
        await asyncio.wait_for(worker.run(asyncio.Event()), 3)

    asyncio.run(scenario())
    assert worker.exam_closed and control.media_calls == 0


def test_exam_closing_during_the_run_stops_it():
    control = StubControl([state(row(SESSION, True)), state(row(SESSION, True)), ExamClosed()])
    worker = make_worker(control)

    async def scenario():
        await asyncio.wait_for(worker.run(asyncio.Event()), 5)

    asyncio.run(scenario())
    assert worker.exam_closed


def test_leaving_the_exam_closes_open_episodes_and_ignores_later_frames():
    worker = make_worker(StubControl([state()]))
    processed = []

    async def scenario():
        worker.apply_state(state(row(SESSION, True)))
        frames: asyncio.Queue = asyncio.Queue()

        async def run(work):
            while True:
                at = await frames.get()
                if worker.authorized(work.session_id):
                    await worker._process(work, lambda a: processed.append(a) or [], at)

        closer_calls = []
        worker._start("TR_cam", SESSION, "laptop:camera", run, lambda at: closer_calls.append(at) or [])
        await frames.put(1)
        await asyncio.sleep(0.05)
        worker.apply_state(state(row(SESSION, False, "PAUSED")))
        await asyncio.sleep(0.05)
        await frames.put(2)
        await asyncio.sleep(0.05)
        assert len(closer_calls) == 1, "open episodes close when the session leaves the exam"
        assert "TR_cam" in worker.tasks, "the track stays subscribed"
        worker._stop_track("TR_cam")
        await asyncio.wait(set(worker.cleanups), timeout=1)

    asyncio.run(scenario())
    assert processed == [1]


# ---------------------------------------------------------------- #11 supervision


def test_a_failing_detector_closes_its_episodes_once_and_restarts_with_backoff(monkeypatch):
    monkeypatch.setattr(service, "RESTART_BASE_S", 0.001)
    monkeypatch.setattr(service, "MAX_RESTARTS", 2)
    worker = make_worker(StubControl([state()]))
    runs, closes = [], []

    async def scenario():
        async def broken(work):
            runs.append(1)
            raise RuntimeError("decoder crashed")

        worker._start("TR_bad", SESSION, "laptop:camera", broken, lambda at: closes.append(at) or [])
        for _ in range(200):
            if "TR_bad" not in worker.tasks:
                break
            await asyncio.sleep(0.01)

    asyncio.run(scenario())
    assert len(runs) == 3, "restarted MAX_RESTARTS times"
    assert len(closes) == 3, "episodes closed once per failure, not again on unregister"
    assert "TR_bad" not in worker.tasks, "a detector that gave up is unregistered"
    assert worker.counters["detector_failures"] == 3 and worker.counters["detector_gave_up"] == 1


def test_a_detector_that_recovers_keeps_its_track():
    worker = make_worker(StubControl([state()]))
    attempts = []

    async def scenario():
        async def flaky(work):
            attempts.append(1)
            if len(attempts) == 1:
                raise RuntimeError("transient")
            await asyncio.sleep(10)

        worker._start("TR_flaky", SESSION, "laptop:camera", flaky, lambda at: [])
        for _ in range(300):
            if len(attempts) >= 2:
                break
            await asyncio.sleep(0.01)
        assert "TR_flaky" in worker.tasks
        worker._stop_track("TR_flaky")
        await asyncio.wait(set(worker.cleanups), timeout=1)

    asyncio.run(scenario())
    assert len(attempts) == 2


def test_cleanup_waits_for_a_frame_still_running_in_a_thread():
    worker = make_worker(StubControl([state()]))
    release = threading.Event()
    order: list[str] = []

    def slow(at):
        release.wait(2)
        order.append("frame")
        return [finding(1)]

    def closer(at):
        order.append("close")
        return [finding(2)]

    async def scenario():
        async def run(work):
            await worker._process(work, slow, 1)
            await asyncio.sleep(10)

        worker._start("TR_slow", SESSION, "laptop:camera", run, closer)
        await asyncio.sleep(0.05)
        worker._stop_track("TR_slow")  # cancels the task while the thread is busy
        await asyncio.sleep(0.05)
        assert order == [], "the closer does not race the in-flight frame"
        release.set()
        await asyncio.wait(set(worker.cleanups), timeout=2)

    asyncio.run(scenario())
    assert order == ["frame", "close"]
    assert [f.finding_id for f in worker.outbox._queue] == ["f-0001", "f-0002"], "the in-flight result is kept, then closed once"


# ---------------------------------------------------------------- #12 verifier outage


def test_verifier_outage_is_not_a_missing_screen_code():
    monitor = ScreenCodeMonitor(SESSION, "TR_phone")
    out = []
    for i in range(0, MISSING_AFTER_MS * 2, 1000):
        out += monitor.observe(T0 + i, "ABC234", None, unavailable=True)
    assert out == [], "a code read but not verifiable adds no risk"
    assert monitor.unverified > 0
    # Once verification is back, no valid code for 45 s is a real missing code again.
    # Sampled every second (#154: a gap of more than CODE_GAP_MS without samples pauses the count).
    later = T0 + MISSING_AFTER_MS * 2
    for i in range(0, MISSING_AFTER_MS + 1000, 1000):
        out += monitor.observe(later + i, None, None)
    assert [(f.type, f.phase) for f in out] == [("SCREEN_CODE_MISSING", "start")]


def test_phone_sample_treats_a_failing_verifier_as_degraded(monkeypatch):
    class DownControl:
        def check_code(self, *args):
            raise ControlError(503, "UNAVAILABLE")

    worker = make_worker(StubControl([state()]))
    worker.control = DownControl()
    view = PhoneView(SESSION, "TR_phone", ScreenCodeMonitor(SESSION, "TR_phone"), PlacementMonitor(SESSION, "TR_phone"))
    monkeypatch.setattr(view.reader, "read", lambda frame: "ABC234")
    frame = np.zeros((120, 160, 3), np.uint8)
    out = []
    for i in range(0, MISSING_AFTER_MS + 10_000, 1000):
        out += worker.phone_sample(view, frame, T0 + i)
    assert not [f for f in out if f.type == "SCREEN_CODE_MISSING"]
    assert worker.counters["verifier_unavailable"] > 0


# ---------------------------------------------------------------- #18 logs


def test_info_logs_carry_counters_not_session_ids(caplog):
    caplog.set_level(logging.INFO, logger="ai_worker")
    worker = make_worker(StubControl([state()]))
    worker.emit([finding(1)])
    logging.getLogger("ai_worker.service").info("worker stats", extra=worker.stats())
    infos = [r for r in caplog.records if r.levelno >= logging.INFO]
    assert infos and not any(SESSION in f"{r.getMessage()} {r.__dict__}" for r in infos)
    assert worker.stats()["finding.FACE_ABSENT.instant"] == 1
    caplog.clear()
    caplog.set_level(logging.DEBUG, logger="ai_worker")
    worker.emit([finding(2)])
    assert any(getattr(r, "session_id", None) == SESSION for r in caplog.records), "per-session detail only at DEBUG"
