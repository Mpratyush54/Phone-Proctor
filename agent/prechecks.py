"""Pre-exam checks on the laptop (#101, docs/prechecks-contract.md).

After enrollment and consent the candidate sees "Before your exam": the laptop's own steps
(ID and face, looking at dots, reading a sentence aloud) with plain instructions, and the phone's
steps with their live state ("Do this on your phone"). The server decides which steps are
required, records each evidence window with its own clock and alone decides when the exam may
open; this screen only guides the candidate and never opens the exam page by itself.

The laptop is an untrusted camera: while a laptop step runs, its webcam is published to the
exam room so the server-side worker can verify the window. The ID photo is taken from the same
camera frames, kept in memory only and sent once with the step's completion.
"""
from __future__ import annotations

import base64
import threading
import time
from typing import Any, Callable

import requests
from PySide6.QtCore import QObject, QPointF, Qt, QTimer, Signal, Slot
from PySide6.QtGui import QColor, QImage, QPainter, QPixmap
from PySide6.QtWidgets import (QDialog, QFrame, QGridLayout, QHBoxLayout, QLabel, QPushButton, QVBoxLayout, QWidget)

MAX_STILL_BYTES = 300_000
POLL_S = 3.0
LAPTOP_STEPS = ("id_face", "gaze_calibration", "voice_sample")
PHONE_STEPS = ("pair_phone", "room_scan", "desk_sweep", "ear_check", "placement")
MAX_ATTEMPTS = 3
FACE_HOLD_S = 3
VOICE_SECONDS = 4
GAZE_DOT_MS = 1000
VOICE_SENTENCE = "I will do this exam on my own, without notes, other people or other devices."

TITLES = {
    "pair_phone": "Pair your phone",
    "id_face": "Show your ID card and face",
    "room_scan": "Show your room",
    "desk_sweep": "Show your desk",
    "ear_check": "Show your ears",
    "placement": "Place your phone",
    "gaze_calibration": "Look at the dots",
    "voice_sample": "Read a sentence aloud",
    "beacon_sync": "Sound check",
}
STATES = {
    "pending": "Not started",
    "in_progress": "In progress",
    "submitted": "Checking…",
    "passed": "Done",
    "needs_review": "Waiting for your invigilator",
    "failed": "Try again",
}


# ---------------------------------------------------------------- HTTP (device credential)


def _headers(credentials: dict) -> dict[str, str]:
    return {"Authorization": "Bearer " + credentials["refresh_token"], "X-Device-Credential-Id": credentials["device_credential_id"]}


def _url(origin: str, credentials: dict, path: str = "") -> str:
    return origin.rstrip("/") + f"/api/v1/desktop/{credentials['session_id']}/checks" + path


def fetch_checks(origin: str, credentials: dict, cert=None) -> dict[str, Any]:
    """The session's checks. A server without checks (404) has nothing to do: ready."""
    response = requests.get(_url(origin, credentials), headers=_headers(credentials), timeout=(5, 10), allow_redirects=False, cert=cert)
    if response.status_code == 404:
        return {"steps": [], "ready": True}
    if response.status_code != 200:
        raise PermissionError("checks unavailable")
    body = response.json()
    if not isinstance(body.get("steps"), list) or not isinstance(body.get("ready"), bool):
        raise ValueError("checks response is malformed")
    return body


class CheckRefused(Exception):
    def __init__(self, status: int, code: str, message: str) -> None:
        super().__init__(message)
        self.status, self.code = status, code


def _post(origin: str, credentials: dict, path: str, body: dict, cert=None) -> dict[str, Any]:
    response = requests.post(_url(origin, credentials, path), headers=_headers(credentials), json=body,
                             timeout=(5, 20), allow_redirects=False, cert=cert)
    if response.status_code != 200:
        try:
            detail = response.json()
        except ValueError:
            detail = {}
        raise CheckRefused(response.status_code, str(detail.get("code", "")), str(detail.get("error", "The check could not be saved.")))
    return response.json()


def start_check(origin: str, credentials: dict, step: str, cert=None) -> dict[str, Any]:
    return _post(origin, credentials, f"/{step}/start", {}, cert)


def complete_check(origin: str, credentials: dict, step: str, *, still_jpeg: bytes | None = None, cert=None) -> dict[str, Any]:
    body: dict[str, Any] = {"ended_at": int(time.time() * 1000)}  # a hint only: the server keeps its own time
    if still_jpeg is not None:
        body["still_base64"] = base64.b64encode(still_jpeg).decode("ascii")
    return _post(origin, credentials, f"/{step}/complete", body, cert)


def encode_still(frame) -> bytes:
    """A camera frame (BGR) as a JPEG of at most 300 KB."""
    import cv2
    height, width = frame.shape[:2]
    if width > 1280:
        frame = cv2.resize(frame, (1280, round(height * 1280 / width)), interpolation=cv2.INTER_AREA)
    for quality in (88, 80, 70, 60, 50, 40):
        ok, data = cv2.imencode(".jpg", frame, [cv2.IMWRITE_JPEG_QUALITY, quality])
        if ok and len(data) <= MAX_STILL_BYTES:
            return data.tobytes()
    frame = cv2.resize(frame, (frame.shape[1] // 2, frame.shape[0] // 2), interpolation=cv2.INTER_AREA)
    ok, data = cv2.imencode(".jpg", frame, [cv2.IMWRITE_JPEG_QUALITY, 60])
    if not ok or len(data) > MAX_STILL_BYTES:
        raise ValueError("photo could not be made small enough")
    return data.tobytes()


class ChecksClient:
    """The three device calls, bound to one enrollment."""

    def __init__(self, origin: str, credentials: dict, cert=None) -> None:
        self.origin, self.credentials, self.cert = origin, credentials, cert

    def fetch(self) -> dict[str, Any]:
        return fetch_checks(self.origin, self.credentials, self.cert)

    def start(self, step: str) -> dict[str, Any]:
        return start_check(self.origin, self.credentials, step, self.cert)

    def complete(self, step: str, still_jpeg: bytes | None = None) -> dict[str, Any]:
        return complete_check(self.origin, self.credentials, step, still_jpeg=still_jpeg, cert=self.cert)


def to_pixmap(frame, width: int = 480) -> QPixmap | None:
    if frame is None:
        return None
    import cv2
    rgb = cv2.cvtColor(frame, cv2.COLOR_BGR2RGB)
    h, w = rgb.shape[:2]
    image = QImage(rgb.data, w, h, 3 * w, QImage.Format.Format_RGB888).copy()
    return QPixmap.fromImage(image).scaledToWidth(width, Qt.TransformationMode.SmoothTransformation)


# ---------------------------------------------------------------- guided steps


class IdFaceStep(QDialog):
    """Hold the ID card up, take the photo from the live camera frames, then look at the camera for 3 s."""

    def __init__(self, frame_source: Callable[[], Any], parent: QWidget | None = None, hold_s: int = FACE_HOLD_S) -> None:
        super().__init__(parent)
        self.setWindowTitle("Show your ID card and face")
        self.setModal(True)
        self.frame_source = frame_source
        self.hold_s = hold_s
        self.still: bytes | None = None
        layout = QVBoxLayout(self)
        self.instruction = QLabel("Hold your ID card up to the webcam so the photo and name are readable, then select Take photo.")
        self.instruction.setWordWrap(True)
        self.instruction.setAccessibleName("Instruction")
        layout.addWidget(self.instruction)
        self.preview = QLabel("Starting the camera…")
        self.preview.setMinimumSize(480, 360)
        self.preview.setAlignment(Qt.AlignmentFlag.AlignCenter)
        self.preview.setAccessibleName("Camera preview")
        layout.addWidget(self.preview)
        buttons = QHBoxLayout()
        self.take = QPushButton("Take photo")
        self.take.setDefault(True)
        self.take.clicked.connect(self.take_photo)
        self.cancel = QPushButton("Cancel")
        self.cancel.clicked.connect(self.reject)
        buttons.addWidget(self.take)
        buttons.addWidget(self.cancel)
        layout.addLayout(buttons)
        self.timer = QTimer(self)
        self.timer.setInterval(200)
        self.timer.timeout.connect(self.refresh_preview)
        self.timer.start()
        self.remaining = 0
        self.countdown = QTimer(self)
        self.countdown.setInterval(1000)
        self.countdown.timeout.connect(self.tick)

    def refresh_preview(self) -> None:
        try:
            pixmap = to_pixmap(self.frame_source())
        except Exception:
            pixmap = None
        if pixmap is not None:
            self.preview.setPixmap(pixmap)

    @Slot()
    def take_photo(self) -> None:
        frame = None
        try:
            frame = self.frame_source()
        except Exception:
            pass
        if frame is None:
            self.instruction.setText("The camera is not ready yet. Wait a moment, then select Take photo again.")
            return
        try:
            self.still = encode_still(frame)
        except Exception:
            self.instruction.setText("The photo could not be taken. Select Take photo again.")
            return
        self.take.setEnabled(False)
        self.remaining = self.hold_s
        self.instruction.setText(f"Photo taken. Now put the card down and look at the camera for {self.remaining} seconds.")
        self.countdown.start()

    @Slot()
    def tick(self) -> None:
        self.remaining -= 1
        if self.remaining > 0:
            self.instruction.setText(f"Keep looking at the camera: {self.remaining}")
            return
        self.countdown.stop()
        self.timer.stop()
        self.accept()

    def done(self, result: int) -> None:  # noqa: A003 - QDialog API
        self.timer.stop()
        self.countdown.stop()
        super().done(result)


class GazeCalibration(QWidget):
    """Nine dots, one at a time, about one second each, full screen. Space or Enter begins, Esc stops."""

    finished = Signal()
    cancelled = Signal()
    POINTS = [(x, y) for y in (0.1, 0.5, 0.9) for x in (0.1, 0.5, 0.9)]

    def __init__(self, dot_ms: int = GAZE_DOT_MS) -> None:
        super().__init__(None, Qt.WindowType.Window | Qt.WindowType.FramelessWindowHint)
        self.setWindowTitle("Look at the dots")
        self.setAccessibleName("Look at the dots")
        self.setAccessibleDescription("Press Space to begin. Look at each dot until it moves. Press Escape to stop.")
        self.setFocusPolicy(Qt.FocusPolicy.StrongFocus)
        self.index = -1
        self.timer = QTimer(self)
        self.timer.setInterval(dot_ms)
        self.timer.timeout.connect(self.advance)

    @property
    def running(self) -> bool:
        return self.index >= 0

    def begin(self) -> None:
        if self.running:
            return
        self.index = 0
        self.timer.start()
        self.update()

    @Slot()
    def advance(self) -> None:
        self.index += 1
        if self.index >= len(self.POINTS):
            self.timer.stop()
            self.close()
            self.finished.emit()
            return
        self.update()

    def keyPressEvent(self, event) -> None:
        if event.key() == Qt.Key.Key_Escape:
            self.timer.stop()
            self.index = -1
            self.close()
            self.cancelled.emit()
        elif event.key() in (Qt.Key.Key_Space, Qt.Key.Key_Return, Qt.Key.Key_Enter):
            self.begin()
        else:
            super().keyPressEvent(event)

    def paintEvent(self, _event) -> None:
        painter = QPainter(self)
        painter.fillRect(self.rect(), QColor("#101418"))
        painter.setPen(QColor("#ffffff"))
        if not self.running:
            painter.drawText(self.rect(), Qt.AlignmentFlag.AlignCenter,
                             "Look at each dot until it moves.\nPress Space to begin. Press Esc to stop.")
            return
        x, y = self.POINTS[self.index]
        centre = QPointF(self.width() * x, self.height() * y)
        painter.setRenderHint(QPainter.RenderHint.Antialiasing)
        painter.setBrush(QColor("#ffffff"))
        painter.drawEllipse(centre, 14, 14)
        painter.setBrush(QColor("#d14343"))
        painter.drawEllipse(centre, 5, 5)


class VoiceSample(QDialog):
    """Read one sentence aloud: a 4 s window (kept as a window only)."""

    def __init__(self, parent: QWidget | None = None, seconds: int = VOICE_SECONDS) -> None:
        super().__init__(parent)
        self.setWindowTitle("Read a sentence aloud")
        self.setModal(True)
        self.seconds = seconds
        layout = QVBoxLayout(self)
        self.instruction = QLabel("Select Start, then read this sentence aloud in your normal voice:")
        self.instruction.setWordWrap(True)
        layout.addWidget(self.instruction)
        sentence = QLabel(VOICE_SENTENCE)
        sentence.setWordWrap(True)
        sentence.setStyleSheet("font-size: 20px; font-weight: 600; padding: 12px 0")
        layout.addWidget(sentence)
        buttons = QHBoxLayout()
        self.go = QPushButton("Start")
        self.go.setDefault(True)
        self.go.clicked.connect(self.begin)
        cancel = QPushButton("Cancel")
        cancel.clicked.connect(self.reject)
        buttons.addWidget(self.go)
        buttons.addWidget(cancel)
        layout.addLayout(buttons)
        self.remaining = 0
        self.timer = QTimer(self)
        self.timer.setInterval(1000)
        self.timer.timeout.connect(self.tick)

    @Slot()
    def begin(self) -> None:
        self.go.setEnabled(False)
        self.remaining = self.seconds
        self.instruction.setText(f"Read the sentence now: {self.remaining}")
        self.timer.start()

    @Slot()
    def tick(self) -> None:
        self.remaining -= 1
        if self.remaining > 0:
            self.instruction.setText(f"Read the sentence now: {self.remaining}")
            return
        self.timer.stop()
        self.accept()


# ---------------------------------------------------------------- the screen


class _Relay(QObject):
    """Carries results from worker threads to the GUI thread."""
    done = Signal(object, object)


class StepRow(QFrame):
    def __init__(self, step: str, on_phone: bool) -> None:
        super().__init__()
        self.step = step
        self.setObjectName("check-" + step)
        layout = QGridLayout(self)
        layout.setContentsMargins(12, 8, 12, 8)
        self.title = QLabel(TITLES.get(step, step))
        self.title.setStyleSheet("font-weight: 600")
        self.state = QLabel("")
        self.state.setAccessibleName(TITLES.get(step, step) + " status")
        self.detail = QLabel("")
        self.detail.setWordWrap(True)
        self.detail.setStyleSheet("color: #4a5563")
        layout.addWidget(self.title, 0, 0)
        layout.addWidget(self.state, 0, 1, alignment=Qt.AlignmentFlag.AlignRight)
        layout.addWidget(self.detail, 1, 0, 1, 2)
        self.button: QPushButton | None = None
        if not on_phone:
            self.button = QPushButton("Start")
            self.button.setAccessibleName("Start: " + TITLES.get(step, step))
            layout.addWidget(self.button, 0, 2)
        self.on_phone = on_phone
        self.row: dict[str, Any] = {}

    def apply(self, row: dict[str, Any]) -> None:
        self.row = row
        state = str(row.get("state", "pending"))
        label = STATES.get(state, state)
        attempt = int(row.get("attempt") or 1)
        if self.on_phone and state in ("pending", "in_progress"):
            label = "Do this on your phone" if state == "pending" else "In progress on your phone"
        if attempt > 1 and state not in ("passed",):
            label += f" (attempt {attempt} of {MAX_ATTEMPTS})"
        self.state.setText(label)
        message = row.get("message")
        detail = message if isinstance(message, str) and message else str(row.get("instructions") or "")
        self.detail.setText(detail)
        if self.button is not None:
            can_start = state in ("pending", "in_progress") or (state == "failed" and attempt < MAX_ATTEMPTS)
            self.button.setEnabled(can_start)
            self.button.setText("Try again" if state == "failed" else "Continue" if state == "in_progress" else "Start")


class PrechecksPanel(QWidget):
    """'Before your exam': guides the candidate; readiness comes only from the server."""

    ready_changed = Signal(bool)

    def __init__(self, client: Any, frame_source: Callable[[], Any], capture: Callable[..., None],
                 microphone_allowed: Callable[[], bool], parent: QWidget | None = None, poll_s: float = POLL_S) -> None:
        super().__init__(parent)
        self.client = client
        self.frame_source = frame_source
        self.capture = capture
        self.microphone_allowed = microphone_allowed
        self.ready: bool | None = None
        self.busy = False
        self.steps: dict[str, dict[str, Any]] = {}
        self.relay = _Relay(self)
        self.relay.done.connect(self._deliver)
        self.dialog: QWidget | None = None
        layout = QVBoxLayout(self)
        layout.setContentsMargins(32, 24, 32, 24)
        layout.setSpacing(10)
        title = QLabel("Before your exam")
        title.setStyleSheet("font-size: 24px; font-weight: 650")
        title.setAccessibleName("Before your exam")
        layout.addWidget(title)
        intro = QLabel("Do these checks before your invigilator starts the exam. Your exam opens when every check has passed.")
        intro.setWordWrap(True)
        layout.addWidget(intro)
        self.laptop_heading = QLabel("On this laptop")
        self.laptop_heading.setStyleSheet("font-size: 16px; font-weight: 650; margin-top: 8px")
        layout.addWidget(self.laptop_heading)
        self.laptop_box = QVBoxLayout()
        layout.addLayout(self.laptop_box)
        self.phone_heading = QLabel("On your phone")
        self.phone_heading.setStyleSheet("font-size: 16px; font-weight: 650; margin-top: 8px")
        layout.addWidget(self.phone_heading)
        self.phone_box = QVBoxLayout()
        layout.addLayout(self.phone_box)
        self.notice = QLabel("")
        self.notice.setWordWrap(True)
        self.notice.setAccessibleName("Message")
        self.notice.setStyleSheet("color: #8a3b00")
        layout.addWidget(self.notice)
        self.status = QLabel("Loading your checks…")
        self.status.setWordWrap(True)
        self.status.setAccessibleName("Checks status")
        layout.addWidget(self.status)
        layout.addStretch()
        self.rows: dict[str, StepRow] = {}
        self.timer = QTimer(self)
        self.timer.setInterval(int(poll_s * 1000))
        self.timer.timeout.connect(self.refresh)

    # ---- plumbing

    def _run(self, work: Callable[[], Any], then: Callable[[Any, BaseException | None], None]) -> None:
        def body():
            try:
                result, error = work(), None
            except BaseException as failure:  # delivered to the GUI thread
                result, error = None, failure
            self.relay.done.emit(then, (result, error))
        threading.Thread(target=body, daemon=True).start()

    @Slot(object, object)
    def _deliver(self, then, payload) -> None:
        result, error = payload
        then(result, error)

    def start_polling(self) -> None:
        self.refresh()
        self.timer.start()

    def stop_polling(self) -> None:
        self.timer.stop()

    @Slot()
    def refresh(self) -> None:
        self._run(self.client.fetch, self._loaded)

    def _loaded(self, body, error) -> None:
        if error is not None or not isinstance(body, dict):
            self.status.setText("Your checks could not be loaded. Check your network; this screen keeps trying.")
            return
        self.apply(body)

    # ---- view

    def visible_steps(self, body: dict[str, Any]) -> list[dict[str, Any]]:
        rows = []
        for row in body.get("steps", []):
            if not isinstance(row, dict) or not row.get("required") or row.get("step") == "beacon_sync":
                continue
            rows.append(row)
        return rows

    def apply(self, body: dict[str, Any]) -> None:
        rows = self.visible_steps(body)
        self.steps = {row["step"]: row for row in rows}
        wanted = [row["step"] for row in rows]
        for step in list(self.rows):
            if step not in wanted:
                self.rows.pop(step).deleteLater()
        for row in rows:
            step = row["step"]
            if step not in self.rows:
                widget = StepRow(step, row.get("performed_on") == "phone")
                if widget.button is not None:
                    widget.button.clicked.connect(lambda _checked=False, s=step: self.begin(s))
                (self.phone_box if widget.on_phone else self.laptop_box).addWidget(widget)
                self.rows[step] = widget
            self.rows[step].apply(row)
            if step == "voice_sample" and not self.microphone_allowed():
                self.rows[step].detail.setText("Allow the microphone first (Review microphone), then read a sentence aloud.")
                if self.rows[step].button is not None:
                    self.rows[step].button.setEnabled(False)
        self.laptop_heading.setVisible(any(not r.on_phone for r in self.rows.values()))
        self.phone_heading.setVisible(any(r.on_phone for r in self.rows.values()))
        if self.busy:
            for widget in self.rows.values():
                if widget.button is not None:
                    widget.button.setEnabled(False)
        ready = body.get("ready") is True
        if ready:
            self.status.setText("All checks are done. Your exam opens when your invigilator starts it.")
        elif any(r.get("state") == "needs_review" for r in rows):
            self.status.setText("An invigilator is looking at one of your checks. You can do the others meanwhile.")
        else:
            self.status.setText("Your exam opens when every check has passed.")
        if ready != self.ready:
            self.ready = ready
            self.ready_changed.emit(ready)

    # ---- laptop steps

    def begin(self, step: str) -> None:
        if self.busy:
            return
        self.busy = True
        for widget in self.rows.values():
            if widget.button is not None:
                widget.button.setEnabled(False)
        if step in ("id_face", "gaze_calibration"):
            # The webcam is published while the step runs, so the worker sees the evidence window.
            self.capture(True)
        elif step == "voice_sample":
            # The microphone is published while the candidate reads aloud, so the worker hears it.
            self.capture(True, True)

        def started(_result, error):
            if error is not None:
                self._finish(step, error)
                return
            self.notice.setText("")
            if step == "id_face":
                dialog = IdFaceStep(self.frame_source, self)
                dialog.finished.connect(lambda result: self._complete(step, dialog.still) if result == QDialog.DialogCode.Accepted
                                        else self._finish(step, None, cancelled=True))
                self.dialog = dialog
                dialog.open()
            elif step == "gaze_calibration":
                gaze = GazeCalibration()
                gaze.finished.connect(lambda: self._complete(step, None))
                gaze.cancelled.connect(lambda: self._finish(step, None, cancelled=True))
                self.dialog = gaze
                gaze.showFullScreen()
                gaze.setFocus()
            elif step == "voice_sample":
                voice = VoiceSample(self)
                voice.finished.connect(lambda result: self._complete(step, None) if result == QDialog.DialogCode.Accepted
                                       else self._finish(step, None, cancelled=True))
                self.dialog = voice
                voice.open()
            else:
                self._finish(step, None, cancelled=True)
        self._run(lambda: self.client.start(step), started)

    def _complete(self, step: str, still: bytes | None) -> None:
        self.notice.setText("Saving…")
        self._run(lambda: self.client.complete(step, still), lambda _result, error: self._finish(step, error))

    def _finish(self, step: str, error: BaseException | None, cancelled: bool = False) -> None:
        if step in ("id_face", "gaze_calibration", "voice_sample"):
            self.capture(False)
        self.busy = False
        self.dialog = None
        if cancelled:
            self.notice.setText("Stopped. Select Continue when you are ready.")
        elif isinstance(error, CheckRefused):
            self.notice.setText(str(error))
        elif error is not None:
            self.notice.setText("The check could not be saved. Check your network and try again.")
        else:
            self.notice.setText("")
        self.refresh()
