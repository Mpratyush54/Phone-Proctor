"""Load an authorized join view through the actual desktop WebEngine profile."""
import argparse
import os
from pathlib import Path

from PySide6.QtCore import QSettings, QTimer, QUrl
from PySide6.QtWidgets import QApplication

from agent.desktop_client import DesktopWindow

origin = os.environ["PROCTOR_PREVIEW_ORIGIN"]
# Software compositing keeps the offscreen test independent of the runner's GPU.
os.environ["QTWEBENGINE_CHROMIUM_FLAGS"] = "--disable-gpu --disable-gpu-compositing"
application = QApplication([])
application.setQuitOnLastWindowClosed(False)
window = DesktopWindow(argparse.Namespace(api=origin, development=True))
window.settings_store = QSettings(str(Path(os.environ["PHONE_PROCTOR_DATA_DIR"]) / "settings.ini"), QSettings.Format.IniFormat)
window.show_exam(os.environ["PROCTOR_PREVIEW_DESKTOP"], "00000000-0000-0000-0000-000000000000")
window.activateWindow()

initial_page = None


def check(page):
    global initial_page
    if not isinstance(page, str) or "Join your exam" not in page:
        return
    assert window.view.page().acceptNavigationRequest(QUrl(origin + "/exams"), None, True) is False
    assert window.view.page().acceptNavigationRequest(QUrl("file:///elsewhere"), None, True) is False
    if initial_page is None:
        initial_page = window.view.page()
        window.workspace.interrupt()
        window.refresh_workspace()
        assert not window.view.isVisible()
        assert not window.workspace.ready()
        assert "Checking exam access" in window.banner.text()
        window.workspace.confirm(window.workspace.snapshot()[1])
        window.refresh_workspace()
        return
    assert window.view.page() is not initial_page
    timer.stop()
    window.showNormal()
    window.refresh_workspace()
    assert not window.view.isVisible()
    assert "Exam hidden" in window.banner.text()
    assert window.return_fullscreen.isVisible()
    window.close()
    window.exam_page.deleteLater()
    window.view.deleteLater()
    QTimer.singleShot(100, lambda: application.exit(0))


timer = QTimer()
timer.timeout.connect(lambda: window.view.page().toPlainText(check) if window.view.isVisible() else None)
timer.start(200)


def timed_out():
    print(f"Native exam preview timed out: revision={window.workspace.snapshot()}, "
          f"window={window.windowState()}, application={application.applicationState()}, "
          f"load={window.loaded_revision}, banner={window.banner.text()}", flush=True)
    application.exit(1)


QTimer.singleShot(30_000, timed_out)
raise SystemExit(application.exec())
