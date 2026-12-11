"""Phase 1 media on the laptop: simulcast publish options (#94), microphone consent and readiness (#95),
beacon playback (#97) and the unprotected screen-code window (#98). Fakes only; no audio device needed."""
import asyncio
import io
import json
import os
import wave
from types import SimpleNamespace

import numpy as np
import pytest

from agent.beacon import (AUDIBLE_LEVEL, SAMPLE_RATE, ULTRASONIC_LEVEL, BeaconPlayer, BeaconRefused, WinsoundSink, chirp_samples,
                          fetch_beacon_schedule, wav_bytes)
from agent.bootstrap import build_runtime, parse_args
from agent.consent import Capability
from agent.live_publisher import publish_options
from agent.remote import RemoteAgent
from agent.supervisor import LifecycleState

SESSION = "11111111-1111-1111-1111-111111111111"
DEVICE = "22222222-2222-2222-2222-222222222222"
CREDENTIALS = {"session_id": SESSION, "device_credential_id": DEVICE, "refresh_token": "secret"}


# ---------------------------------------------------------------- simulcast (#94)

def test_camera_and_screen_publish_with_simulcast_when_the_sdk_supports_it():
    recorded = {}

    def options(**kwargs):
        recorded.update(kwargs)
        return SimpleNamespace(**kwargs)
    rtc = SimpleNamespace(TrackPublishOptions=options, VideoEncoding=lambda **kw: kw)
    result = publish_options(rtc, "CAM", "camera")
    assert result.simulcast is True and result.source == "CAM"
    assert recorded["video_encoding"] == {"max_bitrate": 700_000, "max_framerate": 15.0}
    assert publish_options(rtc, "SCREEN", "screen_share").video_encoding["max_framerate"] == 5.0
    legacy = SimpleNamespace(TrackPublishOptions=lambda source=None: SimpleNamespace(source=source))
    assert publish_options(legacy, "CAM", "camera").source == "CAM", "older SDKs still publish, without layers"


def test_real_sdk_accepts_the_simulcast_options():
    rtc = pytest.importorskip("livekit.rtc")
    options = publish_options(rtc, rtc.TrackSource.SOURCE_CAMERA, "camera")
    assert options.simulcast is True
    assert options.video_encoding.max_bitrate == 700_000


# ---------------------------------------------------------------- beacon (#97)

def test_chirp_is_a_faded_tone_at_the_requested_frequency():
    samples = chirp_samples(19_000)
    assert samples.dtype == np.dtype("<i2") and len(samples) == SAMPLE_RATE * 150 // 1000
    spectrum = np.abs(np.fft.rfft(samples.astype(np.float64)))
    peak = np.fft.rfftfreq(len(samples), 1 / SAMPLE_RATE)[int(np.argmax(spectrum))]
    assert abs(peak - 19_000) < 10
    assert abs(int(samples[0])) < 50 and abs(int(samples[-1])) < 400, "10 ms fades: no click at either end"
    assert abs(np.abs(samples).max() / 32767 - ULTRASONIC_LEVEL) < 0.01
    quiet = chirp_samples(3_000, level=AUDIBLE_LEVEL)
    assert np.abs(quiet).max() < np.abs(samples).max() / 3
    with wave.open(io.BytesIO(wav_bytes(samples)), "rb") as parsed:
        assert (parsed.getnchannels(), parsed.getsampwidth(), parsed.getframerate(), parsed.getnframes()) == (1, 2, SAMPLE_RATE, len(samples))


def test_schedule_fetch_uses_the_device_credential_and_refusals_are_typed():
    calls = []

    def get(url, **kwargs):
        calls.append((url, kwargs))
        return SimpleNamespace(status_code=200, json=lambda: {"server_time": 1, "chirps": []})
    assert fetch_beacon_schedule("http://api/", CREDENTIALS, get=get)["server_time"] == 1
    url, kwargs = calls[0]
    assert url == f"http://api/api/v1/desktop/{SESSION}/beacon-schedule"
    assert kwargs["headers"] == {"Authorization": "Bearer secret", "X-Device-Credential-Id": DEVICE}
    assert kwargs["params"] == {"count": 5} and kwargs["allow_redirects"] is False
    with pytest.raises(BeaconRefused) as refused:
        fetch_beacon_schedule("http://api", CREDENTIALS, get=lambda *_a, **_k: SimpleNamespace(status_code=409))
    assert refused.value.status == 409


class FakeClock:
    def __init__(self, start: float):
        self.t = start

    def __call__(self):
        return self.t

    async def sleep(self, seconds):
        self.t += max(seconds, 0.005)
        await asyncio.sleep(0)


class FakeSink:
    def __init__(self, clock, latency=0.0):
        self.clock = clock
        self.latency = latency
        self.played = []

    def play(self, samples, rate):
        started = self.clock() + self.latency
        self.played.append((started, len(samples), rate, int(np.abs(samples).max())))
        return started


def _schedule(server_time, chirps, audible=False):
    return {"server_time": server_time, "audible_fallback": audible, "key_id": "k", "signature": "s",
            "chirps": [{"seq": seq, "at": at, "freq_hz": 19_000 + seq, "fallback_freq_hz": 3_000 + seq, "duration_ms": 150} for seq, at in chirps]}


def _run_player(player, stop_after, clock, limit=5000):
    async def scenario():
        stop = asyncio.Event()
        reports = player.report

        def report(event):
            reports(event)
            if stop_after(event):
                stop.set()
        player.report = report
        task = asyncio.create_task(player.run(stop))
        loop = asyncio.get_running_loop()
        deadline = loop.time() + limit / 1000
        while not stop.is_set() and loop.time() < deadline:
            await asyncio.sleep(0.001)
        stop.set()
        await asyncio.wait_for(task, 5)
    asyncio.run(scenario())


def test_player_plays_each_chirp_at_its_server_time_and_reports_the_actual_start():
    # The laptop clock runs 2.5 s behind the server's.
    clock = FakeClock(1_000.0)
    server_now = 1_002_500.0
    chirps = [[(1, server_now + 20_000), (2, server_now + 45_000)], [(3, server_now + 70_000)]]
    fetches = []

    def fetch():
        fetches.append(clock())
        # The server reports its own clock; issued chirps are never reshuffled.
        return _schedule(clock() * 1000 + 2_500, [c for batch in chirps[:len(fetches)] for c in batch])
    sink = FakeSink(clock, latency=0.004)
    events = []
    player = BeaconPlayer(fetch=fetch, sink=sink, active=lambda: True, report=events.append, clock=clock, sleep=clock.sleep)
    _run_player(player, lambda event: event.get("beacon_id") == 3, clock)
    assert [event["beacon_id"] for event in events] == [1, 2, 3]
    for event, expected in zip(events, (20_000, 45_000, 70_000)):
        assert event["event_type"] == "BEACON_PLAYED" and event["audible"] is False
        assert abs(event["played_at"] - (server_now + expected)) <= 30, "within 30 ms of the server time, measured not assumed"
        assert event["played_at"] - event["played_at_local"] == event["clock_offset_ms"] == 2_500
        assert event["scheduled_at"] == server_now + expected
    assert [freq for freq in (e["freq_hz"] for e in events)] == [19_001, 19_002, 19_003]
    assert all(rate == SAMPLE_RATE and length == 7200 for _, length, rate, _ in sink.played)


def test_player_uses_the_audible_fallback_skips_late_chirps_and_idles_when_inactive():
    clock = FakeClock(500.0)
    now = 500_000.0
    schedule = _schedule(now, [(7, now - 5_000), (8, now + 1_000)], audible=True)
    sink = FakeSink(clock)
    events = []
    player = BeaconPlayer(fetch=lambda: schedule, sink=sink, active=lambda: True, report=events.append, clock=clock, sleep=clock.sleep)
    _run_player(player, lambda event: True, clock)
    assert [event["beacon_id"] for event in events] == [8], "a chirp already 5 s late is never played"
    assert events[0]["audible"] is True and events[0]["freq_hz"] == 3_008
    assert sink.played[0][3] <= AUDIBLE_LEVEL * 32767 + 1, "audible fallback is quiet"

    idle = BeaconPlayer(fetch=lambda: pytest.fail("no fetch while inactive"), sink=sink, active=lambda: False,
                        report=events.append, clock=clock, sleep=clock.sleep)
    _run_player(idle, lambda event: True, clock, limit=200)


def test_player_without_an_audio_output_reports_once():
    clock = FakeClock(10.0)
    now = 10_000.0
    events = []
    player = BeaconPlayer(fetch=lambda: _schedule(now, [(1, now + 100), (2, now + 200), (3, now + 300)]), sink=None, active=lambda: True,
                          report=events.append, clock=clock, sleep=clock.sleep)
    _run_player(player, lambda event: False, clock, limit=400)
    assert [(e["event_type"], e["capability"], e["reason"]) for e in events] == [("OBSERVATION_UNAVAILABLE", "beacon", "no_audio_output")]


def test_pending_chirps_survive_a_pause_and_play_after_resume():
    # #111: only played or expired chirps are deduplicated; a pause must not drop issued chirps.
    clock = FakeClock(1_000.0)
    now = 1_000_000.0
    issued = [(1, now + 3_000), (2, now + 20_000), (3, now + 60_000)]

    def fetch():
        # The server re-sends the issued chirps that are still upcoming.
        return _schedule(clock() * 1000, [c for c in issued if c[1] > clock() * 1000 + 2000])
    sink = FakeSink(clock)
    events = []
    player = BeaconPlayer(fetch=fetch, sink=sink, active=lambda: not (1_005 <= clock() < 1_015), report=events.append,
                          clock=clock, sleep=clock.sleep)
    _run_player(player, lambda event: event.get("beacon_id") == 2, clock)
    assert [event["beacon_id"] for event in events] == [1, 2]
    assert abs(events[1]["played_at"] - (now + 20_000)) <= 30


def test_a_failing_refill_never_delays_a_due_chirp():
    clock = FakeClock(2_000.0)
    now = 2_000_000.0
    calls = []

    def fetch():
        calls.append(clock())
        if len(calls) == 1:
            return _schedule(now, [(1, now + 8_000)])
        raise ConnectionError("down")
    sink = FakeSink(clock)
    events = []
    player = BeaconPlayer(fetch=fetch, sink=sink, active=lambda: True, report=events.append, clock=clock, sleep=clock.sleep)
    _run_player(player, lambda event: True, clock)
    assert [event["beacon_id"] for event in events] == [1]
    assert len(calls) >= 2, "the refill failed before the chirp was due"
    assert abs(events[0]["played_at"] - (now + 8_000)) <= 30


def test_player_rechecks_active_after_the_fetch():
    clock = FakeClock(3_000.0)
    now = 3_000_000.0
    state = {"active": True}

    def fetch():
        state["active"] = False  # the exam paused while the request was in flight
        return _schedule(now, [(1, now), (2, now + 500)])
    sink = FakeSink(clock)
    events = []
    player = BeaconPlayer(fetch=fetch, sink=sink, active=lambda: state["active"], report=events.append, clock=clock, sleep=clock.sleep)
    _run_player(player, lambda event: True, clock, limit=300)
    assert events == [] and sink.played == []


def test_winsound_fallback_plays_an_in_memory_wav():
    played = []
    sink = WinsoundSink(player=lambda data, flags: played.append(data), clock=lambda: 12.5)
    assert sink.play(chirp_samples(19_000), SAMPLE_RATE) == 12.5
    assert played[0][:4] == b"RIFF"


# ---------------------------------------------------------------- RemoteAgent wiring (#95, #97)

def _runtime(tmp_path, monkeypatch):
    monkeypatch.setenv("PHONE_PROCTOR_MODE", "local")
    monkeypatch.setenv("PHONE_PROCTOR_CONSENT_CAMERA", "1")
    monkeypatch.delenv("PHONE_PROCTOR_CONSENT_MIC", raising=False)
    return build_runtime(parse_args(["--mode", "local", "--gateway", "ws://127.0.0.1/agent"]), wal_path=tmp_path / "agent.sqlite")


class _Sensor:
    def start(self): pass
    def stop(self): pass
    def sample(self): return {"face_count": 1}
    def read_frame(self): return np.zeros((4, 4, 3), dtype=np.uint8)


class _Socket:
    def __init__(self, script, stop, on_send=None):
        self.script, self.stop, self.sent, self.on_send = list(script), stop, [], on_send

    async def send(self, raw):
        self.sent.append(json.loads(raw))
        if self.on_send:
            self.on_send(self.sent[-1], self)

    async def recv(self):
        await asyncio.sleep(0)
        if not self.script:
            self.stop.set()
            raise asyncio.TimeoutError()
        item = self.script.pop(0)
        return json.dumps(item(self) if callable(item) else item)


class _Publisher:
    def __init__(self, **kwargs):
        self.kwargs = kwargs

    async def run(self, stop):
        await stop.wait()


def test_microphone_is_asked_only_when_policy_requests_it_and_consent_reaches_readiness(tmp_path, monkeypatch):
    runtime = _runtime(tmp_path, monkeypatch)
    asked = []
    try:
        agent = RemoteAgent(runtime, CREDENTIALS, sensor_factory=_Sensor, media_token=lambda: {}, media_publisher_factory=_Publisher,
                            microphone=lambda: b"\0\0" * 480, microphone_consent=lambda: asked.append(True))
        statuses = []

        def answer(socket):
            # The candidate allows the microphone while the connection is up.
            agent.set_microphone_consent(True)
            return {"v": 1, "type": "heartbeat-ok"}
        resumed = {"session_id": SESSION, "camera_enabled": True, "microphone_enabled": True, "media_transport": "livekit"}
        socket = _Socket([{"v": 1, "type": "hello-ok"}, {"v": 1, "type": "resumed", "payload": resumed}, {"v": 1, "type": "agent-status-ok"},
                          answer, {"v": 1, "type": "agent-status-ok"}, {"v": 1, "type": "heartbeat-ok"}], agent.stopped,
                         on_send=lambda message, _s: statuses.append(message["payload"]["allowed_capabilities"]) if message["type"] == "agent-status" else None)

        async def scenario():
            await agent.connection(socket)
            await agent.stop_media()
        asyncio.run(scenario())
        assert asked == [True], "asked once, after the policy was known"
        assert statuses[0] == ["camera"] and statuses[-1] == ["camera", "microphone"], "readiness follows the consent"
        assert runtime.supervisor.consent.granted(Capability.MICROPHONE)
        consent_rows = [json.loads(row["payload_json"]) for row in runtime.wal.pending() if row["event_type"] == "CONSENT_CHANGED"]
        assert consent_rows[0]["capability"] == "microphone" and consent_rows[0]["granted"] is True
        assert "microphone" in agent.media_sources(), "the publisher now includes the consented microphone"
    finally:
        runtime.close()


def test_withdrawing_microphone_consent_stops_capture_at_once_and_gates_reads(tmp_path, monkeypatch):
    runtime = _runtime(tmp_path, monkeypatch)
    reads, stops = [], []
    try:
        agent = RemoteAgent(runtime, CREDENTIALS, sensor_factory=_Sensor, media_token=lambda: {}, media_publisher_factory=_Publisher,
                            microphone=lambda: reads.append(1) or b"\0\0" * 480, microphone_stop=lambda: stops.append(True))
        agent.microphone_enabled = True
        agent.media_transport = "livekit"
        agent.connected = True
        runtime.supervisor.desired_lifecycle_state = LifecycleState.IN_EXAM
        monkeypatch.setattr(runtime.supervisor, "may_start_ai", lambda: True)
        agent.set_microphone_consent(True)

        async def scenario():
            agent.start_media("livekit")
            publisher = agent.media_publisher
            read = publisher.kwargs["microphone"]
            assert read() and reads == [1]
            agent.set_microphone_consent(False)
            assert stops == [True], "capture stops when consent is withdrawn, not at the next publisher pass"
            assert read() is None and reads == [1], "the device is never read (or reopened) without consent"
            agent.set_microphone_consent(True)
            runtime.supervisor.desired_lifecycle_state = LifecycleState.PAUSED
            assert read() is None and reads == [1], "no audio while paused"
            publisher.kwargs["microphone_stop"]()
            assert stops == [True, True]
            await agent.stop_media()
        asyncio.run(scenario())
    finally:
        runtime.close()


@pytest.mark.parametrize("resumed", [
    {"microphone_enabled": False, "media_transport": "livekit"},
    {"microphone_enabled": True, "media_transport": "preview"},
])
def test_no_microphone_prompt_or_capability_without_a_livekit_audio_policy(tmp_path, monkeypatch, resumed):
    runtime = _runtime(tmp_path, monkeypatch)
    asked = []
    try:
        agent = RemoteAgent(runtime, CREDENTIALS, sensor_factory=_Sensor, media_publisher_factory=_Publisher,
                            microphone=lambda: None, microphone_consent=lambda: asked.append(True))
        socket = _Socket([{"v": 1, "type": "hello-ok"}, {"v": 1, "type": "resumed", "payload": {"session_id": SESSION, "camera_enabled": True, **resumed}},
                          {"v": 1, "type": "agent-status-ok"}], agent.stopped)
        asyncio.run(agent.connection(socket))
        assert asked == []
        agent.set_microphone_consent(True)
        assert "microphone" not in agent.status()["payload"]["allowed_capabilities"]
    finally:
        runtime.close()


def test_beacon_runs_behind_the_policy_flag_and_journals_played_chirps(tmp_path, monkeypatch):
    runtime = _runtime(tmp_path, monkeypatch)
    try:
        agent = RemoteAgent(runtime, CREDENTIALS, sensor_factory=_Sensor, beacon_fetch=lambda: {}, beacon_sink=None)
        socket = _Socket([{"v": 1, "type": "hello-ok"},
                          {"v": 1, "type": "resumed", "payload": {"session_id": SESSION, "camera_enabled": True, "audio_beacon_enabled": True}},
                          {"v": 1, "type": "agent-status-ok"}], agent.stopped)

        async def scenario():
            await agent.connection(socket)
            assert agent._beacon_task is not None
            assert agent.beacon_active() is False, "not before the exam starts"
            runtime.supervisor.desired_lifecycle_state = LifecycleState.IN_EXAM
            monkeypatch.setattr(runtime.supervisor, "may_start_ai", lambda: True)
            assert agent.beacon_active() is True
            agent._beacon_report({"event_type": "BEACON_PLAYED", "beacon_id": 4, "played_at": 123})
            await agent.stop_beacon()
            assert agent._beacon_task is None
        asyncio.run(scenario())
        row = [r for r in runtime.wal.pending() if r["event_type"] == "BEACON_PLAYED"][0]
        assert json.loads(row["payload_json"]) == {"event_type": "BEACON_PLAYED", "beacon_id": 4, "played_at": 123}
        off = RemoteAgent(runtime, CREDENTIALS, sensor_factory=_Sensor, beacon_fetch=lambda: {})
        off.start_beacon(False)
        assert off._beacon_task is None
    finally:
        runtime.close()


# ---------------------------------------------------------------- Qt audio and the desktop window

@pytest.fixture(scope="module")
def qt():
    import subprocess
    import sys
    environment = {**os.environ, "QT_QPA_PLATFORM": "offscreen"}
    probe = subprocess.run([sys.executable, "-c",
        "from PySide6.QtWidgets import QApplication; from PySide6.QtWebEngineCore import QWebEnginePage; "
        "from PySide6.QtMultimedia import QAudioSink; app = QApplication([]); print('offscreen-ready')"],
        env=environment, capture_output=True, text=True, timeout=20)
    if probe.returncode or "offscreen-ready" not in probe.stdout:
        pytest.skip("Offscreen PySide6/Qt Multimedia is unavailable: " + (probe.stderr or probe.stdout)[-600:])
    os.environ["QT_QPA_PLATFORM"] = "offscreen"
    from agent import desktop_client
    application = desktop_client.QApplication.instance() or desktop_client.QApplication([])
    yield desktop_client, application
    application.processEvents()


class _NullDevice:
    def isNull(self):
        return True


def test_microphone_frames_are_10ms_48k_mono_and_conversion_handles_device_formats(qt):
    from agent.qt_audio import FRAME_SAMPLES, MicrophoneCapture, _format, from_device
    from PySide6.QtMultimedia import QAudioFormat
    clock = SimpleNamespace(t=0.0)
    mic = MicrophoneCapture(device_factory=lambda: _NullDevice(), clock=lambda: clock.t)
    assert mic.available() is False
    stereo = _format(44_100, 2, QAudioFormat.SampleFormat.Float)
    tone = np.sin(np.arange(4410) / 44_100 * 2 * np.pi * 440).astype("<f4")
    converted = from_device(np.repeat(tone[:, None], 2, axis=1).tobytes(), stereo)
    assert abs(len(converted) - 4800) <= 1 and converted.dtype == np.dtype("<i2")
    mic._io = object()  # pretend the device is open
    mic.accept(np.zeros(FRAME_SAMPLES * 2 + 100, dtype="<i2").tobytes(), _format(48_000, 1))
    chunk = mic.read()
    assert len(chunk) == FRAME_SAMPLES * 2 * 2, "whole 10 ms frames only"
    assert mic.read() is None, "the 100-sample remainder waits for more audio"
    clock.t = 10.0
    mic._source = None
    mic._check_idle()
    assert not mic.running, "closed again once the publisher stops reading"


def test_microphone_request_stop_discards_audio_and_closes_the_device(qt):
    from agent.qt_audio import FRAME_SAMPLES, MicrophoneCapture, _format
    mic = MicrophoneCapture(device_factory=lambda: _NullDevice())
    mic._io = object()
    mic.accept(np.zeros(FRAME_SAMPLES * 3, dtype="<i2").tobytes(), _format(48_000, 1))
    mic.request_stop()
    assert mic._buffered == 0, "audio captured before the withdrawal is never handed out"
    qt[1].processEvents()
    assert not mic.running


def test_tone_sink_without_an_output_device_reports_nothing(qt):
    from agent.qt_audio import QtToneSink
    sink = QtToneSink(device_factory=lambda: _NullDevice())
    assert sink.play(chirp_samples(19_000), SAMPLE_RATE) is None


@pytest.fixture
def window(qt, monkeypatch):
    import argparse
    desktop, application = qt

    class Settings:
        def __init__(self, *_): pass
        def value(self, *_): return None
        def setValue(self, *_): pass
    monkeypatch.setattr(desktop, "QSettings", Settings)
    window = desktop.DesktopWindow(argparse.Namespace(api="http://localhost", development=True, cert_dir=None))
    window.show()
    application.processEvents()
    yield window
    if window.microphone_box is not None:
        window.microphone_box.close()
    window.close()
    window.deleteLater()
    application.processEvents()


def test_microphone_consent_prompt_explains_who_hears_it_and_relays_the_answer(qt, window, monkeypatch):
    desktop, application = qt
    relayed = []
    recorded = []

    class Loop:
        def call_soon_threadsafe(self, fn, *args):
            relayed.append((fn, args))
    agent = SimpleNamespace(set_microphone_consent=lambda granted: None)
    window.agent, window.loop = agent, Loop()
    # #123: the answer is recorded with the exam service before the microphone turns on.
    window.consent_target = ({"session_id": "s"}, None)
    window.consent_runner = lambda work: work()
    monkeypatch.setattr(desktop, "record_consent", lambda origin, credentials, items, cert=None: recorded.append(items[0]["granted"]))
    window.microphone_consent_requested.emit()
    application.processEvents()
    box = window.microphone_box
    assert box is not None and box.isVisible()
    text = box.informativeText()
    # v2 (#107): sound is recorded only in a clip that starts at a speech flag, never before it.
    assert "invigilators assigned to this exam" in text and "sound is not recorded" in text and "starts at the flag" in text
    assert "Nothing before the flag is recorded" in text
    allow = next(button for button in box.buttons() if button.text() == "Allow microphone")
    allow.click()
    application.processEvents()
    assert relayed == [(agent.set_microphone_consent, (True,))]
    assert window.microphone_answer is True and window.microphone_box is None

    window.ask_microphone_consent()
    application.processEvents()
    decline = next(button for button in window.microphone_box.buttons() if button.text() == "Don't allow")
    decline.click()
    application.processEvents()
    assert relayed[-1][1] == (False,) and window.microphone_answer is False
    assert recorded == [True, False], "both answers are recorded; the no is a withdrawal"

    # The service could not store a yes: the microphone stays off and the candidate is told to retry.
    def unavailable(*_args, **_kwargs):
        raise desktop.ConsentNotRecorded(desktop.CONSENT_NOT_SAVED_TEXT)
    monkeypatch.setattr(desktop, "record_consent", unavailable)
    relayed.clear()
    window.ask_microphone_consent()
    application.processEvents()
    next(button for button in window.microphone_box.buttons() if button.text() == "Allow microphone").click()
    application.processEvents()
    assert relayed == [(agent.set_microphone_consent, (False,))], "never turned on"
    assert window.microphone_answer is False
    window.agent = window.loop = None


def _mic_harness(desktop, window, monkeypatch, record=None):
    """#130: answers recorded by deferred work (`works`), run in whatever order a test chooses."""
    relayed, recorded, works = [], [], []

    class Loop:
        def call_soon_threadsafe(self, fn, *args):
            relayed.append(args)
    window.agent, window.loop = SimpleNamespace(set_microphone_consent=lambda granted: None), Loop()
    window.consent_target = ({"session_id": "s"}, None)
    window.consent_runner = works.append

    def store(origin, credentials, items, cert=None):
        recorded.append(items[0]["granted"])
        if record is not None:
            record(len(recorded))
    monkeypatch.setattr(desktop, "record_consent", store)
    return relayed, recorded, works


@pytest.mark.parametrize("order", [(1, 0), (0, 1)])
def test_a_stale_yes_never_turns_the_microphone_on_after_a_later_no(qt, window, monkeypatch, order):
    """Judge repro (j3/test_mic_race.py): a slow 'yes' finished after a later 'no' and turned the microphone
    on, with the server's last record a grant. Answers are numbered and recorded one at a time; only the
    latest is applied, so the server record and the microphone both follow the candidate's last answer."""
    desktop, application = qt
    relayed, recorded, works = _mic_harness(desktop, window, monkeypatch)
    window.answer_microphone(True)
    window.answer_microphone(False)
    assert relayed == [(False,)]
    for index in order:
        works[index]()
    application.processEvents()
    assert window.microphone_answer is False
    assert recorded[-1] is False, "the server's last record is the candidate's last answer"
    assert (True,) not in relayed, "microphone turned on although the latest answer is no"
    window.agent = window.loop = None


def test_a_no_given_while_a_yes_is_being_stored_wins(qt, window, monkeypatch):
    """The candidate says no while the yes is on the wire: the yes is not applied once stored, and the
    no is recorded after it (one record at a time), so the server's last record is the withdrawal."""
    desktop, application = qt
    relayed, recorded, works = _mic_harness(
        desktop, window, monkeypatch, record=lambda count: count == 1 and window.answer_microphone(False))
    saved = []
    window.microphone_answer_saved.connect(saved.append)
    window.answer_microphone(True)
    works[0]()
    for work in works[1:]:
        work()
    application.processEvents()
    assert saved == [], "a replaced yes is not even reported as saved"
    assert recorded == [True, False]
    assert relayed == [(False,)] and window.microphone_answer is False
    window.agent = window.loop = None


def test_the_latest_yes_is_applied_and_a_stale_saved_signal_is_ignored(qt, window, monkeypatch):
    desktop, application = qt
    relayed, recorded, works = _mic_harness(desktop, window, monkeypatch)
    window.answer_microphone(False)
    window.answer_microphone(True)
    for work in reversed(works):
        work()
    application.processEvents()
    assert recorded[-1] is True and relayed[-1] == (True,) and window.microphone_answer is True
    # A 'saved' notice for an answer the candidate has since replaced is ignored on the GUI thread.
    relayed.clear()
    stale = window.microphone_sequence
    window.answer_microphone(False)
    window.microphone_answer_saved.emit(stale)
    application.processEvents()
    assert relayed == [(False,)] and window.microphone_answer is False
    window.agent = window.loop = None


def test_connect_stops_with_a_retry_message_when_consent_cannot_be_recorded(qt, window, monkeypatch, tmp_path):
    """#123: the server refuses media, checks and hints without consent records, so the laptop app
    must not carry on "best effort" when posting them fails. It shows a retry message, keeps the
    enrollment for Reconnect, and never starts the exam agent."""
    desktop, application = qt
    import uuid as uuid_module
    problems, sent = [], []
    window.problem.connect(problems.append)
    for name in ("CAMERA", "SCREEN", "INTEGRITY"):  # run_agent sets these; restore them afterwards
        monkeypatch.setenv("PHONE_PROCTOR_CONSENT_" + name, "0")
    monkeypatch.setattr(desktop, "build_runtime", lambda *_a, **_k: SimpleNamespace(close=lambda: None))
    monkeypatch.setattr(desktop, "load_credentials", lambda *_a, **_k: {"session_id": "s", "refresh_token": "r", "device_credential_id": "d"})
    monkeypatch.setattr(desktop, "open_desktop", lambda *_a, **_k: "proof")
    monkeypatch.setattr(desktop, "user_data_root", lambda: tmp_path)
    window.config.gateway = "ws://localhost/agent"

    def refuse(origin, credentials, items, cert=None):
        sent.append([item["notice_id"] for item in items])
        raise desktop.ConsentNotRecorded(desktop.CONSENT_NOT_SAVED_TEXT)
    monkeypatch.setattr(desktop, "record_consent", refuse)

    def no_agent(*_a, **_k):
        raise AssertionError("the exam agent must not start without recorded consent")
    monkeypatch.setattr(desktop, "RemoteAgent", no_agent)
    window.run_agent("token", str(uuid_module.uuid4()), False)
    application.processEvents()
    assert sent == [[desktop.CAMERA_CONSENT_NOTICE, desktop.INTEGRITY_CONSENT_NOTICE, desktop.SCREEN_CONSENT_NOTICE]]
    assert problems == [desktop.CONSENT_NOT_SAVED_TEXT]
    assert "Reconnect to my exam" in desktop.CONSENT_NOT_SAVED_TEXT
    assert window.agent is None
    assert window.resume_button.isVisibleTo(window), "the candidate can retry without a new token"


def test_screen_code_window_appears_only_while_the_exam_window_is_capture_protected(qt, window, monkeypatch):
    desktop, application = qt
    protected = {}
    monkeypatch.setattr(desktop, "set_capture_protection", lambda hwnd, enabled: protected.__setitem__(hwnd, enabled) or True)
    monkeypatch.setattr(window, "isActiveWindow", lambda: True)
    window.show_screen_code("ABC234")
    assert window.screen_code_overlay is None, "unprotected exam window: the in-page badge is visible in the stream"
    window.set_screen_policy(True)
    assert window.screen_code_wanted.is_set()
    window.show_screen_code("ABC234")
    application.processEvents()
    overlay = window.screen_code_overlay
    assert overlay.isVisible() and overlay.label.text() == "ABC234"
    flags = overlay.windowFlags()
    for flag in (desktop.Qt.WindowType.Tool, desktop.Qt.WindowType.WindowStaysOnTopHint, desktop.Qt.WindowType.FramelessWindowHint,
                 desktop.Qt.WindowType.WindowTransparentForInput, desktop.Qt.WindowType.WindowDoesNotAcceptFocus):
        assert flags & flag, flag
    assert protected[int(window.winId())] is True and protected[int(overlay.winId())] is False, "the code window is never protected"
    frame = window.geometry()
    assert overlay.x() + overlay.sizeHint().width() <= frame.right() and overlay.y() + overlay.sizeHint().height() <= frame.bottom()
    window.set_screen_policy(False)
    application.processEvents()
    assert not overlay.isVisible() and not window.screen_code_wanted.is_set()


def test_screen_code_is_polled_only_while_wanted(qt, window):
    import threading
    desktop, application = qt
    stop = threading.Event()
    fetched = []

    def fetch():
        fetched.append(True)
        stop.set()
        return {"code": "XYZ789"}
    codes = []
    window.screen_code_changed.connect(codes.append)
    worker = threading.Thread(target=window.poll_screen_code, args=(CREDENTIALS, None, stop, fetch))
    worker.start()
    worker.join(0.8)
    assert fetched == [], "nothing fetched while the exam window is not protected"
    window.screen_code_wanted.set()
    worker.join(5)
    application.processEvents()
    assert fetched == [True] and codes[-1] == "XYZ789"
    window.screen_code_wanted.clear()
