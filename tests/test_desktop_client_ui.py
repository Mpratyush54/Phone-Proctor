"""Real offscreen Qt widgets; skip only when this machine cannot load/run Qt."""
import argparse
import os
import subprocess
import sys
import threading
import time

import pytest


@pytest.fixture(scope="module")
def qt():
    environment = {**os.environ, "QT_QPA_PLATFORM": "offscreen"}
    # A platform plugin failure can abort Python, so establish availability in a
    # child before constructing QApplication in the pytest process.
    probe = subprocess.run([sys.executable, "-c",
        "from PySide6.QtWidgets import QApplication; from PySide6.QtWebEngineCore import QWebEnginePage; "
        "app = QApplication([]); print('offscreen-ready')"], env=environment, capture_output=True, text=True, timeout=20)
    if probe.returncode or "offscreen-ready" not in probe.stdout:
        pytest.skip("Offscreen PySide6/Qt is unavailable in this Python runtime: " + (probe.stderr or probe.stdout)[-600:])
    os.environ["QT_QPA_PLATFORM"] = "offscreen"
    from agent import desktop_client
    application = desktop_client.QApplication.instance() or desktop_client.QApplication([])
    yield desktop_client, application
    application.processEvents()


@pytest.fixture
def window(qt, monkeypatch):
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
    for box in list(window.warning_boxes): box.close()
    window.close()
    window.deleteLater()
    application.processEvents()


def test_laptop_token_field_label_toggle_and_kept_after_a_refusal(qt, window, monkeypatch):
    """#125: a real label, a show/hide toggle, and the typed token survives a failed connection."""
    desktop, application = qt
    from agent.remote import TOKEN_REFUSED_TEXT
    labels = [label for label in window.findChildren(desktop.QLabel) if label.buddy() is window.token]
    assert labels and labels[0].text() == desktop.TOKEN_LABEL
    assert window.token.echoMode() == desktop.QLineEdit.EchoMode.Password
    window.token_toggle.setChecked(True)
    assert window.token.echoMode() == desktop.QLineEdit.EchoMode.Normal and window.token_toggle.text() == "Hide"
    window.token_toggle.setChecked(False)
    assert window.token.echoMode() == desktop.QLineEdit.EchoMode.Password
    # A refused token: the worker reports the plain sentence, and the field keeps what was typed.
    monkeypatch.setattr(window, "run_agent", lambda *a: (window.problem.emit(TOKEN_REFUSED_TEXT), window.finished.emit()))
    window.token.setText("ab12 cd34")
    window.camera.setChecked(True)
    window.integrity.setChecked(True)  # #123: both notices are required to connect
    window.start()
    window.live_worker.join(5)
    application.processEvents()
    assert window.notice.text() == TOKEN_REFUSED_TEXT
    assert window.token.text() == "ab12 cd34"
    assert window.connect_button.isEnabled()


def test_warn_dialog_is_visible_before_controller_ack(qt, window, tmp_path, monkeypatch):
    from agent.consent import ConsentRecord
    from agent.supervisor import AgentSupervisor
    from agent.wal import EventWal
    desktop, application = qt
    wal = EventWal(tmp_path / "warn.sqlite")
    supervisor = AgentSupervisor(wal=wal, consent=ConsentRecord(camera=True))
    supervisor.warning_display = window.request_warning
    order, results = [], []
    # Inspect the actual modal at the moment the GUI releases the waiting worker.
    original_time = desktop.time.time
    def displayed_clock():
        if threading.current_thread() is threading.main_thread() and window.warning_boxes:
            box = window.warning_boxes[-1]
            assert box.isVisible()
            assert box.text() == "Please face your screen."
            assert box.windowModality() == desktop.Qt.WindowModality.WindowModal
            order.append("displayed")
        return original_time()
    monkeypatch.setattr(desktop.time, "time", displayed_clock)

    def acknowledge():
        results.append(supervisor.handle_command({"type": "WARN", "idempotency_key": "warn-qt",
                                                  "body": {"message": "Please face your screen."}}))
        order.append("acknowledged")
    worker = threading.Thread(target=acknowledge)
    worker.start()
    assert not results  # GUI has not processed the queued warning yet.
    deadline = time.monotonic() + 5
    while worker.is_alive() and time.monotonic() < deadline:
        application.processEvents()
        worker.join(0.01)
    try:
        assert not worker.is_alive(), "the displayed modal must release the command callback"
        assert results[0]["ok"] is True and results[0]["displayed_at"] is not None
        assert order.index("displayed") < order.index("acknowledged")
        assert window.warning_boxes[-1].isVisible(), "ack means shown; it does not wait for the OK button"
    finally:
        worker.join(11)
        wal.close()


@pytest.mark.parametrize("key,modifier", [("Key_V", "ControlModifier"), ("Key_Insert", "ShiftModifier")])
def test_paste_filter_blocks_shortcuts_in_focus_proxy(qt, key, modifier):
    desktop, application = qt
    from PySide6.QtGui import QKeyEvent
    view = desktop.QWidget()
    calls = []
    blocker = desktop.PasteBlocker(view, lambda: calls.append("clipboard_blocked"))
    # Chromium creates its input widget after the filter was installed.
    child = desktop.QLineEdit(view)
    for kind in (desktop.QEvent.Type.ShortcutOverride, desktop.QEvent.Type.KeyPress):
        event = QKeyEvent(kind, getattr(desktop.Qt.Key, key), getattr(desktop.Qt.KeyboardModifier, modifier))
        assert blocker.eventFilter(child, event) is True
        assert event.isAccepted()
    assert calls == ["clipboard_blocked"]
    normal = QKeyEvent(desktop.QEvent.Type.KeyPress, desktop.Qt.Key.Key_A, desktop.Qt.KeyboardModifier.NoModifier)
    assert blocker.eventFilter(child, normal) is False
    application.sendEvent(child, QKeyEvent(desktop.QEvent.Type.KeyPress, desktop.Qt.Key.Key_V,
                                         desktop.Qt.KeyboardModifier.ControlModifier))
    assert calls == ["clipboard_blocked", "clipboard_blocked"]
    view.close()


def test_paste_filter_blocks_context_menu(qt):
    desktop, _ = qt
    from PySide6.QtCore import QPoint
    from PySide6.QtGui import QContextMenuEvent
    view = desktop.QWidget()
    blocker = desktop.PasteBlocker(view, lambda: None)
    event = QContextMenuEvent(QContextMenuEvent.Reason.Mouse, QPoint())
    assert blocker.eventFilter(view, event) is True


def test_exam_page_installs_paste_guard_at_document_creation(qt):
    desktop, application = qt
    owner = desktop.QWidget()
    profile = desktop.QWebEngineProfile(owner)
    page = desktop.CandidatePage(profile, owner, "http://localhost")
    found = page.scripts().find("Phone-Proctor paste guard")
    # Qt 6.6+ returns a list of matching scripts; older releases return one script.
    if isinstance(found, list):
        assert len(found) == 1
        guard = found[0]
    else:
        guard = found
        assert not guard.isNull()
    assert guard.injectionPoint() == desktop.QWebEngineScript.InjectionPoint.DocumentCreation
    assert guard.worldId() == desktop.QWebEngineScript.ScriptWorldId.MainWorld
    assert guard.runsOnSubFrames()
    policies = []
    page.protection_changed.connect(policies.append)
    page.javaScriptConsoleMessage(None, '__PHONE_PROCTOR_POLICY__{"protect":true}', 1, "")
    page.javaScriptConsoleMessage(None, '__PHONE_PROCTOR_POLICY__{"protect":false}', 1, "")
    page.javaScriptConsoleMessage(None, '__PHONE_PROCTOR_POLICY__invalid', 1, "")
    assert policies == [True, False]
    page.deleteLater()
    application.sendPostedEvents(None, desktop.QEvent.Type.DeferredDelete)
    owner.deleteLater()


def test_capture_protection_windows_fallback_and_failure(qt, monkeypatch):
    desktop, _ = qt
    monkeypatch.setattr(desktop.sys, "platform", "win32")
    calls = []
    class Setter:
        def __call__(self, hwnd, affinity):
            calls.append((hwnd, affinity))
            return affinity != 0x11
    from types import SimpleNamespace
    monkeypatch.setattr(desktop.ctypes, "WinDLL", lambda *_args, **_kwargs:
                        SimpleNamespace(SetWindowDisplayAffinity=Setter()), raising=False)
    assert desktop.set_capture_protection(123, True) is True
    assert calls == [(123, 0x11), (123, 1)]
    assert desktop.set_capture_protection(123, False) is True
    assert calls[-1] == (123, 0)
    def denied(*_args, **_kwargs): raise OSError("unavailable")
    monkeypatch.setattr(desktop.ctypes, "WinDLL", denied)
    assert desktop.set_capture_protection(123, True) is False
    monkeypatch.setattr(desktop.sys, "platform", "darwin")
    assert desktop.set_capture_protection(123, True) is False


def test_screen_protection_follows_policy_focus_and_exam_end(qt, window, monkeypatch):
    desktop, _ = qt
    calls = []
    monkeypatch.setattr(desktop, "set_capture_protection", lambda hwnd, enabled: calls.append(enabled) or True)
    monkeypatch.setattr(window, "isActiveWindow", lambda: True)
    window.set_screen_policy(True)
    assert calls[-1] is True
    monkeypatch.setattr(window, "isActiveWindow", lambda: False)
    window.refresh_capture_protection()
    assert calls[-1] is False
    monkeypatch.setattr(window, "isActiveWindow", lambda: True)
    window.set_screen_policy(True)
    window.exam_ended = True
    window.refresh_capture_protection()
    assert calls[-1] is False


def test_desktop_required_from_the_page_renews_the_proof_promptly(qt, window, monkeypatch):
    desktop, application = qt
    owner = desktop.QWidget()
    profile = desktop.QWebEngineProfile(owner)
    page = desktop.CandidatePage(profile, owner, "http://localhost")
    found = page.scripts().find("Phone-Proctor paste guard")
    guard = found[0] if isinstance(found, list) else found
    assert desktop.DESKTOP_REQUIRED_PREFIX in guard.sourceCode() and "DESKTOP_REQUIRED" in guard.sourceCode()
    requests_seen = []
    page.desktop_required.connect(lambda: requests_seen.append(True))
    page.javaScriptConsoleMessage(None, desktop.DESKTOP_REQUIRED_PREFIX, 1, "")
    assert requests_seen == [True]

    opened = []
    monkeypatch.setattr(desktop, "open_desktop", lambda origin, credentials, cert: opened.append(time.monotonic()) or "fresh-proof")
    monkeypatch.setattr(desktop, "PROOF_RETRY_MIN_S", 0.2)
    proofs = []
    window.proof_refreshed.disconnect()
    window.proof_refreshed.connect(proofs.append)
    stop = threading.Event()
    worker = threading.Thread(target=window.refresh_proof, args=({}, None, stop), daemon=True)
    worker.start()
    try:
        started = time.monotonic()
        window.request_proof()  # within the minimum spacing: renewed once it has passed, not dropped
        deadline = time.monotonic() + 5
        while not opened and time.monotonic() < deadline:
            application.processEvents()
            time.sleep(0.02)
        assert opened and opened[0] - started < 3, "renewed long before the scheduled 17 minute refresh"
        assert window._reload_after_proof is True
        deadline = time.monotonic() + 2
        while not proofs and time.monotonic() < deadline:
            application.processEvents()
            time.sleep(0.02)
        assert proofs == ["fresh-proof"]
    finally:
        stop.set()
        worker.join(3)
    assert not worker.is_alive()
    page.deleteLater()
    application.sendPostedEvents(None, desktop.QEvent.Type.DeferredDelete)
    owner.deleteLater()
