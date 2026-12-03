"""Phase 0: warnings are shown before acknowledgment; reconnects back off with full jitter."""
import asyncio
import json
import random
import time

import pytest

from agent.bootstrap import build_runtime, parse_args
from agent.consent import ConsentRecord
from agent import remote
from agent.remote import RemoteAgent, reconnect_delay
from agent.supervisor import DEFAULT_WARNING, AgentSupervisor, LifecycleState
from agent.wal import EventWal
from screen.student_shell import StudentShell

SESSION = "11111111-1111-1111-1111-111111111111"


def _sup(tmp_path) -> AgentSupervisor:
    supervisor = AgentSupervisor(wal=EventWal(tmp_path / "wal.sqlite"), consent=ConsentRecord(camera=True))
    supervisor.apply_consent()
    return supervisor


def _wal_types(supervisor):
    return [row["event_type"] for row in supervisor.wal.pending(limit=100)]


def test_warning_is_acknowledged_only_after_it_is_displayed(tmp_path):
    sup = _sup(tmp_path)
    shown: list[str] = []
    sup.warning_display = lambda message: shown.append(message) or 1234.5
    result = sup.handle_command({"type": "WARN", "idempotency_key": "w1", "command_id": "c1", "body": {"message": "Eyes on your own screen."}})
    assert result["ok"] is True and result["displayed_at"] == 1234.5
    assert shown == ["Eyes on your own screen."]
    assert "WARNING_DISPLAYED" in _wal_types(sup)
    sup.handle_command({"type": "WARN", "idempotency_key": "w2", "body": {}})
    assert shown[-1] == DEFAULT_WARNING


def test_warning_that_cannot_be_shown_is_not_acknowledged(tmp_path):
    sup = _sup(tmp_path)
    assert sup.handle_command({"type": "WARN", "idempotency_key": "w1"})["ok"] is False
    sup.warning_display = lambda _message: None
    failed = sup.handle_command({"type": "WARN", "idempotency_key": "w2"})
    assert failed["ok"] is False and "could not be shown" in failed["error"]


def test_student_shell_displays_warnings():
    shell = StudentShell()
    before = time.time()
    assert shell.show_warning("Please sit still.") >= before
    assert shell.warnings == ["Please sit still."]


def test_reconnect_delay_uses_full_jitter_and_cap():
    rng = random.Random(7)
    samples = [reconnect_delay(1, rng=rng) for _ in range(200)]
    assert all(0 <= value <= 1.0 for value in samples)
    assert min(samples) < 0.2, "full jitter spreads retries down to zero"
    assert all(0 <= reconnect_delay(n, rng=rng) <= 30.0 for n in range(1, 40))
    assert max(reconnect_delay(10, rng=rng) for _ in range(200)) > 15


class _Connector:
    def __init__(self, websocket=None):
        self.websocket = websocket

    def __call__(self, _gateway):
        connector = self

        class Context:
            async def __aenter__(self):
                return connector.websocket

            async def __aexit__(self, *_):
                return False
        return Context()


def _runtime(tmp_path, monkeypatch):
    monkeypatch.setenv("PHONE_PROCTOR_MODE", "local")
    monkeypatch.setenv("PHONE_PROCTOR_CONSENT_CAMERA", "1")
    return build_runtime(parse_args(["--mode", "local", "--gateway", "ws://127.0.0.1/agent"]), wal_path=tmp_path / "agent.sqlite")


class _Sensor:
    def start(self): pass
    def stop(self): pass
    def sample(self): return {"face_count": 1}


def _credentials():
    return {"session_id": SESSION, "device_credential_id": "22222222-2222-2222-2222-222222222222", "refresh_token": "secret"}


def test_backoff_resets_after_a_healthy_connection_and_outage_is_journaled(tmp_path, monkeypatch):
    runtime = _runtime(tmp_path, monkeypatch)
    try:
        agent = RemoteAgent(runtime, _credentials(), sensor_factory=_Sensor, connector=_Connector())
        runtime.supervisor.desired_lifecycle_state = LifecycleState.IN_EXAM
        failures: list[int] = []
        monkeypatch.setattr(remote, "reconnect_delay", lambda n, **_: failures.append(n) or 0)
        healthy = iter([True, True, False, False])

        async def connection(_websocket):
            if next(healthy):
                agent.connected = True
                agent._connected_at = time.monotonic() - 61
            raise ConnectionError("dropped")
        agent.connection = connection
        asyncio.run(agent.run(max_connections=5))
        assert failures == [1, 1, 2, 3], "a long healthy session resets the backoff"
        unavailable = [json.loads(row["payload_json"]) for row in runtime.wal.pending(limit=50) if row["event_type"] == "OBSERVATION_UNAVAILABLE"]
        assert [row["capability"] for row in unavailable] == ["connection", "connection"]
    finally:
        runtime.close()


class _Socket:
    def __init__(self, script, stop):
        self.script = list(script)
        self.stop = stop
        self.sent: list[dict] = []

    async def send(self, raw):
        self.sent.append(json.loads(raw))

    async def recv(self):
        if not self.script:
            self.stop.set()
            raise asyncio.TimeoutError()
        return json.dumps(self.script.pop(0))


def test_server_overload_nack_retries_on_the_same_connection_and_warn_receipt_has_display_time(tmp_path, monkeypatch):
    runtime = _runtime(tmp_path, monkeypatch)
    try:
        displayed = []
        agent = RemoteAgent(runtime, _credentials(), sensor_factory=_Sensor, warning_display=lambda message: displayed.append(message) or 99.0)
        socket = _Socket([
            {"v": 1, "type": "hello-ok"},
            {"v": 1, "type": "resumed", "payload": {"session_id": SESSION, "camera_enabled": True, "connection_generation": 1}},
            {"v": 1, "type": "agent-status-ok"},
            {"v": 1, "type": "command", "payload": {"session_id": SESSION, "command_id": "c1", "type": "WARN", "idempotency_key": "k1",
                                                    "control_generation": 0, "body": {"message": "Please face the camera."}}},
            {"v": 1, "type": "nack", "payload": {"code": "UNAVAILABLE", "terminal": False}},
        ], agent.stopped)

        async def run():
            await agent.connection(socket)
        asyncio.run(run())
        assert displayed == ["Please face the camera."]
        receipt = next(message for message in socket.sent if message["type"] == "command-result")
        assert receipt["payload"]["ok"] is True and receipt["payload"]["displayed_at"] == 99.0
    finally:
        runtime.close()


def test_other_nacks_still_reconnect(tmp_path, monkeypatch):
    runtime = _runtime(tmp_path, monkeypatch)
    try:
        agent = RemoteAgent(runtime, _credentials(), sensor_factory=_Sensor)
        socket = _Socket([
            {"v": 1, "type": "hello-ok"},
            {"v": 1, "type": "resumed", "payload": {"session_id": SESSION, "camera_enabled": True}},
            {"v": 1, "type": "agent-status-ok"},
            {"v": 1, "type": "nack", "payload": {"code": "CONFLICT", "terminal": False}},
        ], agent.stopped)
        with pytest.raises(ConnectionError):
            asyncio.run(agent.connection(socket))
    finally:
        runtime.close()


def test_rate_limited_nack_backs_off_on_the_same_connection(tmp_path, monkeypatch):
    """Review finding #13: gateway throttling must not turn into an exam interruption."""
    runtime = _runtime(tmp_path, monkeypatch)
    try:
        agent = RemoteAgent(runtime, _credentials(), sensor_factory=_Sensor)
        socket = _Socket([
            {"v": 1, "type": "hello-ok"},
            {"v": 1, "type": "resumed", "payload": {"session_id": SESSION, "camera_enabled": True}},
            {"v": 1, "type": "agent-status-ok"},
            {"v": 1, "type": "nack", "payload": {"code": "RATE_LIMITED", "terminal": False, "retry_after_s": 2}},
        ], agent.stopped)
        # Ends cleanly when the script runs out, instead of raising ConnectionError.
        asyncio.run(agent.connection(socket))
    finally:
        runtime.close()


def test_journal_failure_during_disconnect_still_cleans_up_and_reconnects(tmp_path, monkeypatch):
    """Review finding #12: a full or unwritable WAL must not abort cleanup or the reconnect loop."""
    runtime = _runtime(tmp_path, monkeypatch)
    try:
        agent = RemoteAgent(runtime, _credentials(), sensor_factory=_Sensor, connector=_Connector())
        runtime.supervisor.desired_lifecycle_state = LifecycleState.IN_EXAM
        monkeypatch.setattr(remote, "reconnect_delay", lambda n, **_: 0)
        sharing: list[bool] = []
        agent.sharing_changed = sharing.append
        suspended: list[bool] = []
        monkeypatch.setattr(runtime.supervisor, "suspend_observation", lambda: suspended.append(True))
        attempts = 0

        async def connection(_websocket):
            nonlocal attempts
            attempts += 1
            agent.connected = True
            agent._connected_at = time.monotonic()
            raise ConnectionError("dropped")
        agent.connection = connection

        def broken_append(*_args, **_kwargs):
            raise OSError("disk full")
        monkeypatch.setattr(runtime.wal, "append", broken_append)
        asyncio.run(agent.run(max_connections=3))
        assert attempts == 3, "reconnection continued after the journal failed"
        assert sharing == [False, False, False] and len(suspended) == 3, "cleanup ran on every disconnect"
        assert agent.connected is False
    finally:
        runtime.close()
