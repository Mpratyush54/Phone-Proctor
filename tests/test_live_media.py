"""Laptop LiveKit publisher (#95), batch-scoped NACK quarantine and the desktop proof bridge."""
import asyncio
import json
import random
import time
from types import SimpleNamespace

import numpy as np
import pytest

from agent import remote
from agent.bootstrap import build_runtime, parse_args
from agent.live_publisher import LiveKitPublisher, MediaTokenError, fetch_media_token
from agent.remote import RemoteAgent
from agent.supervisor import LifecycleState
from agent.wal import EventWal

SESSION = "11111111-1111-1111-1111-111111111111"
DEVICE = "22222222-2222-2222-2222-222222222222"


def fake_rtc(fail_connects: int = 0):
    rooms = []
    state = SimpleNamespace(fail_connects=fail_connects)

    class VideoSource:
        def __init__(self, width, height, is_screencast=False):
            self.screencast = is_screencast
            self.frames = []

        def capture_frame(self, frame):
            self.frames.append(frame)

    class AudioSource:
        def __init__(self, rate, channels):
            self.frames = []

        async def capture_frame(self, frame):
            self.frames.append(frame)

    class Participant:
        def __init__(self):
            self.tracks = []
            self.unpublished = []

        async def publish_track(self, track, options):
            self.tracks.append((track, options.source))
            return SimpleNamespace(sid=f"TR_{len(self.tracks)}", track=track)

        async def unpublish_track(self, sid):
            self.unpublished.append(sid)

    class Room:
        def __init__(self):
            self.local_participant = Participant()
            self.connected = False
            self.url = self.token = None
            rooms.append(self)

        async def connect(self, url, token, options):
            if state.fail_connects:
                state.fail_connects -= 1
                raise ConnectionError("media server down")
            self.url, self.token, self.connected = url, token, True

        def isconnected(self):
            return self.connected

        async def disconnect(self):
            self.connected = False

    rtc = SimpleNamespace(
        Room=Room, VideoSource=VideoSource, AudioSource=AudioSource,
        RoomOptions=lambda **kw: kw, TrackPublishOptions=lambda source=None: SimpleNamespace(source=source),
        TrackSource=SimpleNamespace(SOURCE_CAMERA="CAM", SOURCE_MICROPHONE="MIC", SOURCE_SCREENSHARE="SCREEN"),
        VideoBufferType=SimpleNamespace(RGBA="RGBA"),
        VideoFrame=lambda w, h, kind, data: SimpleNamespace(width=w, height=h, kind=kind, size=len(data)),
        AudioFrame=lambda data, rate, channels, samples: SimpleNamespace(samples=samples),
        LocalVideoTrack=SimpleNamespace(create_video_track=lambda name, source: SimpleNamespace(name=name, source=source)),
        LocalAudioTrack=SimpleNamespace(create_audio_track=lambda name, source: SimpleNamespace(name=name, source=source)),
    )
    rtc.rooms = rooms
    rtc.state = state
    return rtc


def _jpeg():
    import cv2
    ok, data = cv2.imencode(".jpg", np.zeros((90, 160, 3), dtype=np.uint8))
    assert ok
    return data.tobytes()


def _publisher(rtc, *, sources=("camera", "screen_share", "microphone"), allowed=("camera", "screen_share"), token=None, **kw):
    reports = []
    active = {"on": True}
    grant = {"url": "ws://127.0.0.1:17880", "token": "jwt", "sources": list(sources)}
    publisher = LiveKitPublisher(
        token=token or (lambda: grant), should_publish=lambda: active["on"], allowed=lambda: set(allowed),
        report_unavailable=lambda capability, reason: reports.append((capability, reason)),
        camera_frame=kw.pop("camera_frame", lambda: np.zeros((48, 64, 3), dtype=np.uint8)),
        screen_frame=kw.pop("screen_frame", _jpeg), rtc_module=rtc, camera_fps=50, screen_fps=50, idle_poll=0.01,
        rng=random.Random(1), cap_s=0.05, **kw)
    return publisher, reports, active


async def _run_for(publisher, seconds, until=None):
    stop = asyncio.Event()
    task = asyncio.create_task(publisher.run(stop))
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline and not (until and until()):
        await asyncio.sleep(0.01)
    stop.set()
    await asyncio.wait_for(task, 5)


def test_publishes_only_granted_and_consented_sources_and_unpublishes_when_inactive():
    rtc = fake_rtc()
    publisher, reports, active = _publisher(rtc, microphone=lambda: b"\x00\x00" * 480)

    async def scenario():
        stop = asyncio.Event()
        task = asyncio.create_task(publisher.run(stop))
        for _ in range(200):
            await asyncio.sleep(0.01)
            if publisher.frames_sent.get("camera", 0) >= 3 and publisher.frames_sent.get("screen_share", 0) >= 3:
                break
        room = rtc.rooms[0]
        assert room.connected and room.url == "ws://127.0.0.1:17880" and room.token == "jwt"
        assert [source for _track, source in room.local_participant.tracks] == ["CAM", "SCREEN"], "microphone was not consented"
        assert publisher.published == {"camera", "screen_share"}
        active["on"] = False  # paused, ended or revoked
        for _ in range(100):
            await asyncio.sleep(0.01)
            if not room.connected:
                break
        assert not room.connected and publisher.published == set(), "leaving the exam unpublishes everything"
        stop.set()
        await asyncio.wait_for(task, 5)
    asyncio.run(scenario())
    assert reports == []


def test_microphone_requires_policy_grant_and_consent():
    rtc = fake_rtc()
    publisher, _reports, _active = _publisher(rtc, allowed=("camera", "microphone"), microphone=lambda: b"\x01\x00" * 480)
    asyncio.run(_run_for(publisher, 2, until=lambda: rtc.rooms and len(rtc.rooms[0].local_participant.tracks) == 2))
    assert [source for _track, source in rtc.rooms[0].local_participant.tracks] == ["CAM", "MIC"]
    rtc = fake_rtc()
    publisher, _reports, _active = _publisher(rtc, sources=("camera",), allowed=("camera", "microphone"), microphone=lambda: b"\x00\x00")
    asyncio.run(_run_for(publisher, 2, until=lambda: publisher.frames_sent.get("camera", 0) > 1))
    assert [source for _track, source in rtc.rooms[0].local_participant.tracks] == ["CAM"], "server did not grant the microphone"


def test_consent_withdrawal_unpublishes_the_microphone_and_stops_capture_while_connected():
    # #111: allowed sources are reconciled during the connection, not only when it starts.
    rtc = fake_rtc()
    allowed = {"camera", "microphone"}
    reads, stops = [], []

    def microphone():
        reads.append("microphone" in allowed)
        return b"\x01\x00" * 480
    publisher, _reports, _active = _publisher(rtc, allowed=allowed, microphone=microphone, microphone_stop=lambda: stops.append(True))

    async def scenario():
        stop = asyncio.Event()
        task = asyncio.create_task(publisher.run(stop))
        for _ in range(300):
            await asyncio.sleep(0.01)
            if rtc.rooms and len(rtc.rooms[0].local_participant.tracks) == 2 and len(reads) > 3:
                break
        room = rtc.rooms[0]
        audio = [track for track, source in room.local_participant.tracks if source == "MIC"][0].source
        assert audio.frames, "microphone was live"
        allowed.discard("microphone")  # the candidate withdrew consent
        for _ in range(100):
            await asyncio.sleep(0.01)
            if room.local_participant.unpublished:
                break
        assert room.local_participant.unpublished == ["TR_2"], "the microphone track is unpublished"
        assert stops == [True], "capture stopped"
        assert "microphone" not in publisher.published and "camera" in publisher.published
        sent, read_count = len(audio.frames), len(reads)
        await asyncio.sleep(0.2)
        assert len(audio.frames) == sent and len(reads) == read_count, "no audio read or sent after withdrawal"
        assert room.connected and len(rtc.rooms) == 1, "camera keeps publishing on the same connection"
        allowed.add("microphone")  # consent given again
        for _ in range(100):
            await asyncio.sleep(0.01)
            if len(room.local_participant.tracks) == 3:
                break
        assert [source for _t, source in room.local_participant.tracks] == ["CAM", "MIC", "MIC"]
        stop.set()
        await asyncio.wait_for(task, 5)
    asyncio.run(scenario())


def test_state_is_rechecked_after_each_await_before_media_is_sent():
    rtc = fake_rtc()
    state = {"reads": 0}
    publisher = None

    def microphone():
        state["reads"] += 1
        active["on"] = False  # paused while the read was in flight
        return b"\x01\x00" * 480

    def camera():
        allowed.discard("camera")  # consent withdrawn while the frame was captured
        return np.zeros((48, 64, 3), dtype=np.uint8)
    allowed = {"camera", "microphone"}
    publisher, _reports, active = _publisher(rtc, allowed=allowed, microphone=microphone, camera_frame=camera)
    asyncio.run(_run_for(publisher, 1, until=lambda: state["reads"] and rtc.rooms and not rtc.rooms[0].connected))
    room = rtc.rooms[0]
    for track, source in room.local_participant.tracks:
        assert track.source.frames == [], f"{source} sent media after the state changed"
    assert not room.connected and publisher.published == set()


def test_media_failure_is_reported_once_and_retried_with_jitter_without_blocking():
    rtc = fake_rtc(fail_connects=3)
    publisher, reports, _active = _publisher(rtc)
    asyncio.run(_run_for(publisher, 5, until=lambda: publisher.frames_sent.get("camera", 0) > 2))
    assert len(rtc.rooms) == 4, "reconnected after three failures"
    assert sorted(reports) == [("camera", "media_unavailable"), ("screen", "media_unavailable")], "reported once per outage"
    assert publisher.failures == 0


def test_revoked_credential_and_missing_frames_are_reported():
    def refused():
        raise MediaTokenError(401)
    rtc = fake_rtc()
    publisher, reports, _active = _publisher(rtc, token=refused)
    asyncio.run(_run_for(publisher, 0.3))
    assert publisher.revoked and rtc.rooms == []
    assert ("camera", "credential_revoked") in reports

    rtc = fake_rtc()
    publisher, reports, _active = _publisher(rtc, camera_frame=lambda: None)
    asyncio.run(_run_for(publisher, 3, until=lambda: reports))
    assert reports == [("camera", "no_frames")]


def test_media_token_request_uses_the_device_credential_and_requires_wss_in_product(monkeypatch):
    calls = []

    def post(url, headers, **kwargs):
        calls.append((url, headers, kwargs))
        return SimpleNamespace(status_code=200, json=lambda: {"url": "ws://127.0.0.1:7880", "token": "t", "sources": ["camera"]})
    credentials = {"session_id": SESSION, "device_credential_id": DEVICE, "refresh_token": "secret"}
    monkeypatch.setenv("PHONE_PROCTOR_MODE", "local")
    assert fetch_media_token("http://127.0.0.1:8080/", credentials, post=post)["token"] == "t"
    url, headers, kwargs = calls[0]
    assert url == f"http://127.0.0.1:8080/api/v1/desktop/{SESSION}/media/token", "the laptop uses its managed-desktop path"
    fetch_media_token("http://127.0.0.1:8080/", credentials, post=post, kind="phone")
    assert calls[-1][0] == f"http://127.0.0.1:8080/api/v1/sessions/{SESSION}/media/token"
    assert headers == {"Authorization": "Bearer secret", "X-Device-Credential-Id": DEVICE}
    assert kwargs["allow_redirects"] is False
    monkeypatch.setenv("PHONE_PROCTOR_MODE", "product")
    with pytest.raises(PermissionError):
        fetch_media_token("https://exam.example.edu", credentials, post=post)
    with pytest.raises(MediaTokenError) as refused:
        fetch_media_token("https://exam.example.edu", credentials, post=lambda *a, **k: SimpleNamespace(status_code=409))
    assert refused.value.status == 409


# ---------------------------------------------------------------- RemoteAgent integration

def _runtime(tmp_path, monkeypatch):
    monkeypatch.setenv("PHONE_PROCTOR_MODE", "local")
    monkeypatch.setenv("PHONE_PROCTOR_CONSENT_CAMERA", "1")
    return build_runtime(parse_args(["--mode", "local", "--gateway", "ws://127.0.0.1/agent"]), wal_path=tmp_path / "agent.sqlite")


class _Sensor:
    def start(self): pass
    def stop(self): pass
    def sample(self): return {"face_count": 1}
    def read_frame(self): return np.zeros((4, 4, 3), dtype=np.uint8)


class _Socket:
    def __init__(self, script, stop, on_send=None):
        self.script = list(script)
        self.stop = stop
        self.sent: list[dict] = []
        self.on_send = on_send

    async def send(self, raw):
        message = json.loads(raw)
        self.sent.append(message)
        if self.on_send:
            self.on_send(message, self)

    async def recv(self):
        await asyncio.sleep(0)
        if not self.script:
            self.stop.set()
            raise asyncio.TimeoutError()
        item = self.script.pop(0)
        if callable(item):
            item = item(self)
        return json.dumps(item)


def _credentials():
    return {"session_id": SESSION, "device_credential_id": DEVICE, "refresh_token": "secret"}


def test_conflicting_event_is_quarantined_and_later_events_continue(tmp_path, monkeypatch):
    runtime = _runtime(tmp_path, monkeypatch)
    try:
        first = runtime.wal.append("METRICS", {"n": 1})
        second = runtime.wal.append("METRICS", {"n": 2})
        agent = RemoteAgent(runtime, _credentials(), sensor_factory=_Sensor)
        socket = _Socket([
            {"v": 1, "type": "hello-ok"},
            {"v": 1, "type": "resumed", "payload": {"session_id": SESSION, "camera_enabled": True}},
            {"v": 1, "type": "agent-status-ok"},
            {"v": 1, "type": "nack", "payload": {"code": "HASH_MISMATCH", "terminal": True, "scope": "batch", "seq_no": first}},
            {"v": 1, "type": "ack", "payload": {"acked_through": second}},
        ], agent.stopped)
        asyncio.run(agent.connection(socket))  # no PermissionError, no reconnect
        sent = [m["seq_no"] for m in socket.sent if m["type"] == "event"]
        assert sent[:2] == [first, second] and sent.count(first) == 1, "the refused event is never resent"
        rejected = runtime.wal.rejected()
        assert [(row["seq_no"], row["reject_reason"]) for row in rejected] == [(first, "HASH_MISMATCH")]
        assert all(row["seq_no"] > second for row in runtime.wal.pending()) and runtime.wal.acked_through() == second
        runtime.wal.compact()
        assert [row["seq_no"] for row in runtime.wal.rejected()] == [first], "the refused event is kept as evidence"
    finally:
        runtime.close()


def test_terminal_nacks_without_a_batch_still_stop(tmp_path, monkeypatch):
    runtime = _runtime(tmp_path, monkeypatch)
    try:
        agent = RemoteAgent(runtime, _credentials(), sensor_factory=_Sensor)
        socket = _Socket([
            {"v": 1, "type": "hello-ok"},
            {"v": 1, "type": "resumed", "payload": {"session_id": SESSION, "camera_enabled": True}},
            {"v": 1, "type": "agent-status-ok"},
            {"v": 1, "type": "nack", "payload": {"code": "EVENT_CONFLICT", "terminal": True}},
        ], agent.stopped)
        with pytest.raises(PermissionError):
            asyncio.run(agent.connection(socket))
    finally:
        runtime.close()


class _FakePublisher:
    instances: list["_FakePublisher"] = []

    def __init__(self, **kwargs):
        self.kwargs = kwargs
        self.stopped = False
        _FakePublisher.instances.append(self)

    async def run(self, stop):
        await stop.wait()
        self.stopped = True


@pytest.mark.parametrize("transport,started", [("livekit", True), ("preview", False), (None, False)])
def test_livekit_publisher_runs_only_behind_the_policy_flag(tmp_path, monkeypatch, transport, started):
    runtime = _runtime(tmp_path, monkeypatch)
    _FakePublisher.instances = []
    try:
        agent = RemoteAgent(runtime, _credentials(), sensor_factory=_Sensor, media_token=lambda: {}, media_publisher_factory=_FakePublisher)
        resumed = {"session_id": SESSION, "camera_enabled": True, "media_transport": transport}

        async def scenario():
            socket = _Socket([{"v": 1, "type": "hello-ok"}, {"v": 1, "type": "resumed", "payload": resumed}, {"v": 1, "type": "agent-status-ok"}], agent.stopped)
            await agent.connection(socket)
            assert (agent._media_task is not None) is started
            if started:
                publisher = _FakePublisher.instances[0]
                assert publisher.kwargs["camera_frame"] == agent.sensor.read_frame, "reuses the agent's camera"
                assert publisher.kwargs["screen_frame"] is None
                assert publisher.kwargs["should_publish"]() is False, "not before the exam starts"
                runtime.supervisor.desired_lifecycle_state = LifecycleState.IN_EXAM
                monkeypatch.setattr(runtime.supervisor, "may_start_ai", lambda: True)
                assert publisher.kwargs["should_publish"]() is True
                assert publisher.kwargs["allowed"]() == {"camera"}
                publisher.kwargs["report_unavailable"]("camera", "media_unavailable")
                row = runtime.wal.pending()[-1]
                assert row["event_type"] == "OBSERVATION_UNAVAILABLE"
                assert json.loads(row["payload_json"])["transport"] == "livekit"
            await agent.stop_media()
            if started:
                assert _FakePublisher.instances[0].stopped
        asyncio.run(scenario())
        assert len(_FakePublisher.instances) == (1 if started else 0)
    finally:
        runtime.close()


def test_wal_reject_keeps_reason(tmp_path):
    wal = EventWal(tmp_path / "w.sqlite")
    try:
        seq = wal.append("METRICS", {})
        wal.reject(seq, "EVENT_CONFLICT")
        wal.reject(seq, "AGAIN")  # already rejected: unchanged
        assert [(r["seq_no"], r["reject_reason"]) for r in wal.rejected()] == [(seq, "EVENT_CONFLICT")]
    finally:
        wal.close()


def _drops_after_frames(rtc, every, frame=True):
    """A camera whose media room drops after every `every` reads (an SFU restart after a healthy session)."""
    count = {"n": 0}

    def camera():
        count["n"] += 1
        if count["n"] % every == 0:
            rtc.rooms[-1].connected = False
        return np.zeros((48, 64, 3), dtype=np.uint8) if frame else None
    return camera


def test_backoff_grows_when_the_room_drops_soon_after_media_starts(monkeypatch):
    """#149: a server that accepts a session and drops it after a few frames (well under HEALTHY_MEDIA_S) must not
    reset the backoff on the first frame, or the laptop retries (and asks for a media token) every second forever."""
    seen = []
    monkeypatch.setattr(remote, "reconnect_delay", lambda failures, **kw: seen.append(failures) or 0.0)
    rtc = fake_rtc()
    publisher, _reports, _active = _publisher(rtc, camera_frame=_drops_after_frames(rtc, 5))
    asyncio.run(_run_for(publisher, 5, until=lambda: len(seen) >= 5))
    assert seen[:5] == [1, 2, 3, 4, 5], seen
    assert sum(publisher.frames_sent.values()) > 0, "frames were sent in each short session"


def test_backoff_grows_when_the_room_drops_soon_after_audio_starts(monkeypatch):
    """#149: the same for the microphone: audio flowing briefly is not a healthy session."""
    seen = []
    monkeypatch.setattr(remote, "reconnect_delay", lambda failures, **kw: seen.append(failures) or 0.0)
    rtc = fake_rtc()
    count = {"n": 0}

    def microphone():
        count["n"] += 1
        if count["n"] % 5 == 0:
            rtc.rooms[-1].connected = False
        return b"\x00\x00" * 480
    publisher, _reports, _active = _publisher(rtc, camera_frame=lambda: None, microphone=microphone, allowed=("microphone",))
    asyncio.run(_run_for(publisher, 5, until=lambda: len(seen) >= 5))
    assert seen[:5] == [1, 2, 3, 4, 5], seen


def test_backoff_resets_after_media_flowed_long_enough(monkeypatch):
    """#143/#149: a session whose media kept flowing for HEALTHY_MEDIA_S and then dropped starts the backoff over."""
    from agent import live_publisher
    monkeypatch.setattr(live_publisher, "HEALTHY_MEDIA_S", 0.0)
    seen = []
    monkeypatch.setattr(remote, "reconnect_delay", lambda failures, **kw: seen.append(failures) or 0.0)
    rtc = fake_rtc()
    publisher, _reports, _active = _publisher(rtc, camera_frame=_drops_after_frames(rtc, 5))
    asyncio.run(_run_for(publisher, 5, until=lambda: len(seen) >= 5))
    assert len(seen) >= 5 and set(seen) == {1}, seen


def test_backoff_reset_needs_media_flowing_for_the_whole_minimum(monkeypatch):
    """The reset waits until media has flowed for HEALTHY_MEDIA_S (measured from the session's first frame)."""
    from agent import live_publisher
    monkeypatch.setattr(live_publisher, "HEALTHY_MEDIA_S", 0.15)
    seen = []
    monkeypatch.setattr(remote, "reconnect_delay", lambda failures, **kw: seen.append(failures) or 0.0)
    rtc = fake_rtc()
    # camera_fps=50 in _publisher: 30 frames take ~0.6 s, well past 0.15 s.
    publisher, _reports, _active = _publisher(rtc, camera_frame=_drops_after_frames(rtc, 30))
    asyncio.run(_run_for(publisher, 15, until=lambda: len(seen) >= 3))
    assert len(seen) >= 3 and set(seen) == {1}, seen


def test_backoff_still_grows_while_no_session_is_healthy(monkeypatch):
    """Failures before any frame is published (the room never comes up) keep growing the backoff."""
    seen = []
    monkeypatch.setattr(remote, "reconnect_delay", lambda failures, **kw: seen.append(failures) or 0.0)
    rtc = fake_rtc(fail_connects=4)
    publisher, _reports, _active = _publisher(rtc)
    asyncio.run(_run_for(publisher, 5, until=lambda: publisher.frames_sent.get("camera", 0) > 2))
    assert seen == [1, 2, 3, 4]


def test_backoff_resets_after_a_session_connected_long_enough(monkeypatch):
    """A session connected for HEALTHY_SESSION_S counts as healthy even when no frame could be sent; a shorter one
    without a frame does not."""
    from agent import live_publisher
    seen = []
    monkeypatch.setattr(remote, "reconnect_delay", lambda failures, **kw: seen.append(failures) or 0.0)
    rtc = fake_rtc()
    publisher, _reports, _active = _publisher(rtc, camera_frame=_drops_after_frames(rtc, 8, frame=False), allowed=("camera",))
    asyncio.run(_run_for(publisher, 5, until=lambda: len(seen) >= 4))
    assert seen[:4] == [1, 2, 3, 4], "connected briefly and never published: not healthy"
    seen.clear()
    monkeypatch.setattr(live_publisher, "HEALTHY_SESSION_S", 0.0)
    rtc = fake_rtc()
    publisher, _reports, _active = _publisher(rtc, camera_frame=_drops_after_frames(rtc, 8, frame=False), allowed=("camera",))
    asyncio.run(_run_for(publisher, 5, until=lambda: len(seen) >= 4))
    assert len(seen) >= 4 and set(seen) == {1}, seen
