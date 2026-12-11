"""#127: after a network drop the agent tells the server it may resume on its own.

The server resumes a reconnected candidate without an invigilator only when the agent reports
`resume_ready` (the lost connection is its only problem) and `wal_through` (the journal to be
replayed first). A restarted agent process, a camera that failed, or a missing exam window is
never reported as ready: those stay with an invigilator.
"""
import asyncio
import time

from agent import remote
from agent.bootstrap import build_runtime, parse_args
from agent.consent import Capability
from agent.remote import RemoteAgent
from agent.supervisor import LifecycleState

SESSION = "11111111-1111-1111-1111-111111111111"


def _runtime(tmp_path, monkeypatch):
    monkeypatch.setenv("PHONE_PROCTOR_MODE", "local")
    monkeypatch.setenv("PHONE_PROCTOR_CONSENT_CAMERA", "1")
    return build_runtime(parse_args(["--mode", "local", "--gateway", "ws://127.0.0.1/agent"]), wal_path=tmp_path / "agent.sqlite")


class _Sensor:
    def start(self): pass
    def stop(self): pass
    def sample(self): return {"face_count": 1}


class _Connector:
    def __call__(self, _gateway):
        class Context:
            async def __aenter__(self):
                return None

            async def __aexit__(self, *_):
                return False
        return Context()


def _credentials():
    return {"session_id": SESSION, "device_credential_id": "22222222-2222-2222-2222-222222222222", "refresh_token": "secret"}


def _running(runtime):
    supervisor = runtime.supervisor
    supervisor.apply_consent([Capability.CAMERA])
    supervisor.desired_lifecycle_state = LifecycleState.IN_EXAM
    supervisor.observed_lifecycle_state = LifecycleState.IN_EXAM
    supervisor.scoring_enabled = True
    assert supervisor.may_start_ai()


def _drop_once(agent, monkeypatch):
    monkeypatch.setattr(remote, "reconnect_delay", lambda n, **_: 0)

    async def connection(_websocket):
        agent.connected = True
        agent._connected_at = time.monotonic()
        raise ConnectionError("dropped")
    agent.connection = connection
    asyncio.run(agent.run(max_connections=1))


def test_a_network_drop_mid_exam_reports_resume_ready_with_the_journal_head(tmp_path, monkeypatch):
    runtime = _runtime(tmp_path, monkeypatch)
    try:
        agent = RemoteAgent(runtime, _credentials(), sensor_factory=_Sensor, connector=_Connector())
        _running(runtime)
        runtime.wal.append("METRICS", {"gaze_h": 0.1})
        _drop_once(agent, monkeypatch)
        assert runtime.supervisor.observed_lifecycle_state is LifecycleState.DEGRADED
        payload = agent.status()["payload"]
        assert payload["observed_lifecycle_state"] == "DEGRADED"
        assert payload["resume_ready"] is True
        # The outage itself was journaled: the server must see it before resuming.
        assert payload["wal_through"] == runtime.wal.highest_seq() >= 2
    finally:
        runtime.close()


def test_a_restarted_agent_is_not_resume_ready(tmp_path, monkeypatch):
    runtime = _runtime(tmp_path, monkeypatch)
    try:
        agent = RemoteAgent(runtime, _credentials(), sensor_factory=_Sensor, connector=_Connector())
        runtime.supervisor.apply_consent([Capability.CAMERA])
        # Restored after a restart: desired IN_EXAM, observation suspended, no drop seen by this process.
        runtime.supervisor.desired_lifecycle_state = LifecycleState.IN_EXAM
        runtime.supervisor.observed_lifecycle_state = LifecycleState.DEGRADED
        payload = agent.status()["payload"]
        assert payload["observed_lifecycle_state"] == "DEGRADED"
        assert "resume_ready" not in payload and "wal_through" not in payload
    finally:
        runtime.close()


def test_a_failed_camera_or_missing_capabilities_is_not_resume_ready(tmp_path, monkeypatch):
    runtime = _runtime(tmp_path, monkeypatch)
    try:
        agent = RemoteAgent(runtime, _credentials(), sensor_factory=_Sensor, connector=_Connector())
        _running(runtime)
        _drop_once(agent, monkeypatch)
        assert agent.status()["payload"].get("resume_ready") is True
        runtime.supervisor.camera_retry = True
        assert "resume_ready" not in agent.status()["payload"], "a camera that failed to open needs an invigilator"
        runtime.supervisor.camera_retry = False
        agent.workspace = type("Workspace", (), {"snapshot": lambda self: (False, 0)})()
        payload = agent.status()["payload"]
        assert payload["allowed_capabilities"] == [] and "resume_ready" not in payload, "the exam window is gone"
    finally:
        runtime.close()


def test_a_command_ends_the_reconnect_claim(tmp_path, monkeypatch):
    runtime = _runtime(tmp_path, monkeypatch)
    try:
        agent = RemoteAgent(runtime, _credentials(), sensor_factory=_Sensor, connector=_Connector())
        _running(runtime)
        _drop_once(agent, monkeypatch)
        assert agent.status()["payload"].get("resume_ready") is True
        agent.reconnect_resolved()
        assert "resume_ready" not in agent.status()["payload"]
    finally:
        runtime.close()


def test_the_agent_authenticates_in_the_upgrade_request_so_a_shared_nat_is_not_throttled(tmp_path, monkeypatch):
    """#127: the gateway caps sockets still authenticating at 8 per client address; a classroom
    behind one NAT reconnecting at once must not queue behind that cap."""
    runtime = _runtime(tmp_path, monkeypatch)
    try:
        seen = {}

        def connector(gateway, *, headers=None):
            seen["headers"] = headers
            raise ConnectionError("stop")
        agent = RemoteAgent(runtime, _credentials(), sensor_factory=_Sensor, connector=connector)
        monkeypatch.setattr(remote, "reconnect_delay", lambda n, **_: 0)
        asyncio.run(agent.run(max_connections=1))
        assert seen["headers"] == {"x-session-id": SESSION, "x-device-credential-id": "22222222-2222-2222-2222-222222222222",
                                   "authorization": "Bearer secret"}
    finally:
        runtime.close()


def test_websocket_connector_passes_upgrade_headers(monkeypatch):
    captured = {}
    import websockets.asyncio.client as client

    class Fake:
        def __init__(self, uri, **kwargs):
            captured.update(kwargs)
    monkeypatch.setattr(client, "connect", Fake)
    remote.websocket_connector("wss://gw.example/agent", headers={"x-session-id": SESSION})
    assert captured["additional_headers"] == {"x-session-id": SESSION}
