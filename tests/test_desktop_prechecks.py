"""Laptop pre-exam checks (#101): HTTP client, the Qt "Before your exam" screen (offscreen) and
the agent's webcam publishing during a laptop check. Fakes only."""
from __future__ import annotations

import argparse
import base64
import os
import subprocess
import sys
import time

import numpy as np
import pytest

from agent import prechecks
from agent.bootstrap import build_runtime, parse_args
from agent.live_publisher import MEDIA_TRANSPORT_LIVEKIT, SOURCE_CAMERA, SOURCE_MICROPHONE
from agent.remote import RemoteAgent
from agent.supervisor import LifecycleState

SESSION = "11111111-2222-4333-8444-555555555555"
CREDENTIALS = {"session_id": SESSION, "device_credential_id": "dev-1", "refresh_token": "secret-1"}


# ---------------------------------------------------------------- HTTP


class Response:
    def __init__(self, status, body):
        self.status_code, self._body = status, body

    def json(self):
        return self._body


def test_client_uses_the_desktop_path_and_device_credential(monkeypatch):
    calls = []

    def get(url, headers=None, **kw):
        calls.append(("GET", url, headers, None))
        return Response(200, {"steps": [], "ready": False})

    def post(url, headers=None, json=None, **kw):
        calls.append(("POST", url, headers, json))
        if url.endswith("/start"):
            return Response(200, {"step": "id_face", "state": "in_progress", "started_at": 1})
        if url.endswith("/gaze_calibration/complete"):
            return Response(409, {"code": "CONFLICT", "error": "Start this step first."})
        return Response(200, {"step": "id_face", "state": "submitted"})

    monkeypatch.setattr(prechecks.requests, "get", get)
    monkeypatch.setattr(prechecks.requests, "post", post)
    client = prechecks.ChecksClient("https://exam.example", CREDENTIALS)
    assert client.fetch() == {"steps": [], "ready": False}
    client.start("id_face")
    client.complete("id_face", b"\xff\xd8jpeg")
    method, url, headers, body = calls[-1]
    assert url == f"https://exam.example/api/v1/desktop/{SESSION}/checks/id_face/complete"
    assert headers == {"Authorization": "Bearer secret-1", "X-Device-Credential-Id": "dev-1"}
    assert base64.b64decode(body["still_base64"]) == b"\xff\xd8jpeg"
    assert isinstance(body["ended_at"], int)
    with pytest.raises(prechecks.CheckRefused) as refused:
        client.complete("gaze_calibration")
    assert refused.value.code == "CONFLICT" and str(refused.value) == "Start this step first."
    # A server without checks has nothing to do.
    monkeypatch.setattr(prechecks.requests, "get", lambda *a, **k: Response(404, {}))
    assert client.fetch() == {"steps": [], "ready": True}
    monkeypatch.setattr(prechecks.requests, "get", lambda *a, **k: Response(401, {}))
    with pytest.raises(PermissionError):
        client.fetch()


def test_still_is_a_jpeg_under_300_kb_even_for_a_noisy_large_frame():
    rng = np.random.default_rng(1)
    frame = rng.integers(0, 255, (1080, 1920, 3), dtype=np.uint8)
    still = prechecks.encode_still(frame)
    assert still[:2] == b"\xff\xd8" and len(still) <= prechecks.MAX_STILL_BYTES


# ---------------------------------------------------------------- agent: webcam during a laptop check


class Sensor:
    def __init__(self):
        self.open = False

    def start(self):
        self.open = True

    def stop(self):
        self.open = False

    def sample(self):
        return {"face_count": 1}

    def read_frame(self):
        return np.zeros((4, 4, 3), np.uint8) if self.open else None


def test_a_laptop_check_publishes_only_the_webcam_and_closes_it_afterwards(tmp_path, monkeypatch):
    monkeypatch.setenv("PHONE_PROCTOR_MODE", "local")
    monkeypatch.setenv("PHONE_PROCTOR_CONSENT_CAMERA", "1")
    runtime = build_runtime(parse_args(["--mode", "local", "--gateway", "ws://127.0.0.1/agent"]), wal_path=tmp_path / "agent.sqlite")
    try:
        agent = RemoteAgent(runtime, CREDENTIALS, sensor_factory=Sensor)
        agent.connected = True
        assert not agent.media_active()
        agent.set_check_capture(True)
        assert agent.sensor.open
        assert agent.media_active()
        assert agent.media_sources() == {SOURCE_CAMERA}
        agent.set_check_capture(False)
        assert not agent.sensor.open
        assert not agent.media_active()
        # During the exam a check never takes over (and never closes) the exam's camera.
        runtime.supervisor.desired_lifecycle_state = LifecycleState.IN_EXAM
        agent.sensor.open = True
        agent.check_capture = True
        assert not agent.checking()
        agent.set_check_capture(False)
        assert agent.sensor.open
    finally:
        runtime.close()


def test_the_voice_sample_publishes_only_the_consented_microphone(tmp_path, monkeypatch):
    monkeypatch.setenv("PHONE_PROCTOR_MODE", "local")
    monkeypatch.setenv("PHONE_PROCTOR_CONSENT_CAMERA", "1")
    runtime = build_runtime(parse_args(["--mode", "local", "--gateway", "ws://127.0.0.1/agent"]), wal_path=tmp_path / "agent.sqlite")
    stopped = []
    try:
        agent = RemoteAgent(runtime, CREDENTIALS, sensor_factory=Sensor, microphone=lambda: b"pcm",
                            microphone_stop=lambda: stopped.append(True))
        agent.connected = True
        agent.media_transport = MEDIA_TRANSPORT_LIVEKIT
        agent.microphone_enabled = True
        # Without microphone consent the voice sample never opens the device.
        agent.set_check_capture(True, microphone=True)
        assert not agent.checking() and agent._read_microphone() is None
        agent.set_microphone_consent(True)
        agent.set_check_capture(True, microphone=True)
        assert agent.media_active()
        assert agent.media_sources() == {SOURCE_MICROPHONE}, "the voice sample publishes the microphone, not the webcam"
        assert not agent.sensor.open
        assert agent._read_microphone() == b"pcm"
        agent.set_check_capture(False)
        assert stopped, "the microphone is released when the step ends"
        assert not agent.media_active() and agent._read_microphone() is None
        # A webcam check never reads the microphone, even with consent.
        agent.set_check_capture(True)
        assert agent.media_sources() == {SOURCE_CAMERA}
        assert agent._read_microphone() is None
        agent.set_check_capture(False)
    finally:
        runtime.close()


def test_no_check_capture_without_camera_consent(tmp_path, monkeypatch):
    monkeypatch.setenv("PHONE_PROCTOR_MODE", "local")
    monkeypatch.delenv("PHONE_PROCTOR_CONSENT_CAMERA", raising=False)
    runtime = build_runtime(parse_args(["--mode", "local", "--gateway", "ws://127.0.0.1/agent"]), wal_path=tmp_path / "agent.sqlite")
    try:
        agent = RemoteAgent(runtime, CREDENTIALS, sensor_factory=Sensor)
        agent.connected = True
        agent.set_check_capture(True)
        assert not agent.sensor.open and not agent.media_active()
    finally:
        runtime.close()


# ---------------------------------------------------------------- Qt (offscreen)


@pytest.fixture(scope="module")
def qt():
    environment = {**os.environ, "QT_QPA_PLATFORM": "offscreen"}
    probe = subprocess.run([sys.executable, "-c",
        "from PySide6.QtWidgets import QApplication; from PySide6.QtWebEngineCore import QWebEnginePage; "
        "app = QApplication([]); print('offscreen-ready')"], env=environment, capture_output=True, text=True, timeout=20)
    if probe.returncode or "offscreen-ready" not in probe.stdout:
        pytest.skip("Offscreen PySide6/Qt is unavailable: " + (probe.stderr or probe.stdout)[-600:])
    os.environ["QT_QPA_PLATFORM"] = "offscreen"
    from agent import desktop_client
    application = desktop_client.QApplication.instance() or desktop_client.QApplication([])
    yield desktop_client, application
    application.processEvents()


def wait(application, predicate, seconds=5.0):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        application.processEvents()
        if predicate():
            return True
        time.sleep(0.01)
    return False


def step(name, state="pending", required=True, on="laptop", attempt=1, message=None):
    row = {"step": name, "required": required, "state": state, "attempt": attempt, "performed_on": on, "instructions": "Do the thing."}
    if message:
        row["message"] = message
    return row


def body(rows, ready=False):
    return {"steps": rows, "ready": ready}


class FakeClient:
    def __init__(self, response):
        self.response = response
        self.calls = []

    def fetch(self):
        return self.response

    def start(self, name):
        self.calls.append(("start", name))
        return {"step": name, "state": "in_progress", "started_at": 1}

    def complete(self, name, still=None):
        self.calls.append(("complete", name, still))
        return {"step": name, "state": "submitted"}


def panel(qt, response, microphone=True, frame=None):
    from agent.prechecks import PrechecksPanel
    client = FakeClient(response)
    captures = []
    def capture(active, microphone_step=False):
        captures.append(("microphone", active) if microphone_step else active)
    widget = PrechecksPanel(client, frame or (lambda: np.full((480, 640, 3), 120, np.uint8)), capture, lambda: microphone, poll_s=60)
    readiness = []
    widget.ready_changed.connect(readiness.append)
    return widget, client, captures, readiness


def test_panel_lists_laptop_steps_and_phone_steps_with_live_state(qt):
    _, application = qt
    rows = [step("pair_phone", "passed", on="phone"), step("id_face"), step("room_scan", "needs_review", on="phone"),
            step("placement", on="phone"), step("ear_check", "pending", on="phone", attempt=2, message="Turn further to the right."),
            step("gaze_calibration", "failed", attempt=3), step("voice_sample", required=False), step("beacon_sync", on="laptop")]
    widget, _client, _captures, readiness = panel(qt, body(rows))
    widget.apply(body(rows))
    assert set(widget.rows) == {"pair_phone", "id_face", "room_scan", "placement", "ear_check", "gaze_calibration"}, \
        "optional steps and the automatic sound check are not listed"
    assert widget.rows["placement"].state.text() == "Do this on your phone"
    assert widget.rows["placement"].button is None, "no laptop button for phone steps"
    assert widget.rows["room_scan"].state.text() == "Waiting for your invigilator"
    assert widget.rows["ear_check"].detail.text() == "Turn further to the right.", "the staff redo reason is shown"
    assert "attempt 2 of 3" in widget.rows["ear_check"].state.text()
    assert widget.rows["id_face"].button.isEnabled()
    assert not widget.rows["gaze_calibration"].button.isEnabled(), "three failed attempts: only the invigilator can approve"
    assert "invigilator is looking" in widget.status.text()
    assert readiness == [False]
    widget.apply(body([step("id_face", "passed")], ready=True))
    assert readiness == [False, True]
    assert "All checks are done" in widget.status.text()
    widget.deleteLater()
    application.processEvents()


def test_voice_sample_needs_microphone_consent(qt):
    _, application = qt
    widget, *_ = panel(qt, None, microphone=False)
    widget.apply(body([step("voice_sample")]))
    assert not widget.rows["voice_sample"].button.isEnabled()
    assert "Allow the microphone" in widget.rows["voice_sample"].detail.text()
    widget.deleteLater()
    application.processEvents()


def test_id_face_takes_the_photo_from_camera_frames_then_holds_the_face_window(qt, monkeypatch):
    _, application = qt
    monkeypatch.setattr(prechecks, "FACE_HOLD_S", 1)
    widget, client, captures, _ = panel(qt, body([step("id_face")]))
    widget.apply(body([step("id_face")]))
    widget.rows["id_face"].button.click()
    assert wait(application, lambda: isinstance(widget.dialog, prechecks.IdFaceStep))
    assert captures == [True], "the webcam is published while the step runs"
    assert ("start", "id_face") in client.calls
    dialog = widget.dialog
    dialog.hold_s = 1
    dialog.take.click()
    assert dialog.still and dialog.still[:2] == b"\xff\xd8"
    assert "look at the camera" in dialog.instruction.text()
    assert wait(application, lambda: any(c[0] == "complete" for c in client.calls), 5)
    complete = [c for c in client.calls if c[0] == "complete"][0]
    assert complete[1] == "id_face" and complete[2] == dialog.still
    assert wait(application, lambda: captures == [True, False])
    assert not widget.busy
    widget.deleteLater()
    application.processEvents()


def test_id_face_cancel_closes_the_camera_and_sends_nothing(qt):
    _, application = qt
    widget, client, captures, _ = panel(qt, body([step("id_face")]))
    widget.apply(body([step("id_face")]))
    widget.rows["id_face"].button.click()
    assert wait(application, lambda: widget.dialog is not None)
    widget.dialog.reject()
    assert wait(application, lambda: captures == [True, False])
    assert not any(c[0] == "complete" for c in client.calls)
    assert "Stopped" in widget.notice.text()
    widget.deleteLater()
    application.processEvents()


def test_gaze_calibration_is_keyboard_driven_and_escape_cancels(qt):
    from PySide6.QtCore import Qt
    from PySide6.QtGui import QKeyEvent
    from PySide6.QtCore import QEvent
    _, application = qt
    gaze = prechecks.GazeCalibration(dot_ms=20)
    done, cancelled = [], []
    gaze.finished.connect(lambda: done.append(True))
    gaze.cancelled.connect(lambda: cancelled.append(True))
    gaze.show()
    gaze.keyPressEvent(QKeyEvent(QEvent.Type.KeyPress, Qt.Key.Key_Space, Qt.KeyboardModifier.NoModifier))
    assert gaze.running
    assert wait(application, lambda: done == [True], 3), "nine dots, then finished"
    assert gaze.index == len(gaze.POINTS)

    other = prechecks.GazeCalibration(dot_ms=1000)
    other.show()
    other.keyPressEvent(QKeyEvent(QEvent.Type.KeyPress, Qt.Key.Key_Return, Qt.KeyboardModifier.NoModifier))
    assert other.running
    other.keyPressEvent(QKeyEvent(QEvent.Type.KeyPress, Qt.Key.Key_Escape, Qt.KeyboardModifier.NoModifier))
    stopped = []
    other.cancelled.connect(lambda: stopped.append(True))
    assert not other.running and not other.isVisible()
    gaze.deleteLater()
    other.deleteLater()
    application.processEvents()


def test_gaze_step_in_the_panel_completes_after_the_dots(qt, monkeypatch):
    from PySide6.QtCore import Qt, QEvent
    from PySide6.QtGui import QKeyEvent
    _, application = qt
    monkeypatch.setattr(prechecks, "GAZE_DOT_MS", 10)
    original = prechecks.GazeCalibration.__init__
    monkeypatch.setattr(prechecks.GazeCalibration, "__init__", lambda self, dot_ms=10: original(self, 10))
    widget, client, captures, _ = panel(qt, body([step("gaze_calibration")]))
    widget.apply(body([step("gaze_calibration")]))
    widget.rows["gaze_calibration"].button.click()
    assert wait(application, lambda: isinstance(widget.dialog, prechecks.GazeCalibration))
    widget.dialog.keyPressEvent(QKeyEvent(QEvent.Type.KeyPress, Qt.Key.Key_Space, Qt.KeyboardModifier.NoModifier))
    assert wait(application, lambda: ("complete", "gaze_calibration", None) in client.calls, 3)
    assert wait(application, lambda: captures == [True, False])
    widget.deleteLater()
    application.processEvents()


def test_voice_sample_publishes_the_microphone_while_the_candidate_reads(qt, monkeypatch):
    _, application = qt
    widget, client, captures, _ = panel(qt, body([step("voice_sample")]))
    widget.apply(body([step("voice_sample")]))
    widget.rows["voice_sample"].button.click()
    assert wait(application, lambda: isinstance(widget.dialog, prechecks.VoiceSample))
    assert captures == [("microphone", True)], "the microphone is published while the step runs"
    widget.dialog.seconds = 1
    widget.dialog.begin()
    assert wait(application, lambda: ("complete", "voice_sample", None) in client.calls, 5)
    assert wait(application, lambda: captures == [("microphone", True), False])
    widget.deleteLater()
    application.processEvents()


def test_the_exam_page_stays_closed_until_the_server_reports_ready(qt, monkeypatch):
    desktop, application = qt

    class Settings:
        def __init__(self, *_): pass
        def value(self, *_): return None
        def setValue(self, *_): pass
    monkeypatch.setattr(desktop, "QSettings", Settings)
    window = desktop.DesktopWindow(argparse.Namespace(api="http://localhost", development=True, cert_dir=None))
    window.checks_client = FakeClient(body([step("id_face")]))
    window.show_exam("proof", "11111111-1111-4111-8111-111111111111")
    loads = []
    monkeypatch.setattr(window, "load_exam_page", lambda revision: loads.append(revision))
    monkeypatch.setattr(window, "isFullScreen", lambda: True)
    monkeypatch.setattr(desktop.QApplication, "applicationState", staticmethod(lambda: desktop.Qt.ApplicationState.ApplicationActive))
    try:
        assert wait(application, lambda: window.prechecks_panel.ready is False)
        window.refresh_workspace()
        assert loads == [] and not window.view.isVisible()
        assert window.banner.text() == "Before your exam"
        assert window.prechecks_panel.isVisibleTo(window)
        window.workspace.confirm(window.workspace.snapshot()[1])
        window.prechecks_panel.apply(body([step("id_face", "passed")], ready=True))
        assert window.checks_ready
        assert loads, "the exam page loads once every check has passed"
        assert not window.prechecks_panel.isVisibleTo(window)
    finally:
        window.prechecks_panel.stop_polling()
        window.workspace_check.stop()
        window.close()
        window.deleteLater()
        application.processEvents()
