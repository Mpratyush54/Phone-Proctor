"""Packaged student workspace. The web view never handles the device credential."""
from __future__ import annotations

import argparse
import asyncio
import ctypes
import hashlib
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
from PySide6.QtWidgets import (QApplication, QCheckBox, QHBoxLayout, QInputDialog, QLabel, QLineEdit, QMainWindow,
                               QMessageBox, QPushButton, QVBoxLayout, QWidget)
from PySide6.QtWebEngineCore import (QWebEnginePage, QWebEngineProfile, QWebEngineSettings,
                                    QWebEngineScript, QWebEngineUrlRequestInterceptor)
from PySide6.QtWebEngineWidgets import QWebEngineView
from PySide6.QtNetwork import QSsl, QSslCertificate, QSslKey

from agent.beacon import default_sink, fetch_beacon_schedule
from agent.bootstrap import build_runtime, parse_args
from agent.credential_store import CredentialStore
from agent.integrity import set_qt_screen_count
from agent.live_publisher import fetch_media_token
from agent.lockdown_windows import CONNECT_NOTICE as LOCKDOWN_CONNECT_NOTICE, EXAM_NOTICE as LOCKDOWN_EXAM_NOTICE, DesktopLockdown
from agent.prechecks import ChecksClient, PrechecksPanel
from agent.remote import (MISSING_SIGN_IN_TEXT, RemoteAgent, WorkspacePresence, enroll, exam_page_url, fetch_candidate_handoff,
                          load_credentials, sign_in_folder, signed_in_enrollment, validate_endpoints, websocket_connector)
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
# A page that saw DESKTOP_REQUIRED asks for a new proof at most this often.
PROOF_RETRY_MIN_S = 5.0
DESKTOP_REQUIRED_PREFIX = "__PHONE_PROCTOR_DESKTOP_REQUIRED__"
# The rotating screen code turns over every 12 s; poll a little faster than that.
SCREEN_CODE_POLL_S = 4.0

MICROPHONE_CONSENT_TITLE = "This exam uses your microphone"
MICROPHONE_CONSENT_TEXT = (
    "Your exam asks to hear the room through this laptop's microphone while the exam is running.\n"
    "\n"
    "Who hears it: only the invigilators assigned to this exam, live, while they watch your exam.\n"
    "What is kept: sound is not recorded, except when the system flags speech: then the microphone is "
    "recorded in a short clip (usually 30 seconds, at most 2 minutes) that starts at the flag. Nothing "
    "before the flag is recorded. Evidence of an exam with a flag that was not cleared is kept for one "
    "year after the exam closes; other evidence is deleted about 90 days after the exam closes. These are "
    "the default periods: your institution may set others, and may keep evidence longer for an appeal or "
    "a legal reason.\n"
    "When it stops: as soon as your exam ends, is paused or you close this app.")
# Consent notices (#104; v2 for #107; v3 for #123). The texts must match the current notice file
# (server/consent/notices.v3.json) exactly: the server stores the SHA-256 of the text shown and
# refuses a notice it did not publish. The camera and integrity notices are shown as their agreement
# sentence (the checkbox) with the details right below it; the hashed text is both, joined by one space.
CAMERA_CONSENT_NOTICE = "laptop.camera.v3"
CAMERA_CONSENT_AGREEMENT = "I agree to camera analysis and live camera viewing while the exam is active."
CAMERA_CONSENT_DETAILS = (
    "What is recorded: when an automatic check flags a moment, the camera frame that raised the flag is "
    "kept as a still photo, and the camera is recorded in a short clip (usually 30 seconds, at most 2 "
    "minutes) that starts at the flag. Nothing before the flag is recorded. The ID card and face check "
    "before the exam is recorded on video. Face template: from your check-in photo the system makes a face "
    "template, a list of 128 numbers that describes your face. It is compared with your ID card photo and, "
    "every 10 to 20 minutes during the exam, with your face on the camera, to check that the same person is "
    "taking the exam. The system also notes how you normally hold your head during the eye calibration (a "
    "head-pose baseline), to tell when you look away. The face template and the head-pose baseline are kept "
    "encrypted, are never shown to anyone, and are deleted when your exam session ends or the exam closes. "
    "Evidence of an exam with a flag that was not cleared is kept for one year after the exam closes; other "
    "evidence is deleted about 90 days after the exam closes. These are the default periods: your institution "
    "may set others, and may keep evidence longer for an appeal or a legal reason.")
CAMERA_CONSENT_TEXT = CAMERA_CONSENT_AGREEMENT + " " + CAMERA_CONSENT_DETAILS
SCREEN_CONSENT_NOTICE = "laptop.screen.v1"
SCREEN_CONSENT_TEXT = "I agree to share the whole display with authorized invigilators while the exam is active."
INTEGRITY_CONSENT_NOTICE = "laptop.integrity.v1"
INTEGRITY_CONSENT_AGREEMENT = "I agree to integrity checks on this laptop while the exam is running."
INTEGRITY_CONSENT_DETAILS = (
    "What is checked: about every 15 seconds the app looks at this laptop and reports to the exam service "
    "when something changes, and at least once a minute: how many displays are connected; whether this is a "
    "remote session and the names of remote-access apps that are running (for example AnyDesk or "
    "TeamViewer); whether the laptop seems to be a virtual machine; the names of virtual camera apps that are "
    "installed (for example OBS Virtual Camera); and the app names of windows that are hidden from screen "
    "capture. Window titles and what is inside windows are not collected. On a computer your institution "
    "manages, the fingerprint of the institution's certificate on this computer is also stored with your "
    "enrollment, so the exam only runs on that computer. Why: these are signs that someone else could see or "
    "control your exam, or that the camera or screen could be faked. They are reasons for an invigilator to "
    "look, never proof of cheating. Who sees them: the exam staff assigned to your exam. How long: they are "
    "kept with your exam evidence: for one year after the exam closes if a flag was not cleared, otherwise "
    "about 90 days after the exam closes. The certificate fingerprint is deleted at the same time. These are "
    "the default periods: your institution may set others, and may keep evidence longer for an appeal or a "
    "legal reason.")
INTEGRITY_CONSENT_TEXT = INTEGRITY_CONSENT_AGREEMENT + " " + INTEGRITY_CONSENT_DETAILS
# Recording consent is required (#123): the server refuses media, checks and hints without it, so the
# app stops and says so instead of carrying on as if it had been saved.
CONSENT_NOT_SAVED_TEXT = ("Your answers to the notices could not be saved with the exam service, so your exam cannot start yet. "
                          "Check your internet connection, then select Reconnect to my exam to try again. "
                          "If this keeps happening, tell your invigilator.")
CONSENT_ATTEMPTS = 3
MICROPHONE_CONSENT_NOT_SAVED = ("Your microphone answer could not be saved with the exam service, so the microphone stays off. "
                                "Check your internet connection, then select Review microphone to try again.")
# Sign-in screen: the User ID and password the institution issued (server/src/candidate-login.ts).
SIGN_IN_TITLE = "Sign in to your exam"
SIGN_IN_EXPLANATION = "Sign in with the User ID and password from your institution. They're on your sign-in slip."
USER_ID_LABEL = "User ID"
USER_ID_HELP = "Usually your roll number or candidate ID."
PASSWORD_LABEL = "Password"
PASSWORD_HELP = "8 letters and numbers, like K7QM-3XHP. Capitals, spaces and dashes don't matter."
SIGN_IN_LABEL = "Sign in"
OTHER_WAYS_LABEL = "Other ways to connect"
CHOOSE_EXAM_TITLE = "Choose your exam"
CHOOSE_EXAM_PROMPT = "More than one exam is open for you. Choose the one you are taking now."
CHOOSE_EXAM_TEXT = "Choose your exam to continue. Select Sign in to see the list again."
# The exam page asks the app to renew its sign-in (admin/src/candidate-errors.ts SIGN_IN_AGAIN_SIGNAL).
SIGN_IN_AGAIN_PREFIX = "__PHONE_PROCTOR_SIGN_IN_AGAIN__"
SIGN_IN_AGAIN_MIN_S = 30.0
# The older way, under Other ways to connect (#120): the same terms as the staff console ("laptop token").
TOKEN_LABEL = "Laptop token"
CONNECT_EXPLANATION = "If your invigilator gave you a laptop token instead, enter it here. When the exam page opens, it asks for your separate candidate code."
MISSING_TOKEN_TEXT = "Enter your laptop token and agree to the camera and integrity notices to continue."
TOKEN_HELP = "It's on the slip or message from your invigilator. Letters and numbers only; spaces don't matter."
SHOW_TOKEN_LABEL = "Show"
HIDE_TOKEN_LABEL = "Hide"
NETWORK_TROUBLE_TEXT = "The exam service could not connect. Check your network and contact your invigilator."
RECONNECT_LABEL = "Reconnect to my exam"
ADDRESS_MISMATCH_TEXT = ("This laptop's Phone-Proctor app isn't set up correctly for your institution, so it can't connect. "
                         "Ask your invigilator or IT support to check the app's settings.")
MICROPHONE_CONSENT_NOTICE = "laptop.microphone.v2"
MICROPHONE_CONSENT_DECLINED = ("Without the microphone your invigilator cannot start this exam for you. "
                               "Select Review microphone to change your answer.")

CLIPBOARD_BLOCKED_SCRIPT = "document.dispatchEvent(new Event('phone-proctor-clipboard-blocked'));"
PASTE_GUARD_SCRIPT = """
document.addEventListener('paste', event => {
    event.preventDefault();
    document.dispatchEvent(new Event('phone-proctor-clipboard-blocked'));
}, true);
document.addEventListener('phone-proctor-policy', event => {
    console.info('__PHONE_PROCTOR_POLICY__' + JSON.stringify({
        protect: event.detail?.active === true &&
                 (event.detail?.restrictClipboard === true || event.detail?.protectScreen === true)
    }));
});
(() => {
    // Tell the app when the exam service no longer accepts this page's desktop proof.
    const original = window.fetch;
    if (typeof original !== 'function') return;
    window.fetch = function (...args) {
        return original.apply(this, args).then(response => {
            if (response.status === 403) {
                response.clone().json().then(body => {
                    if (body && body.code === 'DESKTOP_REQUIRED') console.info('__PHONE_PROCTOR_DESKTOP_REQUIRED__');
                }).catch(() => {});
            }
            return response;
        });
    };
})();
"""


def set_capture_protection(hwnd: int, enabled: bool) -> bool:
    """Best effort capture exclusion, including PrintScreen; no keyboard hook.

    Windows versions before 2004 only support WDA_MONITOR. This is a UI policy
    aid, not a guarantee against capture or an integrity decision.
    """
    if sys.platform != "win32":
        return False
    try:
        user = ctypes.WinDLL("user32", use_last_error=True)
        setter = user.SetWindowDisplayAffinity
        setter.argtypes = [ctypes.c_void_p, ctypes.c_ulong]
        setter.restype = ctypes.c_bool
        if not enabled:
            return bool(setter(hwnd, 0))
        return bool(setter(hwnd, 0x11) or setter(hwnd, 0x1))
    except Exception:
        return False


def next_screen_code_poll(body) -> float:
    """Seconds until the next screen-code fetch: just after the code's window ends (the server
    accepts a code only for its window plus 2 s, #118), within 0.5-4 s; the fixed poll otherwise."""
    try:
        delay = (float(body["valid_until"]) - float(body["server_time"]) + 250) / 1000
    except (TypeError, KeyError, ValueError):
        return SCREEN_CODE_POLL_S
    return min(SCREEN_CODE_POLL_S, max(0.5, delay))


def fetch_screen_code(origin: str, credentials: dict, cert=None) -> dict:
    """The session's current rotating screen code, authenticated with the device credential."""
    response = requests.get(origin + f"/api/v1/desktop/{credentials['session_id']}/screen-code", headers={
        "Authorization": "Bearer " + credentials["refresh_token"],
        "X-Device-Credential-Id": credentials["device_credential_id"],
    }, timeout=(5, 10), allow_redirects=False, cert=cert)
    if response.status_code != 200:
        raise PermissionError("screen code unavailable")
    body = response.json()
    if not isinstance(body.get("code"), str):
        raise ValueError("screen code is malformed")
    return body


class ScreenCodeOverlay(QWidget):
    """The rotating screen code in its own small window (#96/#98).

    When the exam policy protects the screen, the exam window is excluded from capture
    (WDA_EXCLUDEFROMCAPTURE) and therefore blank in the screen stream, taking the in-page code
    badge with it. This window is a separate top-level window that is never capture-protected,
    so the code stays visible in the stream. It sits exactly over the in-page badge's corner,
    takes no focus and no input, and is shown only while the exam window is protected.
    """

    MARGIN = 12

    def __init__(self, owner: QWidget):
        super().__init__(owner, Qt.WindowType.Tool | Qt.WindowType.FramelessWindowHint | Qt.WindowType.WindowStaysOnTopHint
                         | Qt.WindowType.WindowDoesNotAcceptFocus | Qt.WindowType.WindowTransparentForInput)
        self.setAttribute(Qt.WidgetAttribute.WA_ShowWithoutActivating)
        self.setFocusPolicy(Qt.FocusPolicy.NoFocus)
        self.setAccessibleName("Screen code")
        layout = QHBoxLayout(self)
        layout.setContentsMargins(0, 0, 0, 0)
        self.label = QLabel("")
        self.label.setStyleSheet("background: #000; color: #fff; border: 2px solid #fff; outline: 2px solid #000;"
                                 "padding: 6px 10px; font: 700 20px 'Consolas', 'Menlo', monospace; letter-spacing: 3px;")
        layout.addWidget(self.label)
        self.code = ""

    def set_code(self, code: str) -> None:
        self.code = code
        self.label.setText(code)
        self.label.setAccessibleName("Screen code " + " ".join(code))
        self.adjustSize()

    def place(self, frame) -> None:
        """Bottom-right corner of the owner's client area (global coordinates)."""
        size = self.sizeHint()
        self.move(frame.right() - size.width() - self.MARGIN, frame.bottom() - size.height() - self.MARGIN)


class PasteBlocker(QObject):
    """Installed on the view and its Chromium focus proxy/children."""
    def __init__(self, view, blocked):
        super().__init__(view)
        self.blocked = blocked
        self.watch(view)

    def watch(self, obj):
        obj.installEventFilter(self)
        for child in obj.children():
            self.watch(child)

    def eventFilter(self, obj, event):
        if event.type() == QEvent.Type.ChildAdded:
            self.watch(event.child())
        elif event.type() in (QEvent.Type.ShortcutOverride, QEvent.Type.KeyPress):
            modifiers = event.modifiers()
            paste = ((event.key() == Qt.Key.Key_V and modifiers & Qt.KeyboardModifier.ControlModifier)
                     or (event.key() == Qt.Key.Key_Insert and modifiers & Qt.KeyboardModifier.ShiftModifier))
            if paste:
                event.accept()
                if event.type() == QEvent.Type.KeyPress:
                    self.blocked()
                return True
        elif event.type() == QEvent.Type.ContextMenu:
            event.accept()
            return True
        return super().eventFilter(obj, event)


def consent_item(notice_id: str, text: str, granted: bool) -> dict:
    """One consent answer: the notice id and the hash of the exact text the candidate saw."""
    return {"notice_id": notice_id, "notice_sha256": hashlib.sha256(text.encode("utf-8")).hexdigest(),
            "granted": bool(granted), "locale": "en", "answered_at": int(time.time() * 1000)}


def microphone_notice_text() -> str:
    return MICROPHONE_CONSENT_TITLE + "\n\n" + MICROPHONE_CONSENT_TEXT


def _send_consent(origin: str, credentials: dict, items: list[dict], cert=None):
    """POST the answers; the response, or None when the service could not be reached."""
    try:
        return requests.post(origin + f"/api/v1/sessions/{credentials['session_id']}/consent", headers={
            "Authorization": "Bearer " + credentials["refresh_token"],
            "X-Device-Credential-Id": credentials["device_credential_id"],
        }, json={"consents": items}, timeout=(5, 10), allow_redirects=False, cert=cert)
    except (OSError, requests.RequestException, KeyError, TypeError, ValueError):
        return None


def post_consent(origin: str, credentials: dict, items: list[dict], cert=None) -> bool:
    """Record the candidate's consent answers with the exam service (device credential). Never raises."""
    response = _send_consent(origin, credentials, items, cert)
    return response is not None and response.status_code == 201


class ConsentNotRecorded(PermissionError):
    """The answers could not be stored: the exam must not go on (#123)."""


def record_consent(origin: str, credentials: dict, items: list[dict], cert=None,
                   attempts: int = CONSENT_ATTEMPTS, wait=time.sleep) -> None:
    """Store the answers or raise ConsentNotRecorded with a message for the candidate.

    Network failures and server errors are retried; a refusal the candidate cannot fix by retrying
    (for example a candidate under 18 without guardian consent) stops at once with the server's message.
    """
    for attempt in range(max(1, attempts)):
        response = _send_consent(origin, credentials, items, cert)
        if response is not None and response.status_code == 201:
            return
        if response is not None and response.status_code in (401, 403, 409):
            message = ""
            try:
                body = response.json()
                if body.get("code") == "GUARDIAN_CONSENT_REQUIRED":
                    message = str(body.get("error") or body.get("message") or "")
            except (ValueError, AttributeError):
                pass
            raise ConsentNotRecorded(message or CONSENT_NOT_SAVED_TEXT)
        if attempt + 1 < attempts:
            wait(min(4.0, 0.5 * 2 ** attempt))
    raise ConsentNotRecorded(CONSENT_NOT_SAVED_TEXT)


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
    protection_changed = Signal(bool)
    desktop_required = Signal()
    sign_in_again = Signal()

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
        guard = QWebEngineScript()
        guard.setName("Phone-Proctor paste guard")
        guard.setInjectionPoint(QWebEngineScript.InjectionPoint.DocumentCreation)
        guard.setWorldId(QWebEngineScript.ScriptWorldId.MainWorld)
        guard.setRunsOnSubFrames(True)
        guard.setSourceCode(PASTE_GUARD_SCRIPT)
        self.scripts().insert(guard)

    def javaScriptConsoleMessage(self, level, message, line, source):
        if message == DESKTOP_REQUIRED_PREFIX:
            self.desktop_required.emit()
            return
        if message == SIGN_IN_AGAIN_PREFIX:
            self.sign_in_again.emit()
            return
        prefix = "__PHONE_PROCTOR_POLICY__"
        if message.startswith(prefix):
            try:
                self.protection_changed.emit(json.loads(message[len(prefix):]).get("protect") is True)
            except (ValueError, AttributeError):
                pass
            return
        super().javaScriptConsoleMessage(level, message, line, source)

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
    microphone_consent_requested = Signal()
    screen_code_changed = Signal(str)
    enrollment_saved = Signal(str)
    microphone_answer_failed = Signal(int)  # answer number (#130)
    microphone_answer_saved = Signal(int)  # answer number (#130)
    exam_choice_needed = Signal(object)  # the open exams to choose from after a sign-in
    handoff_ready = Signal(int, str)  # exam page revision, one-time sign-in handoff ("" if none)

    def __init__(self, config: argparse.Namespace):
        super().__init__()
        self.config = config
        self.origin = config.api.rstrip("/")
        self.settings_store = QSettings("Phone-Proctor", "CandidateDesktop")
        # Signed in with User ID and password: fetches the exam page's one-time handoff (None: no handoff).
        self.handoff_source = None
        self._last_sign_in_renewal = 0.0
        self.exam_choice_needed.connect(self.choose_exam)
        self.handoff_ready.connect(self.navigate_exam_page)
        self.live_worker: threading.Thread | None = None
        self.loop: asyncio.AbstractEventLoop | None = None
        self.agent: RemoteAgent | None = None
        self.cancel = threading.Event()
        self.single_display = threading.Event()
        self.workspace = WorkspacePresence()
        self.is_sharing = False
        self.exam_ended = False
        self.protect_screen = False
        self._capture_protection: bool | None = None
        application = QApplication.instance()
        application.screenAdded.connect(self.refresh_display_count)
        application.screenRemoved.connect(self.refresh_display_count)
        application.applicationStateChanged.connect(self.refresh_workspace)
        self.refresh_display_count()
        self.setWindowTitle("Phone-Proctor Exam")
        self.resize(1000, 760)
        self.connected.connect(self.show_exam)
        self.enrollment_saved.connect(self.remember_enrollment)
        self.microphone_answer_failed.connect(self.microphone_failed)
        self.microphone_answer_saved.connect(self.microphone_saved)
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
        # Set when the exam page reports DESKTOP_REQUIRED: the refresh thread renews the proof now.
        self.proof_wanted = threading.Event()
        self._reload_after_proof = False
        self._last_proof_at = 0.0
        self.warning_boxes: list[QMessageBox] = []
        # Laptop audio (#95/#97): Qt Multimedia on the GUI thread; optional at runtime.
        self.microphone_capture = self.tone_sink = None
        try:
            from agent.qt_audio import MicrophoneCapture, QtToneSink
            self.microphone_capture = MicrophoneCapture(self)
            self.tone_sink = QtToneSink(self)
        except Exception:  # Qt Multimedia missing: no live microphone; beacon falls back to winsound.
            pass
        self.microphone_box: QMessageBox | None = None
        # Device credential and client certificate of the connected exam, for consent records.
        self.consent_target: tuple[dict, object] | None = None
        self.microphone_answer: bool | None = None
        # Numbered answers (#130): the latest unrecorded one, recorded by one worker at a time.
        self.microphone_lock = threading.Lock()
        self.microphone_record_lock = threading.Lock()
        self.microphone_sequence = 0
        self.microphone_pending: tuple[int, bool, tuple[dict, object]] | None = None
        self.microphone_consent_requested.connect(self.ask_microphone_consent)
        # Screen code window for capture-protected exams (#98).
        self.screen_code_overlay: ScreenCodeOverlay | None = None
        self.screen_code_wanted = threading.Event()
        self.screen_code_changed.connect(self.show_screen_code)
        # Pre-exam checks (#101): the exam page stays closed until the server says they passed.
        self.checks_client: ChecksClient | None = None
        self.prechecks_panel: PrechecksPanel | None = None
        self.checks_ready = False
        # --- Windows exam lockdown (agent/lockdown_windows.py): on while the exam runs, released on
        # pause, end, kick, disconnect beyond the grace, exit or a hung GUI thread.
        self.lockdown = DesktopLockdown(self)
        application.aboutToQuit.connect(lambda: self.lockdown.release("app_exit"))
        # --- end lockdown
        self.show_enrollment()

    def show_enrollment(self):
        form = QWidget()
        layout = QVBoxLayout(form)
        layout.setContentsMargins(32, 24, 32, 24)
        layout.setSpacing(12)
        title = QLabel(SIGN_IN_TITLE)
        title.setStyleSheet("font-size: 24px; font-weight: 650")
        layout.addWidget(title)
        explanation = QLabel(SIGN_IN_EXPLANATION)
        explanation.setWordWrap(True)
        layout.addWidget(explanation)

        def labelled(text: str, field: QLineEdit, help_text: str) -> tuple[QLabel, QLabel]:
            # A visible label tied to the field (#125), not a placeholder that disappears while typing.
            label = QLabel(text)
            label.setStyleSheet("font-weight: 600")
            label.setBuddy(field)
            field.setAccessibleName(text)
            field.setAccessibleDescription(help_text)
            hint = QLabel(help_text)
            hint.setWordWrap(True)
            hint.setStyleSheet("color: palette(placeholder-text)")
            return label, hint

        self.user_id = QLineEdit()
        self.user_id.setMaxLength(200)
        user_label, user_help = labelled(USER_ID_LABEL, self.user_id, USER_ID_HELP)
        self.password = QLineEdit()
        self.password.setMaxLength(64)
        self.password.setEchoMode(QLineEdit.EchoMode.Password)
        password_label, password_help = labelled(PASSWORD_LABEL, self.password, PASSWORD_HELP)
        self.user_id.returnPressed.connect(self.password.setFocus)
        self.password.returnPressed.connect(self.sign_in)
        self.password_toggle = QPushButton(SHOW_TOKEN_LABEL)
        self.password_toggle.setCheckable(True)
        self.password_toggle.setAccessibleName("Show password")
        self.password_toggle.toggled.connect(self.toggle_password_visibility)
        password_row = QHBoxLayout()
        password_row.setSpacing(8)
        password_row.addWidget(self.password, 1)
        password_row.addWidget(self.password_toggle)
        for item in (user_label, self.user_id, user_help, password_label, password_row, password_help):
            if isinstance(item, QHBoxLayout):
                layout.addLayout(item)
            else:
                layout.addWidget(item)

        # Other ways to connect: the laptop token (managed deployments), hidden until asked for.
        self.other_ways_box = QWidget()
        other_layout = QVBoxLayout(self.other_ways_box)
        other_layout.setContentsMargins(0, 0, 0, 0)
        other_layout.setSpacing(8)
        token_explanation = QLabel(CONNECT_EXPLANATION)
        token_explanation.setWordWrap(True)
        other_layout.addWidget(token_explanation)
        token_label = QLabel(TOKEN_LABEL)
        token_label.setStyleSheet("font-weight: 600")
        self.token = QLineEdit()
        self.token.setEchoMode(QLineEdit.EchoMode.Password)
        self.token.setAccessibleName(TOKEN_LABEL)
        self.token.setAccessibleDescription(TOKEN_HELP)
        token_label.setBuddy(self.token)
        self.token.returnPressed.connect(self.start)
        # Show/hide toggle so the candidate can check what they typed.
        self.token_toggle = QPushButton(SHOW_TOKEN_LABEL)
        self.token_toggle.setCheckable(True)
        self.token_toggle.setAccessibleName("Show laptop token")
        self.token_toggle.toggled.connect(self.toggle_token_visibility)
        token_row = QHBoxLayout()
        token_row.setSpacing(8)
        token_row.addWidget(self.token, 1)
        token_row.addWidget(self.token_toggle)
        token_help = QLabel(TOKEN_HELP)
        token_help.setWordWrap(True)
        token_help.setStyleSheet("color: palette(placeholder-text)")
        other_layout.addWidget(token_label)
        other_layout.addLayout(token_row)
        other_layout.addWidget(token_help)
        self.camera = QCheckBox(CAMERA_CONSENT_AGREEMENT)
        self.camera.setAccessibleDescription(CAMERA_CONSENT_DETAILS)
        camera_details = QLabel(CAMERA_CONSENT_DETAILS)
        camera_details.setWordWrap(True)
        camera_details.setStyleSheet("color: palette(placeholder-text); margin-left: 24px")
        self.screen = QCheckBox(SCREEN_CONSENT_TEXT)
        # Integrity checks (#123): shown and answered like the camera notice, and required to connect.
        self.integrity = QCheckBox(INTEGRITY_CONSENT_AGREEMENT)
        self.integrity.setAccessibleDescription(INTEGRITY_CONSENT_DETAILS)
        integrity_details = QLabel(INTEGRITY_CONSENT_DETAILS)
        integrity_details.setWordWrap(True)
        integrity_details.setStyleSheet("color: palette(placeholder-text); margin-left: 24px")
        for control in (self.camera, camera_details, self.integrity, integrity_details, self.screen):
            layout.addWidget(control)
        lockdown_notice = QLabel(LOCKDOWN_CONNECT_NOTICE)  # Windows exam lockdown
        lockdown_notice.setWordWrap(True)
        layout.addWidget(lockdown_notice)
        self.notice = QLabel("Live sharing follows the exam policy. Use one display for a screen-sharing exam.")
        self.notice.setWordWrap(True)
        layout.addWidget(self.notice)
        self.sign_in_button = QPushButton(SIGN_IN_LABEL)
        self.sign_in_button.setDefault(True)
        self.sign_in_button.clicked.connect(lambda: self.sign_in())
        layout.addWidget(self.sign_in_button)
        self.resume_button = QPushButton(RECONNECT_LABEL)
        self.resume_button.setVisible(bool(self.settings_store.value("enrollment")))
        self.resume_button.clicked.connect(lambda: self.start(True))
        layout.addWidget(self.resume_button)
        self.other_ways = QPushButton(OTHER_WAYS_LABEL)
        self.other_ways.setCheckable(True)
        self.other_ways.setFlat(True)
        self.other_ways.setStyleSheet("text-align: left; text-decoration: underline")
        self.other_ways.toggled.connect(self.other_ways_box.setVisible)
        layout.addWidget(self.other_ways)
        self.connect_button = QPushButton("Connect with laptop token")
        self.connect_button.clicked.connect(lambda: self.start())
        other_layout.addWidget(self.connect_button)
        self.other_ways_box.setVisible(False)
        layout.addWidget(self.other_ways_box)
        layout.addStretch()
        self.setCentralWidget(form)
        self.user_id.setFocus()

    @Slot(bool)
    def toggle_token_visibility(self, shown: bool):
        self.token.setEchoMode(QLineEdit.EchoMode.Normal if shown else QLineEdit.EchoMode.Password)
        self.token_toggle.setText(HIDE_TOKEN_LABEL if shown else SHOW_TOKEN_LABEL)
        self.token_toggle.setAccessibleName("Hide laptop token" if shown else "Show laptop token")

    @Slot(bool)
    def toggle_password_visibility(self, shown: bool):
        self.password.setEchoMode(QLineEdit.EchoMode.Normal if shown else QLineEdit.EchoMode.Password)
        self.password_toggle.setText(HIDE_TOKEN_LABEL if shown else SHOW_TOKEN_LABEL)
        self.password_toggle.setAccessibleName("Hide password" if shown else "Show password")

    def _ready_to_connect(self, missing_text: str, missing: bool) -> bool:
        if not self.camera.isChecked() or not self.integrity.isChecked() or missing:
            self.notice.setText(missing_text)
            return False
        if self.screen.isChecked() and not self.screen_available():
            self.notice.setText("Use one display and grant Phone-Proctor screen recording permission before connecting.")
            return False
        return True

    def _launch(self, token: str, enrollment: str, sign_in: dict | None = None):
        # What was typed stays in the fields until the exam opens, so a refusal can be corrected, not retyped (#125).
        self.notice.setText("Connecting to your institution…")
        for button in (self.connect_button, self.resume_button, self.sign_in_button):
            button.setEnabled(False)
        self.live_worker = threading.Thread(target=self.run_agent, daemon=True,
                                            args=(token, enrollment, self.screen.isChecked()),
                                            kwargs={"sign_in": sign_in} if sign_in is not None else {})
        self.live_worker.start()

    def sign_in(self, exam_id: str | None = None):
        """Sign in with User ID and password (the primary way to connect)."""
        if self.live_worker and self.live_worker.is_alive():
            return
        user_id, password = self.user_id.text().strip(), self.password.text()
        if not self._ready_to_connect(MISSING_SIGN_IN_TEXT, not user_id or not password.strip()):
            return
        self._launch("", "", {"user_id": user_id, "password": password, "exam_id": exam_id})

    def start(self, resume: bool = False):
        """Connect with a laptop token (Other ways to connect), or reconnect with this laptop's saved enrollment."""
        if self.live_worker and self.live_worker.is_alive():
            return
        token = "".join(self.token.text().split())
        if not self._ready_to_connect(MISSING_TOKEN_TEXT, not resume and not token):
            return
        enrollment = str(self.settings_store.value("enrollment")) if resume else str(uuid.uuid4())
        self._launch(token if not resume else "", enrollment)

    @Slot(object)
    def choose_exam(self, options):
        """More than one exam is open for the candidate: ask which, then sign in to it."""
        if self.live_worker and self.live_worker.is_alive():
            self.live_worker.join(5)  # the sign-in worker that asked is finishing
        chosen = self.ask_exam_choice(list(options))
        if not chosen:
            self.notice.setText(CHOOSE_EXAM_TEXT)
            return
        self.sign_in(exam_id=chosen)

    def ask_exam_choice(self, options: list[dict]) -> str | None:
        labels = [f"{option.get('title', '')} ({option.get('code', '')})" for option in options]
        label, accepted = QInputDialog.getItem(self, CHOOSE_EXAM_TITLE, CHOOSE_EXAM_PROMPT, labels, 0, False)
        if not accepted or label not in labels:
            return None
        return str(options[labels.index(label)].get("exam_id") or "") or None

    def _known_exams_key(self, user_id: str) -> str:
        key = " ".join(user_id.split()).lower()
        return "signin/" + hashlib.sha256(f"{self.origin}|{key}".encode("utf-8")).hexdigest()[:32]

    def _known_exams(self, user_id: str) -> list[str]:
        value = self.settings_store.value(self._known_exams_key(user_id))
        try:
            known = json.loads(value) if isinstance(value, str) else []
        except ValueError:
            known = []
        return [item for item in known if isinstance(item, str)] if isinstance(known, list) else []

    def _sign_in_enrollment(self, sign_in: dict, cert) -> str | None:
        """Sign in (worker thread). Returns the local enrollment folder for the exam, or None when the
        candidate must first choose an exam. A new device credential is saved before anything else."""
        user_id = sign_in["user_id"]
        known = self._known_exams(user_id)

        def saved(exam_id: str):
            try:
                return CredentialStore(user_data_root() / "desktop" / str(sign_in_folder(self.origin, user_id, exam_id)) / "credentials.json").load()
            except (OSError, ValueError, PermissionError):
                return None

        result = signed_in_enrollment(self.origin, user_id, sign_in["password"], sign_in.get("exam_id"),
                                      known_exams=known, saved=saved, cert=cert)
        if "choose" in result:
            self.exam_choice_needed.emit(result["choose"])
            return None
        exam_id = result["exam"]["id"]
        self.settings_store.setValue(self._known_exams_key(user_id), json.dumps([exam_id] + [k for k in known if k != exam_id][:4]))
        if result["record"] is not None:
            self._pending_record = result["record"]
        return result["folder"]

    def run_agent(self, token: str, enrollment: str, screen: bool, sign_in: dict | None = None):
        runtime = None
        self._pending_record = None
        try:
            mode = "local" if self.config.development else "product"
            os.environ["PHONE_PROCTOR_CONSENT_CAMERA"] = "1"
            os.environ["PHONE_PROCTOR_CONSENT_SCREEN"] = "1" if screen else "0"
            os.environ["PHONE_PROCTOR_CONSENT_INTEGRITY"] = "1"
            for name in ("MIC", "KEYS", "NET"):
                os.environ.pop("PHONE_PROCTOR_CONSENT_" + name, None)
            args = parse_args(["--mode", mode, "--api", self.origin, "--gateway", self.config.gateway])
            args.enroll_token = token or None
            validate_endpoints(self.origin, args.gateway)
            if not self.config.development and urlsplit(self.origin).hostname != urlsplit(args.gateway).hostname:
                raise PermissionError(ADDRESS_MISMATCH_TEXT)
            cert = None
            if not self.config.development:
                directory = Path(self.config.cert_dir).expanduser() if self.config.cert_dir else None
                if not directory or not all((directory / name).is_file() for name in ("device.crt", "device.key")):
                    raise PermissionError("An institution-issued desktop certificate must be installed first.")
                cert = (str(directory / "device.crt"), str(directory / "device.key"))
            if sign_in is not None:
                # User ID and password: the server enrolls this laptop (or keeps its saved credential).
                enrollment = self._sign_in_enrollment(sign_in, cert)
                if enrollment is None:
                    return  # the candidate chooses an exam first (choose_exam)
            root = user_data_root() / "desktop" / str(uuid.UUID(enrollment))
            runtime = build_runtime(args, wal_path=root / "agent.sqlite")
            store = CredentialStore(root / "credentials.json")
            if self._pending_record is not None:
                store.save({**self._pending_record, "api_origin": self.origin, "gateway_url": runtime.gateway})
            credentials = load_credentials(runtime, self.origin, store,
                                           lambda api, code, fingerprint: enroll(api, code, fingerprint, cert=cert))
            proof = open_desktop(self.origin, credentials, cert)
            # The embedded exam page signs in with a one-time handoff when this laptop was signed in with a
            # password; a laptop connected with a laptop token gets none and the page asks for a candidate code.
            self.handoff_source = partial(fetch_candidate_handoff, self.origin, credentials, cert)
            # The laptop is enrolled: keep it, so "Reconnect to my exam" can retry without a new token.
            self.enrollment_saved.emit(enrollment)
            # Record what the candidate agreed to on the connect screen. Required (#123): the server
            # refuses media, checks and hints without these records, so the exam stops here with a
            # retry message instead of carrying on as if consent had been saved.
            self.consent_target = (credentials, cert)
            answers = [consent_item(CAMERA_CONSENT_NOTICE, CAMERA_CONSENT_TEXT, True),
                       consent_item(INTEGRITY_CONSENT_NOTICE, INTEGRITY_CONSENT_TEXT, True),
                       consent_item(SCREEN_CONSENT_NOTICE, SCREEN_CONSENT_TEXT, screen)]
            record_consent(self.origin, credentials, answers, cert)
            if self.cancel.is_set():
                return
            microphone = self.microphone_capture
            self.agent = RemoteAgent(runtime, credentials, desktop=True, screen_capture=self.request_screen if screen else None,
                                     single_display=self.single_display.is_set,
                                     workspace=self.workspace, workspace_updated=self.workspace_updated.emit,
                                     connector=partial(websocket_connector, cert=cert),
                                     sharing_changed=self.sharing.emit,
                                     warning_display=self.request_warning,
                                     media_token=partial(fetch_media_token, self.origin, credentials, cert=cert),
                                     microphone=microphone.read if microphone else None,
                                     microphone_available=microphone.available if microphone else None,
                                     microphone_consent=self.microphone_consent_requested.emit,
                                     microphone_stop=microphone.request_stop if microphone else None,
                                     beacon_fetch=partial(fetch_beacon_schedule, self.origin, credentials, cert=cert),
                                     beacon_sink=default_sink(self.tone_sink),
                                     integrity_consent=True)
            self.checks_client = ChecksClient(self.origin, credentials, cert)
            self.connected.emit(proof, enrollment)
            stop_refresh = threading.Event()
            threading.Thread(target=self.refresh_proof, args=(credentials, cert, stop_refresh), daemon=True).start()
            threading.Thread(target=self.poll_screen_code, args=(credentials, cert, stop_refresh), daemon=True).start()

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
            self.problem.emit(NETWORK_TROUBLE_TEXT)
        finally:
            if runtime:
                runtime.close()
            self.loop = None
            self.agent = None
            self.finished.emit()

    def refresh_proof(self, credentials: dict, cert, stop: threading.Event):
        """Renew the exam page's desktop proof before it expires."""
        delay = PROOF_REFRESH_S
        self._last_proof_at = time.monotonic()
        while self._wait_for_refresh(stop, delay):
            try:
                self.proof_refreshed.emit(open_desktop(self.origin, credentials, cert))
                self._last_proof_at = time.monotonic()
                delay = PROOF_REFRESH_S
            except (OSError, requests.RequestException, PermissionError, ValueError, KeyError):
                delay = 60  # retry soon; the current proof is still valid for a while

    def poll_screen_code(self, credentials: dict, cert, stop: threading.Event, fetch=None):
        """Keep the code window current while the exam window is capture-protected."""
        fetch = fetch or (lambda: fetch_screen_code(self.origin, credentials, cert))
        while not stop.is_set() and not self.cancel.is_set():
            if not self.screen_code_wanted.wait(0.5):
                continue
            delay = SCREEN_CODE_POLL_S
            try:
                body = fetch()
                self.screen_code_changed.emit(body["code"])
                delay = next_screen_code_poll(body)
            except (OSError, requests.RequestException, PermissionError, ValueError, KeyError, TypeError):
                self.screen_code_changed.emit("")
            stop.wait(delay)

    @Slot(str)
    def show_screen_code(self, code: str):
        if not code or not self.screen_code_wanted.is_set() or self.cancel.is_set():
            if self.screen_code_overlay is not None:
                self.screen_code_overlay.hide()
            return
        if self.screen_code_overlay is None:
            self.screen_code_overlay = ScreenCodeOverlay(self)
        self.screen_code_overlay.set_code(code)
        self.place_screen_code()
        if not self.screen_code_overlay.isVisible():
            self.screen_code_overlay.show()
            set_capture_protection(int(self.screen_code_overlay.winId()), False)

    def place_screen_code(self):
        if self.screen_code_overlay is not None:
            self.screen_code_overlay.place(self.geometry())

    def moveEvent(self, event):
        super().moveEvent(event)
        self.place_screen_code()

    def resizeEvent(self, event):
        super().resizeEvent(event)
        self.place_screen_code()

    @Slot()
    def ask_microphone_consent(self):
        """Policy asks for audio: explain who hears it and ask before the microphone is ever opened."""
        if self.microphone_box is not None:
            self.microphone_box.raise_()
            return
        box = QMessageBox(self)
        box.setIcon(QMessageBox.Icon.Question)
        box.setWindowTitle("Microphone")
        box.setText(MICROPHONE_CONSENT_TITLE)
        box.setInformativeText(MICROPHONE_CONSENT_TEXT)
        allow = box.addButton("Allow microphone", QMessageBox.ButtonRole.AcceptRole)
        box.addButton("Don't allow", QMessageBox.ButtonRole.RejectRole)
        box.setWindowModality(Qt.WindowModality.WindowModal)
        box.setAttribute(Qt.WidgetAttribute.WA_DeleteOnClose)
        def answered(_result, shown=box):
            self.microphone_box = None
            self.answer_microphone(shown.clickedButton() is allow)
        box.finished.connect(answered)
        self.microphone_box = box
        box.open()

    @staticmethod
    def consent_runner(work):
        """Where answers are recorded: off the GUI thread (tests run it inline)."""
        threading.Thread(target=work, daemon=True).start()

    def answer_microphone(self, granted: bool):
        """Record the answer first (#123): a yes turns the microphone on only once the service has
        stored it; a no turns it off at once and is recorded as a withdrawal.

        Answers are numbered (#130). The latest one waits in a single slot and is recorded by one
        worker at a time (record_microphone_answers), so a slow, stale yes can neither be stored
        after a later no nor turn the microphone on: only the latest answer is applied."""
        with self.microphone_lock:
            self.microphone_sequence += 1
            sequence = self.microphone_sequence
            self.microphone_answer = granted
            target = self.consent_target
            self.microphone_pending = None if target is None else (sequence, granted, target)
        if not granted:
            self.apply_microphone(False)
        if target is None:
            if granted:
                self.microphone_not_saved()
            return
        self.consent_runner(self.record_microphone_answers)

    def record_microphone_answers(self):
        """Store the pending answer, one record at a time, until none is left. An answer replaced
        before its turn is skipped; one replaced while it was being stored is not applied."""
        with self.microphone_record_lock:
            while True:
                with self.microphone_lock:
                    pending, self.microphone_pending = self.microphone_pending, None
                if pending is None:
                    return
                sequence, granted, (credentials, cert) = pending
                item = consent_item(MICROPHONE_CONSENT_NOTICE, microphone_notice_text(), granted)
                try:
                    record_consent(self.origin, credentials, [item], cert)
                except ConsentNotRecorded:
                    if self.is_latest_microphone_answer(sequence):
                        self.microphone_answer_failed.emit(sequence)
                    continue
                if granted and self.is_latest_microphone_answer(sequence):
                    self.microphone_answer_saved.emit(sequence)

    def is_latest_microphone_answer(self, sequence: int) -> bool:
        with self.microphone_lock:
            return sequence == self.microphone_sequence

    @Slot(int)
    def microphone_saved(self, sequence: int):
        """A stored yes: turn the microphone on only if the candidate has not answered since."""
        if self.is_latest_microphone_answer(sequence) and self.microphone_answer is True:
            self.apply_microphone(True)

    @Slot(int)
    def microphone_failed(self, sequence: int):
        if self.is_latest_microphone_answer(sequence):
            self.microphone_not_saved()

    @Slot()
    def microphone_not_saved(self):
        """The answer was not stored: the microphone stays off and the candidate can try again."""
        self.microphone_answer = False
        self.apply_microphone(False)
        if hasattr(self, "microphone_review"):
            self.microphone_review.setVisible(True)
        if hasattr(self, "banner"):
            self.banner.setText(MICROPHONE_CONSENT_NOT_SAVED)

    @Slot(str)
    def remember_enrollment(self, enrollment: str):
        self.settings_store.setValue("enrollment", enrollment)
        self.resume_button.setVisible(True)

    @Slot(bool)
    def apply_microphone(self, granted: bool):
        agent, loop = self.agent, self.loop
        if agent is not None and loop is not None:
            try:
                loop.call_soon_threadsafe(agent.set_microphone_consent, granted)
            except RuntimeError:
                pass
        if hasattr(self, "microphone_review"):
            self.microphone_review.setVisible(not granted)
        if hasattr(self, "banner") and not granted:
            self.banner.setText(MICROPHONE_CONSENT_DECLINED)

    def _wait_for_refresh(self, stop: threading.Event, delay: float) -> bool:
        """Sleep until the next scheduled renewal or a page request; False once stopped."""
        end = time.monotonic() + delay
        while not stop.is_set() and not self.cancel.is_set():
            remaining = end - time.monotonic()
            if remaining <= 0:
                return True
            if self.proof_wanted.wait(min(0.5, remaining)):
                self.proof_wanted.clear()
                # Renew now, or as soon as the minimum spacing since the last renewal allows.
                end = min(end, self._last_proof_at + PROOF_RETRY_MIN_S)
        return False

    @Slot()
    def request_proof(self):
        """The exam page got DESKTOP_REQUIRED: renew the desktop proof promptly, then reload the page."""
        self._reload_after_proof = True
        self.proof_wanted.set()

    @Slot(str)
    def replace_proof(self, proof: str):
        if getattr(self, "interceptor", None) is not None:
            self.interceptor.proof = proof.encode("ascii")
        if self._reload_after_proof and getattr(self, "exam_page", None) is not None:
            self._reload_after_proof = False
            self.exam_page.triggerAction(QWebEnginePage.WebAction.Reload)

    def refresh_display_count(self, _screen=None):
        count = len(QApplication.screens())
        # The integrity probe runs off the GUI thread: it reads this cached count, never Qt.
        set_qt_screen_count(count)
        if count == 1:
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
        self.lockdown_notice = QLabel(LOCKDOWN_EXAM_NOTICE)  # Windows exam lockdown: shown while locked
        self.lockdown_notice.setWordWrap(True)
        self.lockdown_notice.setStyleSheet("padding: 4px 16px; background: #17283f; color: white")
        self.lockdown_notice.hide()
        layout.addWidget(self.lockdown_notice)
        self.return_fullscreen = QPushButton("Return to full screen")
        self.return_fullscreen.clicked.connect(self.showFullScreen)
        self.return_fullscreen.hide()
        layout.addWidget(self.return_fullscreen)
        self.microphone_review = QPushButton("Review microphone")
        self.microphone_review.clicked.connect(self.ask_microphone_consent)
        self.microphone_review.setVisible(self.microphone_answer is False)
        layout.addWidget(self.microphone_review)
        if self.checks_client is not None:
            self.prechecks_panel = PrechecksPanel(self.checks_client, self.camera_frame, self.request_check_capture,
                                                  lambda: self.microphone_answer is True, body)
            self.prechecks_panel.ready_changed.connect(self.set_checks_ready)
            self.prechecks_panel.hide()
            layout.addWidget(self.prechecks_panel)
            self.prechecks_panel.start_polling()
        else:
            self.checks_ready = True
        self.view = QWebEngineView(body)
        self.view.setContextMenuPolicy(Qt.ContextMenuPolicy.NoContextMenu)
        self.paste_blocker = PasteBlocker(self.view, self.report_blocked_paste)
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

    def sync_lockdown(self):
        """Windows exam lockdown: engage or release with the exam state; renews its heartbeat."""
        self.lockdown.sync()
        if hasattr(self, "lockdown_notice"):
            self.lockdown_notice.setVisible(self.lockdown.engaged)
        if self.lockdown.engaged and not self.isFullScreen():
            self.showFullScreen()

    @Slot()
    def refresh_workspace(self, *_):
        self.sync_lockdown()
        if not hasattr(self, "view") or self.cancel.is_set():
            return
        foreground = QApplication.applicationState() == Qt.ApplicationState.ApplicationActive
        self.refresh_capture_protection()
        present = foreground and self.isFullScreen() and not self.isMinimized()
        self.workspace.update(present)
        self.return_fullscreen.setVisible(foreground and not present and not self.isMinimized())
        if not present:
            self.view.hide()
            self.banner.setText("Exam hidden. Return to the full-screen exam window.")
            return
        if not self.checks_ready and not self.exam_ended:
            # Never open the exam page before the server reports every required check passed.
            self.view.hide()
            if self.prechecks_panel is not None:
                self.prechecks_panel.show()
            self.banner.setText("Before your exam")
            return
        if self.prechecks_panel is not None:
            self.prechecks_panel.hide()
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

    @Slot(bool)
    def set_checks_ready(self, ready: bool):
        self.checks_ready = ready
        self.refresh_workspace()

    def camera_frame(self):
        """The current webcam frame for the ID photo preview (None until the camera is open)."""
        agent = self.agent
        sensor = getattr(agent, "sensor", None) if agent is not None else None
        read = getattr(sensor, "read_frame", None)
        return read() if callable(read) else None

    def request_check_capture(self, active: bool, microphone: bool = False):
        """Open (or close) the webcam, or the microphone for the voice sample, for a laptop check,
        on a worker thread: opening a device blocks."""
        agent = self.agent
        if agent is None:
            return
        def run():
            try:
                agent.set_check_capture(active, microphone)
            except Exception:
                device = "microphone" if microphone else "camera"
                self.problem.emit(f"The {device} could not be opened. Close other apps that use it and try again.")
        threading.Thread(target=run, daemon=True).start()

    def load_exam_page(self, revision: int):
        # A new page keeps the previous paper hidden until a fresh load succeeds. The
        # profile retains the authenticated browser session for this enrollment.
        self.requested_revision = revision
        self.loaded_revision = None
        self.view.hide()
        self.banner.setText("Loading the secure exam workspace…")
        previous = self.exam_page
        page = self.exam_page = CandidatePage(self.profile, self, self.origin)
        self.set_screen_policy(False)
        page.protection_changed.connect(lambda enabled: self.set_screen_policy(enabled) if page is self.exam_page else None)
        page.desktop_required.connect(lambda: self.request_proof() if page is self.exam_page else None)
        page.sign_in_again.connect(lambda: self.renew_page_sign_in() if page is self.exam_page else None)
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
        source = self.handoff_source
        if source is None:
            page.setUrl(QUrl(exam_page_url(self.origin, None)))
            return
        # Signed in with a password: fetch a fresh one-time handoff off the GUI thread, then open the page with it.
        def fetch():
            self.handoff_ready.emit(revision, source() or "")
        threading.Thread(target=fetch, daemon=True).start()

    @Slot(int, str)
    def navigate_exam_page(self, revision: int, handoff: str):
        """Open the exam page; the handoff (if any) travels only in the address fragment."""
        if self.exam_page is None or revision != self.requested_revision:
            return
        self.exam_page.setUrl(QUrl(exam_page_url(self.origin, handoff or None)))

    def renew_page_sign_in(self):
        """The exam page could not use its sign-in (expired or already used): reload it with a new handoff,
        at most every SIGN_IN_AGAIN_MIN_S so a lasting problem cannot loop."""
        if self.handoff_source is None or self.requested_revision is None:
            return
        now = time.monotonic()
        if now - self._last_sign_in_renewal < SIGN_IN_AGAIN_MIN_S:
            return
        self._last_sign_in_renewal = now
        self.load_exam_page(self.requested_revision)

    def report_blocked_paste(self):
        if self.exam_page is not None:
            self.exam_page.runJavaScript(CLIPBOARD_BLOCKED_SCRIPT)

    @Slot(bool)
    def set_screen_policy(self, enabled: bool):
        self.protect_screen = enabled
        self.refresh_capture_protection()

    def refresh_capture_protection(self):
        enabled = self.protect_screen and self.isActiveWindow() and not self.exam_ended
        if enabled != self._capture_protection:
            set_capture_protection(int(self.winId()), enabled)
            self._capture_protection = enabled
            # A protected exam window is blank in the screen stream: show the code in its own window.
            if enabled:
                self.screen_code_wanted.set()
            else:
                self.screen_code_wanted.clear()
                if self.screen_code_overlay is not None:
                    self.screen_code_overlay.hide()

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
        self.lockdown.release("disconnected")
        if not hasattr(self, "view"):
            self.connect_button.setEnabled(True)
            self.resume_button.setEnabled(True)
            self.sign_in_button.setEnabled(True)

    def closeEvent(self, event):
        if self.live_worker and self.live_worker.is_alive():
            answer = QMessageBox.question(self, "Exit Phone-Proctor?", "Exiting disconnects your exam and stops live sharing. You may need your invigilator to reconnect.")
            if answer != QMessageBox.StandardButton.Yes:
                event.ignore()
                return
        self.cancel.set()
        self.lockdown.release("app_exit")
        if self.prechecks_panel is not None:
            self.prechecks_panel.stop_polling()
        self.screen_code_wanted.clear()
        if self.screen_code_overlay is not None:
            self.screen_code_overlay.close()
        if self.microphone_capture is not None:
            self.microphone_capture.stop()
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
