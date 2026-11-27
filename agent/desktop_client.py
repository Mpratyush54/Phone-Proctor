"""Packaged student workspace. The web view never handles the device credential."""
from __future__ import annotations

import argparse
import asyncio
import ctypes
import json
import os
import sys
import threading
import time
import uuid
from functools import partial
from pathlib import Path
from urllib.parse import urlsplit

import requests
from PySide6.QtCore import QByteArray, QBuffer, QEvent, QIODevice, QObject, QSettings, Qt, QTimer, QUrl, Signal, Slot
from PySide6.QtWidgets import (QApplication, QCheckBox, QLabel, QLineEdit, QMainWindow,
                               QMessageBox, QPushButton, QVBoxLayout, QWidget)
from PySide6.QtWebEngineCore import (QWebEnginePage, QWebEngineProfile, QWebEngineSettings,
                                    QWebEngineUrlRequestInterceptor)
from PySide6.QtWebEngineWidgets import QWebEngineView
from PySide6.QtNetwork import QSsl, QSslCertificate, QSslKey

from agent.bootstrap import build_runtime, parse_args
from agent.credential_store import CredentialStore
from agent.remote import RemoteAgent, WorkspacePresence, enroll, load_credentials, validate_endpoints, websocket_connector
from agent.supervisor import LifecycleState
from utils.paths import user_data_root


def deployment() -> argparse.Namespace:
    parser = argparse.ArgumentParser()
    if getattr(sys, "frozen", False):
        settings = json.loads((Path(__file__).resolve().parents[1] / "desktop-deployment.json").read_text("utf-8"))
        values = parser.parse_args([])
        values.api = settings["api"]
        values.gateway = settings["gateway"]
        values.development = settings["development"]
        values.cert_dir = settings.get("cert_dir")
        return values
    parser.add_argument("--api", default="http://127.0.0.1:8080")
    parser.add_argument("--gateway", default="ws://127.0.0.1:8081/agent")
    parser.add_argument("--development", action="store_true")
    parser.add_argument("--cert-dir")
    return parser.parse_args()


# Desktop proofs expire after 30 minutes idle; renew well before that.
PROOF_REFRESH_S = 17 * 60


def open_desktop(origin: str, credentials: dict, cert=None) -> str:
    """Exchange the device credential for a short-lived desktop proof for the exam page."""
    response = requests.post(origin + f"/api/v1/desktop/{credentials['session_id']}/open", headers={
        "Authorization": "Bearer " + credentials["refresh_token"],
        "X-Device-Credential-Id": credentials["device_credential_id"],
    }, timeout=(5, 10), allow_redirects=False, cert=cert)
    if response.status_code != 200:
        raise PermissionError("Secure desktop access was denied. Ask your invigilator to check device enrollment.")
    proof = response.json()["desktop_proof"]
    if not isinstance(proof, str) or not proof:
        raise PermissionError("Secure desktop access was denied. Ask your invigilator to check device enrollment.")
    return proof


def normalized_origin(url: QUrl) -> tuple[str, str, int]:
    return (url.scheme(), url.host().lower(), url.port(443 if url.scheme() == "https" else 80))


class CandidateRequests(QWebEngineUrlRequestInterceptor):
    def __init__(self, origin: str, proof: str, parent: QObject):
        super().__init__(parent)
        self.origin = normalized_origin(QUrl(origin))
        self.proof = proof.encode("ascii")

    def interceptRequest(self, request):
        url = request.requestUrl()
        route = url.path()
        if normalized_origin(url) != self.origin or url.userInfo():
            request.block(True)
        elif route == "/candidate" or route.startswith("/api/v1/candidate/"):
            request.setHttpHeader(b"X-Exam-Desktop", self.proof)
        elif not route.startswith("/assets/"):
            request.block(True)


class CandidatePage(QWebEnginePage):
    def __init__(self, profile, parent, origin):
        super().__init__(profile, parent)
        self.origin = normalized_origin(QUrl(origin))
        self.permissionRequested.connect(lambda permission: permission.deny())
        self.certificateError.connect(lambda error: error.rejectCertificate())
        self.fullScreenRequested.connect(lambda request: request.reject())
        settings = self.settings()
        for setting in ("LocalContentCanAccessRemoteUrls", "LocalContentCanAccessFileUrls", "AllowRunningInsecureContent",
                        "JavascriptCanOpenWindows", "JavascriptCanAccessClipboard", "JavascriptCanPaste",
                        "DesktopCaptureEnabled", "ScreenCaptureEnabled", "PluginsEnabled", "HyperlinkAuditingEnabled"):
            attribute = getattr(QWebEngineSettings.WebAttribute, setting, None)
            if attribute is not None:
                settings.setAttribute(attribute, False)

    def acceptNavigationRequest(self, url, _navigation, is_main):
        return is_main and normalized_origin(url) == self.origin and url.path() == "/candidate" and not url.userInfo()

    def createWindow(self, _kind):
        return None

    def chooseFiles(self, _mode, _old, _accepted):
        return []


class DesktopWindow(QMainWindow):
    connected = Signal(str, str)
    problem = Signal(str)
    finished = Signal()
    sharing = Signal(bool)
    workspace_updated = Signal()
    exam_finished = Signal()
    capture_requested = Signal(object)
    warning_requested = Signal(object)
    proof_refreshed = Signal(str)

    def __init__(self, config: argparse.Namespace):
        super().__init__()
        self.config = config
        self.origin = config.api.rstrip("/")
        self.settings_store = QSettings("Phone-Proctor", "CandidateDesktop")
        self.live_worker: threading.Thread | None = None
        self.loop: asyncio.AbstractEventLoop | None = None
        self.agent: RemoteAgent | None = None
        self.cancel = threading.Event()
        self.single_display = threading.Event()
        self.workspace = WorkspacePresence()
        self.is_sharing = False
        self.exam_ended = False
        application = QApplication.instance()
        application.screenAdded.connect(self.refresh_display_count)
        application.screenRemoved.connect(self.refresh_display_count)
        application.applicationStateChanged.connect(self.refresh_workspace)
        self.refresh_display_count()
        self.setWindowTitle("Phone-Proctor Exam")
        self.resize(1000, 760)
        self.connected.connect(self.show_exam)
        self.problem.connect(self.show_problem)
        self.finished.connect(self.worker_finished)
        self.sharing.connect(self.sharing_notice)
        self.workspace_updated.connect(self.refresh_workspace)
        self.exam_finished.connect(self.mark_exam_finished)
        self.workspace_check = QTimer(self)
        self.workspace_check.setInterval(250)
        self.workspace_check.timeout.connect(self.refresh_workspace)
        self.capture_requested.connect(self.capture_screen)
        self.warning_requested.connect(self.show_warning)
        self.proof_refreshed.connect(self.replace_proof)
        self.warning_boxes: list[QMessageBox] = []
        self.show_enrollment()

    def show_enrollment(self):
        form = QWidget()
        layout = QVBoxLayout(form)
        layout.setContentsMargins(32, 24, 32, 24)
        layout.setSpacing(12)
        title = QLabel("Connect to your exam")
        title.setStyleSheet("font-size: 24px; font-weight: 650")
        layout.addWidget(title)
        explanation = QLabel("Enter the laptop enrollment token from your invigilator. The exam will then ask for your separate candidate code.")
        explanation.setWordWrap(True)
        layout.addWidget(explanation)
        self.token = QLineEdit()
        self.token.setEchoMode(QLineEdit.EchoMode.Password)
        self.token.setPlaceholderText("Laptop enrollment token")
        self.token.setAccessibleName("Laptop enrollment token")
        layout.addWidget(self.token)
        self.camera = QCheckBox("I agree to camera analysis and live camera viewing while the exam is active.")
        self.screen = QCheckBox("I agree to share the whole display with authorized invigilators while the exam is active.")
        for control in (self.camera, self.screen):
            layout.addWidget(control)
        self.notice = QLabel("Live sharing follows the exam policy. Use one display for a screen-sharing exam.")
        self.notice.setWordWrap(True)
        layout.addWidget(self.notice)
        self.connect_button = QPushButton("Connect to exam")
        self.connect_button.clicked.connect(self.start)
        layout.addWidget(self.connect_button)
        self.resume_button = QPushButton("Reconnect to last enrollment")
        self.resume_button.setVisible(bool(self.settings_store.value("enrollment")))
        self.resume_button.clicked.connect(lambda: self.start(True))
        layout.addWidget(self.resume_button)
        layout.addStretch()
        self.setCentralWidget(form)

    def start(self, resume: bool = False):
        if self.live_worker and self.live_worker.is_alive():
            return
        token = self.token.text().strip()
        if not self.camera.isChecked() or (not resume and not token):
            self.notice.setText("Enter your enrollment token and review the camera consent to continue.")
            return
        if self.screen.isChecked() and not self.screen_available():
            self.notice.setText("Use one display and grant Phone-Proctor screen recording permission before connecting.")
            return
        enrollment = str(self.settings_store.value("enrollment")) if resume else str(uuid.uuid4())
        self.token.clear()
        self.notice.setText("Connecting to your institution…")
        self.connect_button.setEnabled(False)
        self.resume_button.setEnabled(False)
        self.live_worker = threading.Thread(target=self.run_agent, daemon=True,
                                            args=(token if not resume else "", enrollment, self.screen.isChecked()))
        self.live_worker.start()

    def run_agent(self, token: str, enrollment: str, screen: bool):
        runtime = None
        try:
            mode = "local" if self.config.development else "product"
            os.environ["PHONE_PROCTOR_CONSENT_CAMERA"] = "1"
            os.environ["PHONE_PROCTOR_CONSENT_SCREEN"] = "1" if screen else "0"
            for name in ("MIC", "KEYS", "NET"):
                os.environ.pop("PHONE_PROCTOR_CONSENT_" + name, None)
            root = user_data_root() / "desktop" / str(uuid.UUID(enrollment))
            args = parse_args(["--mode", mode, "--api", self.origin, "--gateway", self.config.gateway])
            args.enroll_token = token or None
            validate_endpoints(self.origin, args.gateway)
            if not self.config.development and urlsplit(self.origin).hostname != urlsplit(args.gateway).hostname:
                raise PermissionError("The managed exam and gateway must use the same institution hostname.")
            cert = None
            if not self.config.development:
                directory = Path(self.config.cert_dir).expanduser() if self.config.cert_dir else None
                if not directory or not all((directory / name).is_file() for name in ("device.crt", "device.key")):
                    raise PermissionError("An institution-issued desktop certificate must be installed first.")
                cert = (str(directory / "device.crt"), str(directory / "device.key"))
            runtime = build_runtime(args, wal_path=root / "agent.sqlite")
            credentials = load_credentials(runtime, self.origin, CredentialStore(root / "credentials.json"),
                                           lambda api, code, fingerprint: enroll(api, code, fingerprint, cert=cert))
            proof = open_desktop(self.origin, credentials, cert)
            if self.cancel.is_set():
                return
            self.agent = RemoteAgent(runtime, credentials, desktop=True, screen_capture=self.request_screen if screen else None,
                                     single_display=self.single_display.is_set,
                                     workspace=self.workspace, workspace_updated=self.workspace_updated.emit,
                                     connector=partial(websocket_connector, cert=cert),
                                     sharing_changed=self.sharing.emit,
                                     warning_display=self.request_warning)
            self.connected.emit(proof, enrollment)
            stop_refresh = threading.Event()
            threading.Thread(target=self.refresh_proof, args=(credentials, cert, stop_refresh), daemon=True).start()

            async def run():
                self.loop = asyncio.get_running_loop()
                if not self.cancel.is_set():
                    await self.agent.run()
                    if runtime.supervisor.desired_lifecycle_state is LifecycleState.ENDED:
                        self.exam_finished.emit()

            try:
                asyncio.run(run())
            finally:
                stop_refresh.set()
        except PermissionError as error:
            self.problem.emit(str(error))
        except (OSError, requests.RequestException, RuntimeError, ValueError, KeyError):
            self.problem.emit("The exam service could not connect. Check your network and contact your invigilator.")
        finally:
            if runtime:
                runtime.close()
            self.loop = None
            self.agent = None
            self.finished.emit()

    def refresh_proof(self, credentials: dict, cert, stop: threading.Event):
        """Renew the exam page's desktop proof before it expires."""
        delay = PROOF_REFRESH_S
        while not stop.wait(delay) and not self.cancel.is_set():
            try:
                self.proof_refreshed.emit(open_desktop(self.origin, credentials, cert))
                delay = PROOF_REFRESH_S
            except (OSError, requests.RequestException, PermissionError, ValueError, KeyError):
                delay = 60  # retry soon; the current proof is still valid for a while

    @Slot(str)
    def replace_proof(self, proof: str):
        if getattr(self, "interceptor", None) is not None:
            self.interceptor.proof = proof.encode("ascii")

    def refresh_display_count(self, _screen=None):
        if len(QApplication.screens()) == 1:
            self.single_display.set()
        else:
            self.single_display.clear()

    def screen_available(self) -> bool:
        if len(QApplication.screens()) != 1:
            return False
        if sys.platform == "darwin":
            graphics = ctypes.CDLL("/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics")
            preflight = graphics.CGPreflightScreenCaptureAccess
            preflight.restype = ctypes.c_bool
            if not preflight():
                graphics.CGRequestScreenCaptureAccess()
                return False
        return True

    def request_screen(self, detail: bool) -> bytes | None:
        reply = {"ready": threading.Event(), "detail": detail}
        self.capture_requested.emit(reply)
        return reply.get("image") if reply["ready"].wait(2) else None

    def request_warning(self, message: str) -> float | None:
        """Called from the agent thread. Returns once the warning is on screen."""
        reply = {"ready": threading.Event(), "message": message}
        self.warning_requested.emit(reply)
        return reply.get("displayed_at") if reply["ready"].wait(10) else None

    @Slot(object)
    def show_warning(self, reply):
        try:
            box = QMessageBox(self)
            box.setIcon(QMessageBox.Icon.Warning)
            box.setWindowTitle("Message from your invigilator")
            box.setText(reply["message"])
            box.setInformativeText("Your exam is still running. Select OK to return to your exam.")
            box.setStandardButtons(QMessageBox.StandardButton.Ok)
            box.setWindowModality(Qt.WindowModality.WindowModal)
            box.setAttribute(Qt.WidgetAttribute.WA_DeleteOnClose)
            box.finished.connect(lambda _result, shown=box: self.warning_boxes.remove(shown) if shown in self.warning_boxes else None)
            self.warning_boxes.append(box)
            box.open()
            box.raise_()
            box.activateWindow()
            if box.isVisible():
                reply["displayed_at"] = time.time()
        finally:
            reply["ready"].set()

    @Slot(object)
    def capture_screen(self, reply):
        try:
            if self.cancel.is_set() or not self.workspace.ready() or len(QApplication.screens()) != 1:
                return
            image = QApplication.primaryScreen().grabWindow(0)
            if image.isNull():
                return
            width, height = (768, 432) if reply["detail"] else (360, 210)
            reduced = image.scaled(width, height, Qt.AspectRatioMode.KeepAspectRatio, Qt.TransformationMode.SmoothTransformation)
            data = QByteArray()
            buffer = QBuffer(data)
            buffer.open(QIODevice.OpenModeFlag.WriteOnly)
            if reduced.save(buffer, "JPEG", 45):
                reply["image"] = bytes(data)
        finally:
            reply["ready"].set()

    @Slot(str, str)
    def show_exam(self, proof: str, enrollment: str):
        self.settings_store.setValue("enrollment", enrollment)
        root = user_data_root() / "desktop" / enrollment / "browser"
        self.profile = QWebEngineProfile("PhoneProctorCandidate", self)
        self.profile.setPersistentStoragePath(str(root))
        self.profile.setHttpCacheType(QWebEngineProfile.HttpCacheType.MemoryHttpCache)
        self.profile.downloadRequested.connect(lambda download: download.cancel())
        self.certificate = None
        if not self.config.development:
            directory = Path(self.config.cert_dir).expanduser()
            certificate = QSslCertificate((directory / "device.crt").read_bytes())
            pem_key = (directory / "device.key").read_bytes()
            key = QSslKey(pem_key, QSsl.KeyAlgorithm.Rsa)
            if key.isNull():
                key = QSslKey(pem_key, QSsl.KeyAlgorithm.Ec)
            if certificate.isNull() or key.isNull():
                self.show_problem("The installed desktop certificate could not be loaded.")
                return
            self.profile.clientCertificateStore().add(certificate, key)
            self.certificate = certificate
        self.interceptor = CandidateRequests(self.origin, proof, self.profile)
        self.profile.setUrlRequestInterceptor(self.interceptor)
        body = QWidget()
        layout = QVBoxLayout(body)
        layout.setContentsMargins(0, 0, 0, 0)
        self.banner = QLabel("Secure exam workspace")
        self.banner.setStyleSheet("padding: 8px 16px; background: #17283f; color: white; font-weight: 600")
        layout.addWidget(self.banner)
        self.return_fullscreen = QPushButton("Return to full screen")
        self.return_fullscreen.clicked.connect(self.showFullScreen)
        self.return_fullscreen.hide()
        layout.addWidget(self.return_fullscreen)
        self.view = QWebEngineView(body)
        self.view.setContextMenuPolicy(Qt.ContextMenuPolicy.NoContextMenu)
        self.exam_page: CandidatePage | None = None
        self.requested_revision: int | None = None
        self.loaded_revision: int | None = None
        self.view.hide()
        layout.addWidget(self.view)
        layout.addStretch()
        layout.setStretchFactor(self.view, 1)
        self.setCentralWidget(body)
        self.showFullScreen()
        self.workspace_check.start()
        self.refresh_workspace()

    def changeEvent(self, event):
        super().changeEvent(event)
        if event.type() == QEvent.Type.WindowStateChange:
            self.refresh_workspace()

    @Slot()
    def refresh_workspace(self, *_):
        if not hasattr(self, "view") or self.cancel.is_set():
            return
        foreground = QApplication.applicationState() == Qt.ApplicationState.ApplicationActive
        present = foreground and self.isFullScreen() and not self.isMinimized()
        self.workspace.update(present)
        self.return_fullscreen.setVisible(foreground and not present and not self.isMinimized())
        if not present:
            self.view.hide()
            self.banner.setText("Exam hidden. Return to the full-screen exam window.")
            return
        if not self.exam_ended and not self.workspace.ready():
            self.view.hide()
            self.banner.setText("Checking exam access. Saved answers are kept. Your invigilator may need to resume the exam.")
            return
        _, revision = self.workspace.snapshot()
        if self.requested_revision != revision:
            self.load_exam_page(revision)
        elif self.loaded_revision == revision and not self.view.isVisible():
            self.view.show()
            self.sharing_notice(self.is_sharing)

    def load_exam_page(self, revision: int):
        # A new page keeps the previous paper hidden until a fresh load succeeds. The
        # profile retains the authenticated browser session for this enrollment.
        self.requested_revision = revision
        self.loaded_revision = None
        self.view.hide()
        self.banner.setText("Loading the secure exam workspace…")
        previous = self.exam_page
        page = self.exam_page = CandidatePage(self.profile, self, self.origin)
        if self.certificate is not None:
            def select_certificate(selection):
                match = next((item for item in selection.certificates() if item == self.certificate), None)
                if match is not None:
                    selection.select(match)
                else:
                    selection.selectNone()
            page.selectClientCertificate.connect(select_certificate)
        page.loadFinished.connect(lambda ok: self.page_loaded(page, revision, ok))
        self.view.setPage(page)
        if previous is not None:
            previous.deleteLater()
        page.setUrl(QUrl(self.origin + "/candidate"))

    def page_loaded(self, page: CandidatePage, revision: int, ok: bool):
        if page is not self.exam_page or revision != self.workspace.snapshot()[1]:
            return
        if ok:
            self.loaded_revision = revision
            self.refresh_workspace()
        elif self.workspace.ready() or self.exam_ended:
            self.banner.setText("The secure workspace did not load. Check the connection and reopen the app.")

    @Slot()
    def mark_exam_finished(self):
        self.exam_ended = True
        self.refresh_workspace()

    @Slot(str)
    def show_problem(self, message: str):
        if hasattr(self, "banner"):
            self.banner.setText(message)
        else:
            self.notice.setText(message)

    @Slot(bool)
    def sharing_notice(self, active: bool):
        self.is_sharing = active
        if hasattr(self, "view") and self.view.isVisible():
            self.banner.setText("Live sharing with your invigilator" if active else "Secure exam workspace")

    @Slot()
    def worker_finished(self):
        if not hasattr(self, "view"):
            self.connect_button.setEnabled(True)
            self.resume_button.setEnabled(True)

    def closeEvent(self, event):
        if self.live_worker and self.live_worker.is_alive():
            answer = QMessageBox.question(self, "Exit Phone-Proctor?", "Exiting disconnects your exam and stops live sharing. You may need your invigilator to reconnect.")
            if answer != QMessageBox.StandardButton.Yes:
                event.ignore()
                return
        self.cancel.set()
        if self.agent and self.loop:
            try:
                self.loop.call_soon_threadsafe(self.agent.stopped.set)
            except RuntimeError:
                pass
        event.accept()


def main():
    QApplication.setOrganizationName("Phone-Proctor")
    QApplication.setApplicationName("Phone-Proctor Exam")
    application = QApplication([sys.argv[0]])
    window = DesktopWindow(deployment())
    window.show()
    return application.exec()


def secure_environment():
    for key in ("QTWEBENGINE_REMOTE_DEBUGGING", "QTWEBENGINE_CHROMIUM_FLAGS", "QTWEBENGINE_DISABLE_SANDBOX"):
        os.environ.pop(key, None)


if __name__ == "__main__":
    secure_environment()
    raise SystemExit(main())
