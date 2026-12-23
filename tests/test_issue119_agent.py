"""Regression tests for the laptop agent findings of #119 (Python judge, round 1).

Each test reproduces a judge finding: lost acks, a transient camera failure at START/RESUME,
the check-capture race, a sticky microphone failure, Qt screens queried off the GUI thread,
and an unvalidated beacon schedule.
"""
from __future__ import annotations

import asyncio
import json
import math
import threading
import time
from types import SimpleNamespace

import numpy as np
import pytest

from agent import integrity, live_publisher, remote
from agent.beacon import CHIRP_MS, BeaconPlayer
from agent.consent import ConsentRecord
from agent.remote import HaarFaceSensor, RemoteAgent
from agent.supervisor import AgentSupervisor, LifecycleState
from agent.wal import EventWal
from test_live_media import _publisher, _run_for, fake_rtc
from test_media_phase1 import FakeClock, FakeSink, _run_player, _schedule, qt  # noqa: F401 (qt is a fixture)
from test_phase0_agent import SESSION, _credentials, _runtime, _Sensor


# ---------------------------------------------------------------- lost acks


class _ReplaySocket:
    """The server already durably holds seq 1..`held` (its acks were lost with the old socket)."""

    def __init__(self, stop: asyncio.Event, held: int, ack: int | None = None) -> None:
        self.stop = stop
        self.sent: list[dict] = []
        self.idle = 0
        self.ack = held if ack is None else ack
        self.queue = [{"v": 1, "type": "hello-ok"},
                      {"v": 1, "type": "resumed", "payload": {"session_id": SESSION, "camera_enabled": True, "acked_through": held}}]

    async def send(self, raw):
        message = json.loads(raw)
        self.sent.append(message)
        if message["type"] == "event":
            self.queue.append({"v": 1, "type": "ack", "payload": {"acked_through": self.ack}})
        if message["type"] == "agent-status":
            self.queue.append({"v": 1, "type": "agent-status-ok"})

    async def recv(self):
        if not self.queue:
            self.idle += 1
            if self.idle > 3:
                self.stop.set()
            await asyncio.sleep(0.25)  # the agent's 0.2 s receive timeout fires first
            raise asyncio.TimeoutError()
        return json.dumps(self.queue.pop(0))


def test_resumed_acked_through_acks_the_journal_and_a_duplicate_ack_is_accepted(tmp_path, monkeypatch):
    runtime = _runtime(tmp_path, monkeypatch)
    try:
        for i in range(40):
            runtime.wal.append("NOTE", {"i": i})
        agent = RemoteAgent(runtime, _credentials(), sensor_factory=_Sensor)
        socket = _ReplaySocket(agent.stopped, held=40)
        asyncio.run(agent.connection(socket))  # used to raise PermissionError and stop the agent for good
        assert runtime.wal.acked_through() == 40
        assert not [m for m in socket.sent if m["type"] == "event" and m["seq_no"] <= 40], "events the server already holds are not resent"
        assert agent._highest_sent >= 40
    finally:
        runtime.close()


def test_an_ack_up_to_the_journal_head_is_accepted_but_beyond_it_is_refused(tmp_path, monkeypatch):
    runtime = _runtime(tmp_path, monkeypatch)
    try:
        for i in range(30):
            runtime.wal.append("NOTE", {"i": i})
        # The first flush sends 20 events, yet the server may ack the 30 it holds from an earlier socket.
        agent = RemoteAgent(runtime, _credentials(), sensor_factory=_Sensor)
        asyncio.run(agent.connection(_ReplaySocket(agent.stopped, held=0, ack=30)))
        assert runtime.wal.acked_through() == 30
        runtime.wal.append("NOTE", {"i": 30})
        agent = RemoteAgent(runtime, _credentials(), sensor_factory=_Sensor)
        with pytest.raises(PermissionError):
            asyncio.run(agent.connection(_ReplaySocket(agent.stopped, held=30, ack=99)))
    finally:
        runtime.close()


# ---------------------------------------------------------------- camera failure at START / RESUME


def _start_failing_once(tmp_path):
    supervisor = AgentSupervisor(wal=EventWal(tmp_path / "w.sqlite"), consent=ConsentRecord(camera=True))
    supervisor.apply_consent()
    calls = {"n": 0}

    def start():
        calls["n"] += 1
        if calls["n"] == 1:
            raise RuntimeError("Consented camera is unavailable; observation was blocked")  # webcam busy for a moment
    supervisor.on_start = start
    return supervisor, calls


def test_a_transient_camera_failure_at_start_degrades_and_a_resume_recovers(tmp_path):
    supervisor, _calls = _start_failing_once(tmp_path)
    first = supervisor.handle_command({"idempotency_key": "k1", "type": "EXAM_START", "control_generation": 1})
    assert first["ok"] is False and first["state"] == "DEGRADED" and first.get("retryable") is True
    assert supervisor.desired_lifecycle_state is LifecycleState.IN_EXAM
    assert supervisor.observed_lifecycle_state is LifecycleState.DEGRADED and not supervisor.may_start_ai()
    unavailable = [json.loads(r["payload_json"]) for r in supervisor.wal.pending(limit=100) if r["event_type"] == "OBSERVATION_UNAVAILABLE"]
    assert unavailable and unavailable[-1]["capability"] == "camera" and unavailable[-1]["reason"] == "camera_start_failed"
    retry = supervisor.handle_command({"idempotency_key": "k2", "type": "EXAM_RESUME", "control_generation": 2})
    again = supervisor.handle_command({"idempotency_key": "k3", "type": "EXAM_START", "control_generation": 3})
    assert retry["ok"] is True and supervisor.desired_lifecycle_state is LifecycleState.IN_EXAM, (first, retry, again)
    assert supervisor.may_start_ai()


def test_a_repeated_start_also_retries_the_camera(tmp_path):
    supervisor, calls = _start_failing_once(tmp_path)
    supervisor.handle_command({"idempotency_key": "k1", "type": "EXAM_START", "control_generation": 1})
    again = supervisor.handle_command({"idempotency_key": "k2", "type": "EXAM_START", "control_generation": 2})
    assert again["ok"] is True and calls["n"] == 2 and supervisor.may_start_ai()
    # Once running, a further START is refused as before.
    late = supervisor.handle_command({"idempotency_key": "k3", "type": "EXAM_START", "control_generation": 3})
    assert late["ok"] is False and supervisor.may_start_ai()


def test_a_kick_after_a_failed_start_is_terminal(tmp_path):
    supervisor, calls = _start_failing_once(tmp_path)
    supervisor.handle_command({"idempotency_key": "k1", "type": "EXAM_START", "control_generation": 1})
    supervisor.handle_command({"idempotency_key": "k2", "type": "KICK", "control_generation": 2})
    retry = supervisor.handle_command({"idempotency_key": "k3", "type": "EXAM_START", "control_generation": 3})
    assert retry["ok"] is False and calls["n"] == 1 and supervisor.desired_lifecycle_state is LifecycleState.BLOCKED


# ---------------------------------------------------------------- check capture race


class _SlowSensor:
    def __init__(self):
        self.open = False

    def start(self):
        time.sleep(0.4)  # cv2.VideoCapture(0) takes about a second on Windows
        self.open = True

    def stop(self):
        self.open = False

    def sample(self):
        return {"face_count": 1}


def test_a_fast_cancel_of_a_check_capture_closes_the_webcam(tmp_path, monkeypatch):
    runtime = _runtime(tmp_path, monkeypatch)
    try:
        agent = RemoteAgent(runtime, _credentials(), sensor_factory=_SlowSensor)
        runtime.supervisor.apply_consent()
        opening = threading.Thread(target=agent.set_check_capture, args=(True,))
        opening.start()
        time.sleep(0.05)
        closing = threading.Thread(target=agent.set_check_capture, args=(False,))
        closing.start()
        opening.join()
        closing.join()
        assert not agent.sensor.open and not agent.check_capture and not agent.check_camera
    finally:
        runtime.close()


def test_a_camera_stopped_while_it_opens_is_released(monkeypatch):
    import cv2
    released = []

    class SlowCapture:
        def __init__(self, index):
            time.sleep(0.3)

        def isOpened(self):
            return True

        def set(self, *_):
            return True

        def release(self):
            released.append(True)

    monkeypatch.setattr(cv2, "VideoCapture", SlowCapture)
    monkeypatch.setattr(cv2, "CascadeClassifier", lambda path: SimpleNamespace(empty=lambda: False), raising=False)
    monkeypatch.setattr(cv2, "data", SimpleNamespace(haarcascades=""), raising=False)
    sensor = HaarFaceSensor()
    opening = threading.Thread(target=sensor.start)
    opening.start()
    time.sleep(0.05)
    sensor.stop()
    opening.join()
    assert sensor.camera is None and released == [True], "the late camera is released, not left open"
    sensor.start()
    assert sensor.camera is not None, "a later start opens it normally"
    sensor.stop()


# ---------------------------------------------------------------- microphone


class _NullDevice:
    def isNull(self):
        return True


def test_a_failed_microphone_open_is_retried_with_backoff(qt):  # noqa: F811
    from agent.qt_audio import MicrophoneCapture
    clock = SimpleNamespace(t=0.0)
    mic = MicrophoneCapture(device_factory=lambda: _NullDevice(), clock=lambda: clock.t)
    requests = []
    mic._start_requested.connect(lambda: requests.append(clock.t))
    assert mic.read() is None and requests == [0.0]
    mic._start()  # no device: fails
    assert mic.failed
    clock.t = 0.5
    mic.read()
    assert requests == [0.0], "not hammered while backing off"
    clock.t = 1.1
    mic.read()
    assert requests == [0.0, 1.1], "retried after the backoff"
    mic._start()
    clock.t = 2.5
    mic.read()
    assert requests == [0.0, 1.1], "the second backoff is longer"
    clock.t = 3.2
    mic.read()
    assert requests == [0.0, 1.1, 3.2]
    for _ in range(10):
        mic._start()
    clock.t += 29.0
    mic.read()
    assert len(requests) == 3, "backoff grows"
    clock.t += 2.0
    mic.read()
    assert len(requests) == 4, "but is capped at 30 s"


def test_missing_microphone_audio_is_journaled_once_and_cleared_when_audio_returns(monkeypatch):
    monkeypatch.setattr(live_publisher, "MIC_SILENCE_S", 0.2)
    rtc = fake_rtc()
    audio = {"on": False}
    publisher, reports, _active = _publisher(rtc, allowed=("microphone",),
                                             microphone=lambda: b"\x01\x00" * 480 if audio["on"] else None)
    asyncio.run(_run_for(publisher, 3, until=lambda: reports))
    assert reports == [("microphone", "no_audio")]

    # Audio arriving in bursts with short gaps (a 10 ms frame is not always buffered yet) is live.
    rtc = fake_rtc()

    def bursty():
        return b"\x01\x00" * 480 if int(time.monotonic() * 1000 / 50) % 3 == 0 else None
    publisher, reports, _active = _publisher(rtc, allowed=("microphone",), microphone=bursty)
    asyncio.run(_run_for(publisher, 0.8))
    assert reports == [], "a live microphone is not reported"


# ---------------------------------------------------------------- Qt screens off the GUI thread


def test_the_qt_screen_count_is_served_from_a_cache_off_the_gui_thread(monkeypatch):
    monkeypatch.setattr(integrity, "_qt_screens", None)
    seen = {}

    def worker():
        try:
            integrity.qt_monitor_count()
        except OSError as error:
            seen["error"] = str(error)
        integrity.set_qt_screen_count(2)
        seen["count"] = integrity.qt_monitor_count()

    import PySide6.QtGui as gui

    def touched(*_):
        raise AssertionError("QGuiApplication touched off the GUI thread")
    monkeypatch.setattr(gui.QGuiApplication, "screens", staticmethod(touched))
    thread = threading.Thread(target=worker)
    thread.start()
    thread.join()
    assert "error" in seen and seen["count"] == 2


def test_the_desktop_window_keeps_the_screen_count_cache_current(qt, monkeypatch):  # noqa: F811
    import argparse
    desktop, application = qt
    monkeypatch.setattr(integrity, "_qt_screens", None)

    class Settings:
        def __init__(self, *_): pass
        def value(self, *_): return None
        def setValue(self, *_): pass
    monkeypatch.setattr(desktop, "QSettings", Settings)
    window = desktop.DesktopWindow(argparse.Namespace(api="http://localhost", development=True, cert_dir=None))
    try:
        assert integrity._qt_screens == len(application.screens())
    finally:
        window.close()
        window.deleteLater()
        application.processEvents()


# ---------------------------------------------------------------- beacon schedule


def test_the_beacon_drops_nan_and_out_of_range_chirps_and_clamps_their_length():
    clock = FakeClock(1_000.0)
    now = 1_000_000.0
    schedule = _schedule(now, [(1, now + 100), (2, now + 200), (3, now + 300), (4, now + 400), (5, now + 500)])
    chirps = schedule["chirps"]
    chirps[0]["at"] = math.nan
    chirps[1]["freq_hz"] = math.inf
    chirps[2]["freq_hz"] = 90_000  # beyond the 48 kHz output's Nyquist limit
    chirps[3]["duration_ms"] = 10 ** 9  # would allocate gigabytes
    sink = FakeSink(clock)
    events = []
    player = BeaconPlayer(fetch=lambda: schedule, sink=sink, active=lambda: True, report=events.append, clock=clock, sleep=clock.sleep)
    _run_player(player, lambda event: event.get("beacon_id") == 5, clock)
    assert [e["beacon_id"] for e in events] == [4, 5]
    assert max(length for _, length, _, _ in sink.played) <= 48 * 1000, "a chirp lasts at most a second"


def test_a_beacon_schedule_with_a_nan_server_time_is_refused():
    clock = FakeClock(1_000.0)
    player = BeaconPlayer(fetch=lambda: _schedule(math.nan, [(1, 1_000_100.0)]), sink=FakeSink(clock), active=lambda: True,
                          report=lambda e: None, clock=clock, sleep=clock.sleep)
    assert asyncio.run(player.refill()) is False and player.queue == []
    assert math.isfinite(player.offset_ms)


def test_a_failing_report_does_not_stop_the_beacon():
    clock = FakeClock(10.0)
    now = 10_000.0
    calls = []

    def report(event):
        calls.append(event["event_type"])
        raise OSError("journal full")
    player = BeaconPlayer(fetch=lambda: _schedule(now, [(1, now + 100), (2, now + 200)]), sink=None, active=lambda: True,
                          report=report, clock=clock, sleep=clock.sleep)

    async def scenario():
        stop = asyncio.Event()
        task = asyncio.create_task(player.run(stop))
        await asyncio.sleep(0.2)
        assert not task.done(), "the beacon task survived the failing report"
        stop.set()
        await asyncio.wait_for(task, 5)
    asyncio.run(scenario())
    assert calls[:1] == ["OBSERVATION_UNAVAILABLE"]
