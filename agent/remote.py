"""Authenticated camera-only candidate runtime with durable replay and explicit recovery.

Camera access starts inside an authenticated, durably received controller command.
Observations describe face presence; they never assign guilt or a cheating score.
"""
from __future__ import annotations

import asyncio
import base64
import hashlib
import inspect
import json
import logging
import os
import random
import re
import sqlite3
import sys
import threading
import time
import uuid
from collections import deque
from dataclasses import replace
from pathlib import Path
from typing import Any, Callable, TYPE_CHECKING
from urllib.parse import urlparse

from agent.beacon import BeaconPlayer
from agent.consent import Capability, Readiness
from agent.credential_store import CredentialStore
from agent.integrity import IntegrityProbe, unknown_snapshot
from agent.live_publisher import MEDIA_TRANSPORT_LIVEKIT, SOURCE_CAMERA, SOURCE_MICROPHONE, SOURCE_SCREEN, LiveKitPublisher
from agent.product_mode import ProductMode, current_mode
from agent.protocol_client import ConnectionManager
from agent.supervisor import DuplicateCommand, LifecycleState

if TYPE_CHECKING:
    from agent.bootstrap import AgentRuntime

log = logging.getLogger("agent.remote")

RECONNECT_BASE_S = 1.0
RECONNECT_CAP_S = 30.0
# A connection that stayed up this long was healthy; the next outage backs off from scratch.
HEALTHY_CONNECTION_S = 60.0
# Unchanged integrity hints are re-sent this often, so the server can tell a quiet laptop from a silent one.
INTEGRITY_KEEP_ALIVE_S = 60.0
# Server is overloaded (for example its write queue is full): pause and retry on this socket.
RETRYABLE_NACKS = {"UNAVAILABLE", "QUOTA", "RATE_LIMITED"}
# The server already holds this sequence number with other content: resending cannot succeed.
# The event is quarantined locally (kept as evidence) and later events continue.
BATCH_TERMINAL_NACKS = {"EVENT_CONFLICT", "HASH_MISMATCH"}
LIFECYCLE_COMMANDS = {"EXAM_START", "START", "EXAM_PAUSE", "PAUSE", "EXAM_RESUME", "RESUME", "EXAM_END", "END", "KICK"}


def reconnect_delay(failures: int, *, base: float = RECONNECT_BASE_S, cap: float = RECONNECT_CAP_S,
                    rng: random.Random | None = None) -> float:
    """Full-jitter exponential backoff so a fleet does not reconnect in lockstep."""
    exponent = min(max(0, failures - 1), 16)
    return (rng or random).uniform(0, min(cap, base * 2 ** exponent))


def validate_endpoints(api: str, gateway: str) -> None:
    secure = current_mode() is ProductMode.PRODUCT
    for value, protocols in [(api, {"https"} if secure else {"http", "https"}),
                             (gateway, {"wss"} if secure else {"ws", "wss"})]:
        parsed = urlparse(value)
        if parsed.scheme not in protocols or not parsed.hostname or parsed.username or parsed.password or parsed.fragment or parsed.query:
            raise PermissionError("Invalid control-plane endpoint; product mode requires HTTPS and WSS without embedded credentials")
        if not secure and parsed.scheme in {"http", "ws"} and parsed.hostname not in {"127.0.0.1", "localhost", "::1"}:
            raise PermissionError("Plaintext transport is permitted only for loopback development")
    if urlparse(api).path not in {"", "/"}:
        raise ValueError("--api must be an origin without an API path")


# What the candidate reads when a laptop token is refused (#125): plain words, no status codes.
TOKEN_REFUSED_TEXT = "That laptop token isn't valid or was already used. Check it with your invigilator."
EXAM_NOT_OPEN_TEXT = "This exam isn't open for connections right now. Check with your invigilator."
EXAM_ENDED_TEXT = "Your exam has already ended, so this laptop can't connect to it. Check with your invigilator."
TOO_MANY_ATTEMPTS_TEXT = "Too many attempts. Wait a minute, then try again."
SERVICE_TROUBLE_TEXT = "The exam service is having trouble. Try again in a moment, or tell your invigilator."


class EnrollmentRefused(PermissionError):
    """The server refused a laptop token. ``str()`` is the candidate-facing sentence; ``status`` stays for logs."""

    def __init__(self, message: str, status: int):
        super().__init__(message)
        self.status = status


def enrollment_refusal_text(status: int, server_message: str = "") -> str:
    """The candidate-facing sentence for a refused enrollment (server: store.redeemEnrollment)."""
    text = server_message.lower()
    if status == 429:
        return TOO_MANY_ATTEMPTS_TEXT
    if status >= 500:
        return SERVICE_TROUBLE_TEXT
    if status == 409 and ("not open" in text or "closed" in text):
        return EXAM_NOT_OPEN_TEXT
    if status == 409 and ("ended" in text or "active attempt" in text):
        return EXAM_ENDED_TEXT
    return TOKEN_REFUSED_TEXT


def enroll(api: str, token: str, fingerprint: str, *, cert=None) -> dict[str, Any]:
    import requests
    response = requests.post(api.rstrip("/") + "/api/v1/enroll", json={"token": token, "fingerprint": fingerprint, "kind": "laptop"},
                             timeout=(5, 10), allow_redirects=False, cert=cert)
    if response.status_code != 200:
        try:
            body = response.json()
            server_message = str(body.get("error", "")) if isinstance(body, dict) else ""
        except ValueError:
            server_message = ""
        # No credentials are stored on a refusal.
        raise EnrollmentRefused(enrollment_refusal_text(response.status_code, server_message), response.status_code)
    return response.json()


# Sign-in with the User ID and password from the institution (server/src/candidate-login.ts).
SIGN_IN_REFUSED_TEXT = "That User ID or password isn't right. Check them on your sign-in slip and try again."
MISSING_SIGN_IN_TEXT = "Enter your User ID and password, and agree to the camera and integrity notices to continue."
HANDOFF_RE = re.compile(r"^[a-f0-9]{64}$")


class SignInRefused(PermissionError):
    """The server refused a sign-in. ``str()`` is the candidate-facing sentence; ``status`` stays for logs."""

    def __init__(self, message: str, status: int):
        super().__init__(message)
        self.status = status


def sign_in_refusal_text(status: int, code: str = "", server_message: str = "") -> str:
    """The candidate-facing sentence for a refused sign-in. Never says whether a User ID exists."""
    if status == 400:
        return MISSING_SIGN_IN_TEXT
    if status == 401:
        return SIGN_IN_REFUSED_TEXT
    if status == 429:
        # The server words the wait for this User ID ("Wait 30 seconds, then try again.").
        return server_message if server_message.startswith("Too many attempts") else TOO_MANY_ATTEMPTS_TEXT
    if status >= 500:
        return SERVICE_TROUBLE_TEXT
    if status == 409 and code == "NO_OPEN_EXAM" and server_message:
        return server_message
    if status == 409:
        return enrollment_refusal_text(status, server_message) if "not open" in server_message.lower() or "closed" in server_message.lower() else EXAM_ENDED_TEXT
    return SIGN_IN_REFUSED_TEXT


def sign_in(api: str, user_id: str, password: str, *, devices: list[dict[str, Any]] | tuple = (), exam_id: str | None = None,
            cert=None) -> dict[str, Any]:
    """Sign in with User ID and password. Returns the device credential (``refresh_token`` only when the
    laptop was newly enrolled; ``reused`` when a saved credential in ``devices`` was kept) or, with
    several open exams, ``{"choose_exam": [...]}``."""
    import requests
    body: dict[str, Any] = {"user_id": user_id.strip(), "password": password, "fingerprint": str(uuid.uuid4()), "devices": list(devices)[:5]}
    if exam_id:
        body["exam_id"] = exam_id
    response = requests.post(api.rstrip("/") + "/api/v1/candidate/sign-in", json=body, timeout=(5, 20), allow_redirects=False, cert=cert)
    if response.status_code != 200:
        try:
            payload = response.json()
        except ValueError:
            payload = {}
        payload = payload if isinstance(payload, dict) else {}
        # No credentials are stored on a refusal.
        raise SignInRefused(sign_in_refusal_text(response.status_code, str(payload.get("code", "")), str(payload.get("error", ""))),
                            response.status_code)
    return response.json()


def sign_in_folder(api: str, user_id: str, exam_id: str) -> uuid.UUID:
    """The local folder (credentials and journal) for one candidate's exam on this server: stable, so
    signing in again finds the laptop's saved credential."""
    key = " ".join(user_id.split()).lower()
    return uuid.uuid5(uuid.NAMESPACE_URL, f"{api.rstrip('/')}|sign-in|{key}|{exam_id}")


def signed_in_enrollment(api: str, user_id: str, password: str, exam_id: str | None, *, known_exams: list[str],
                         saved: Callable[[str], dict[str, Any] | None], cert=None, request=None) -> dict[str, Any]:
    """Sign in, offering the laptop's saved credentials for this candidate's earlier exams on this server.

    Returns ``{"choose": [...]}`` when the candidate must pick an exam, else ``{"exam", "folder", "record"}``,
    where ``record`` is the new device credential to save (None when the saved one was kept)."""
    request = request or sign_in
    devices = []
    for known in known_exams[:5]:
        record = saved(known)
        if record and all(isinstance(record.get(k), str) and record[k] for k in ("session_id", "device_credential_id", "refresh_token")):
            devices.append({k: record[k] for k in ("session_id", "device_credential_id", "refresh_token")})
    body = request(api, user_id, password, devices=devices, exam_id=exam_id, cert=cert)
    if isinstance(body.get("choose_exam"), list):
        return {"choose": body["choose_exam"]}
    exam = body.get("exam") or {}
    if not isinstance(exam.get("id"), str) or not exam["id"]:
        raise PermissionError("The sign-in response omitted the exam")
    for key in ("session_id", "device_credential_id"):
        if not isinstance(body.get(key), str) or not body[key]:
            raise PermissionError("The sign-in response omitted a required device credential")
    record = None
    if not body.get("reused"):
        if not isinstance(body.get("refresh_token"), str) or not body["refresh_token"]:
            raise PermissionError("The sign-in response omitted a required device credential")
        record = {k: body[k] for k in ("session_id", "device_credential_id", "refresh_token", "family_id") if k in body}
    return {"exam": exam, "folder": str(sign_in_folder(api, user_id, exam["id"])), "record": record}


def fetch_candidate_handoff(api: str, credentials: dict[str, Any], cert=None) -> str | None:
    """A one-time code that signs the embedded exam page in (server: POST /desktop/:id/candidate-handoff).
    None when this laptop was not signed in with a password (laptop token) or the request failed."""
    import requests
    try:
        response = requests.post(api.rstrip("/") + f"/api/v1/desktop/{credentials['session_id']}/candidate-handoff", headers={
            "Authorization": "Bearer " + credentials["refresh_token"],
            "X-Device-Credential-Id": credentials["device_credential_id"],
        }, timeout=(5, 10), allow_redirects=False, cert=cert)
        if response.status_code != 201:
            return None
        handoff = response.json().get("handoff")
    except (OSError, requests.RequestException, ValueError, KeyError, AttributeError):
        return None
    return handoff if isinstance(handoff, str) and HANDOFF_RE.match(handoff) else None


def exam_page_url(api: str, handoff: str | None) -> str:
    """The embedded exam page. A handoff travels only in the fragment: never sent to the server or logged."""
    return api.rstrip("/") + "/candidate" + (f"#handoff={handoff}" if handoff else "")


def load_credentials(runtime: AgentRuntime, api: str, store: CredentialStore,
                     enrollment: Callable[[str, str, str], dict[str, Any]] = enroll) -> dict[str, Any]:
    validate_endpoints(api, runtime.gateway)
    record = store.load()
    if record is None:
        if not runtime.enroll_token:
            raise PermissionError("Sign in with your User ID and password to connect this laptop to your exam for the first time.")
        record = enrollment(api, runtime.enroll_token, str(uuid.uuid4()))
        record.update({"api_origin": api.rstrip("/"), "gateway_url": runtime.gateway})
        for key in ("session_id", "device_credential_id", "refresh_token"):
            if not isinstance(record.get(key), str) or not record[key]:
                raise PermissionError("Enrollment response omitted a required device credential")
        uuid.UUID(record["session_id"])
        uuid.UUID(record["device_credential_id"])
        store.save(record)
        runtime.enroll_token = None
    if record.get("api_origin") != api.rstrip("/") or record.get("gateway_url") != runtime.gateway:
        raise PermissionError("Saved device credentials belong to different endpoints; use a separate data directory for a new enrollment")
    if any(not isinstance(record.get(key), str) or not record[key] for key in ("session_id", "device_credential_id", "refresh_token")):
        raise PermissionError("Saved device credentials are incomplete; operator action is required")
    with sqlite3.connect(runtime.wal.path) as database:
        binding = database.execute("SELECT v FROM wal_meta WHERE k='remote_session_id'").fetchone()
        if binding and binding[0] != record["session_id"]:
            raise PermissionError("The local event journal belongs to another session; use a separate data directory")
        if not binding and database.execute("SELECT count(*) FROM wal_event").fetchone()[0]:
            raise PermissionError("An unbound legacy journal cannot be replayed into this enrollment")
        database.execute("INSERT INTO wal_meta(k,v) VALUES('remote_session_id',?) ON CONFLICT(k) DO UPDATE SET v=excluded.v", (record["session_id"],))
    return record


def open_webcam(cv2, index: int = 0):
    """Open the webcam, or None. On Windows OpenCV's default backend (Media Foundation) fails to open
    some integrated cameras that DirectShow opens fine, so fall back to DirectShow there."""
    camera = cv2.VideoCapture(index)
    if camera.isOpened():
        return camera
    camera.release()
    if os.name == "nt":
        camera = cv2.VideoCapture(index, cv2.CAP_DSHOW)
        if camera.isOpened():
            return camera
        camera.release()
    return None


YUNET_FILE = "face_detection_yunet_2023mar.onnx"
# opencv_zoo commit f12e12798e8314f7c074a6656816c048dcc95b7a (same pin as ai_worker/faces.py).
YUNET_SHA256 = "8f2383e4dd3cfbb4553ea8718107fc0423210dc964f9f4280604804ed2552fa4"


def find_yunet_model() -> Path | None:
    """The pinned YuNet face model: PHONE_PROCTOR_MODEL_DIR, a models folder beside the app, or
    .local/models in this or a parent directory. Only a file matching the pinned SHA-256 is used."""
    candidates: list[Path] = []
    for env in ("PHONE_PROCTOR_MODEL_DIR", "AI_WORKER_MODEL_DIR"):
        if os.environ.get(env):
            candidates.append(Path(os.environ[env]) / YUNET_FILE)
    if getattr(sys, "frozen", False):
        candidates.append(Path(sys.executable).resolve().parent / "models" / YUNET_FILE)
    for parent in Path(__file__).resolve().parents:
        candidates.append(parent / ".local" / "models" / YUNET_FILE)
    for path in candidates:
        try:
            if path.is_file() and hashlib.sha256(path.read_bytes()).hexdigest() == YUNET_SHA256:
                return path
        except OSError:
            continue
    return None


class _HaarDetector:
    method = "haar-face-presence"

    def __init__(self, cv2, classifier):
        self._cv2, self._classifier = cv2, classifier

    def count(self, frame) -> int:
        gray = self._cv2.cvtColor(frame, self._cv2.COLOR_BGR2GRAY)
        return len(self._classifier.detectMultiScale(gray, scaleFactor=1.1, minNeighbors=5))


class _YuNetDetector:
    method = "yunet-face-presence"

    def __init__(self, cv2, model: Path):
        self._detector = cv2.FaceDetectorYN.create(str(model), "", (320, 240), 0.7, 0.3, 5000)
        self._size: tuple[int, int] | None = None

    def count(self, frame) -> int:
        height, width = frame.shape[:2]
        if self._size != (width, height):
            self._detector.setInputSize((width, height))
            self._size = (width, height)
        _, faces = self._detector.detect(frame)
        return 0 if faces is None else len(faces)


def face_detector(cv2):
    """The local face-presence detector, or None. OpenCV 5 (the pinned version) has no Haar
    CascadeClassifier, so YuNet is used when its pinned model is present. Without either the
    camera still runs: local face counts are only a hint, the server-side checks decide."""
    classifier_type = getattr(cv2, "CascadeClassifier", None)
    data = getattr(cv2, "data", None)
    if classifier_type is not None and data is not None:
        classifier = classifier_type(data.haarcascades + "haarcascade_frontalface_default.xml")
        if not classifier.empty():
            return _HaarDetector(cv2, classifier)
    model = find_yunet_model() if hasattr(cv2, "FaceDetectorYN") else None
    if model is not None:
        try:
            return _YuNetDetector(cv2, model)
        except Exception:  # noqa: BLE001 - a broken model must not block the exam camera
            log.warning("YuNet face detector could not load; local face counts are off")
    else:
        log.warning("No local face detector available; local face counts are off")
    return None


class HaarFaceSensor:
    """No camera or OpenCV initialization until start()."""
    def __init__(self) -> None:
        self.camera = None
        self.detector = None
        self.frame = None
        # One camera, two readers (face presence and live media): reads are serialized.
        self._lock = threading.Lock()
        # Opening is slow (about a second on Windows): one opener at a time, and a stop() while
        # it opens bumps the generation so the late camera is released instead of kept.
        self._start_lock = threading.Lock()
        self._generation = 0

    def start(self) -> None:
        with self._start_lock:
            with self._lock:
                if self.camera is not None:
                    return
                generation = self._generation
            import cv2
            detector = face_detector(cv2)
            camera = open_webcam(cv2)
            if camera is None:
                raise RuntimeError("Consented camera is unavailable; observation was blocked")
            camera.set(cv2.CAP_PROP_FRAME_WIDTH, 640)
            camera.set(cv2.CAP_PROP_FRAME_HEIGHT, 480)
            with self._lock:
                if generation != self._generation:
                    camera.release()  # stopped while opening
                    return
                self.detector = detector
                self.camera = camera

    def sample(self) -> dict[str, Any]:
        import cv2
        if self.camera is None:
            raise RuntimeError("Camera is stopped")
        frame = self.read_frame()
        if frame is None:
            raise RuntimeError("Camera frame could not be read")
        observation = {"event_type": "CAMERA_OBSERVATION", "observed_at": time.time(), "method": "none"}
        if self.detector is not None:
            observation["face_count"] = self.detector.count(frame)
            observation["method"] = self.detector.method
        return observation

    def read_frame(self):
        """Read one frame from the already-open camera (None when stopped or unreadable)."""
        import cv2
        with self._lock:
            if self.camera is None:
                return None
            ok, frame = self.camera.read()
            if not ok or frame is None:
                return None
            if frame.shape[1] > 640:
                frame = cv2.resize(frame, (640, max(1, round(frame.shape[0] * 640 / frame.shape[1]))))
            self.frame = frame
            return frame

    def preview(self) -> bytes | None:
        import cv2
        if self.frame is None:
            return None
        ok, jpeg = cv2.imencode(".jpg", self.frame, [cv2.IMWRITE_JPEG_QUALITY, 48])
        return jpeg.tobytes() if ok else None

    def stop(self) -> None:
        with self._lock:
            self._generation += 1
            if self.camera is not None:
                self.camera.release()
                self.camera = None
            self.detector = None
            self.frame = None


def websocket_connector(gateway: str, *, cert=None, headers: dict[str, str] | None = None):
    from websockets.asyncio.client import connect
    class NoRedirectConnect(connect):
        def process_redirect(self, exc):
            return PermissionError("Gateway redirects are denied to protect device credentials")
    settings = {}
    if cert:
        import ssl
        context = ssl.create_default_context()
        context.load_cert_chain(*cert)
        settings["ssl"] = context
    if headers:
        # The device credential in the upgrade request (#127): the gateway authenticates it before
        # accepting the socket, so laptops sharing one NAT address are not held by its cap on
        # sockets still authenticating. The resume message repeats the same credential.
        settings["additional_headers"] = headers
    return NoRedirectConnect(gateway, proxy=None, open_timeout=10, ping_interval=5, ping_timeout=5,
                             close_timeout=5, max_size=256 * 1024, max_queue=16, **settings)


def wire_event(row: dict[str, Any]) -> dict[str, Any]:
    payload = json.loads(row["payload_json"])
    payload.setdefault("event_type", row["event_type"])
    digest = hashlib.sha256(json.dumps(payload, sort_keys=True, separators=(",", ":")).encode()).hexdigest()
    return {"v": 1, "type": "event", "seq_no": row["seq_no"], "batch_id": row["batch_id"], "payload_hash": digest, "payload": payload}


class WorkspacePresence:
    """Track foreground losses even if the candidate returns between agent checks."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._present = False
        self._revision = 0
        self._confirmed = 0

    def update(self, present: bool) -> None:
        with self._lock:
            if self._present and not present:
                self._revision += 1
            self._present = present

    def snapshot(self) -> tuple[bool, int]:
        with self._lock:
            return self._present, self._revision

    def interrupt(self) -> None:
        with self._lock:
            self._revision += 1

    def confirm(self, revision: int) -> None:
        with self._lock:
            self._confirmed = max(self._confirmed, revision)

    def ready(self) -> bool:
        with self._lock:
            return self._present and self._confirmed == self._revision


class RemoteAgent:
    def __init__(self, runtime: AgentRuntime, credentials: dict[str, Any], *,
                 sensor_factory: Callable[[], Any] = HaarFaceSensor, connector: Callable = websocket_connector,
                 sample_interval: float = 1.0, desktop: bool = False,
                 screen_capture: Callable[[bool], bytes | None] | None = None,
                 single_display: Callable[[], bool] | None = None,
                 workspace: WorkspacePresence | None = None,
                 workspace_updated: Callable[[], None] | None = None,
                 sharing_changed: Callable[[bool], None] | None = None,
                 warning_display: Callable[[str], float | None] | None = None,
                 integrity_probe: IntegrityProbe | None = None,
                 media_token: Callable[[], dict[str, Any]] | None = None,
                 media_publisher_factory: Callable[..., Any] = LiveKitPublisher,
                 microphone: Callable[[], bytes | None] | None = None,
                 microphone_available: Callable[[], bool] | None = None,
                 microphone_consent: Callable[[], None] | None = None,
                 microphone_stop: Callable[[], None] | None = None,
                 beacon_fetch: Callable[[], dict[str, Any]] | None = None,
                 beacon_sink: Any = None,
                 integrity_consent: bool | None = None) -> None:
        self.runtime = runtime
        self.credentials = credentials
        self.sensor = sensor_factory()
        self.connector = connector
        self.interval = max(0.05, sample_interval)
        self.desktop = desktop
        self.screen_capture = screen_capture
        self.single_display = single_display or (lambda: True)
        self.workspace = workspace
        self.workspace_updated = workspace_updated or (lambda: None)
        self.screen_capture_failed = False
        self.sharing_changed = sharing_changed or (lambda _active: None)
        self.screen_ready = screen_capture is not None
        self.stopped = asyncio.Event()
        self.connected = False
        self.runtime.supervisor.on_start = self.sensor.start
        self.runtime.supervisor.on_stop = self.sensor.stop
        self.runtime.supervisor.workspace_ready = workspace.ready if workspace else None
        self.runtime.supervisor.warning_display = warning_display or getattr(runtime.shell, "show_warning", None)
        self._connected_at = 0.0
        self.manager = ConnectionManager(runtime.gateway, credentials, runtime.wal)
        self._face_condition: str | None = None
        self._condition_since = 0.0
        self._condition_reported = False
        self._highest_sent = 0
        self._receipts_sent: dict[str, dict[str, Any]] = {}
        self.integrity_probe = integrity_probe or IntegrityProbe()
        # Client-side gate (#123): no integrity probe without the candidate's laptop.integrity answer.
        # The server refuses hints without a granted record too. Fail closed when not told.
        self.integrity_consent = (os.environ.get("PHONE_PROCTOR_CONSENT_INTEGRITY", "0") == "1"
                                  if integrity_consent is None else integrity_consent is True)
        self._integrity_last: dict | None = None
        self._integrity_next = 0.0
        # #127: this process saw its connection drop while the exam was running and healthy. The next
        # DEGRADED status tells the server it may resume the candidate itself once the journal is
        # replayed. Never set after a restart (a new process), cleared by any controller command.
        self._resume_after_reconnect = False
        self._integrity_sent_at = 0.0
        self._integrity_task: asyncio.Task | None = None
        self._integrity_generation = 0
        self._integrity_active = False
        # Live media over LiveKit, when the exam policy selects it (media_transport: "livekit").
        self.media_token = media_token
        self.media_publisher_factory = media_publisher_factory
        self.microphone = microphone
        self.microphone_enabled = False
        # Windows exam lockdown (agent/lockdown_windows.py): the exam policy's `lockdown` and the
        # assistive technology it allows, from the gateway's resumed message. Off until the server says.
        self.lockdown_enabled = False
        self.lockdown_assistive: tuple[str, ...] = ()
        self.microphone_available = microphone_available or (lambda: True)
        # Asks the candidate (GUI) for microphone consent when the policy requests audio;
        # the answer arrives through set_microphone_consent on the agent's loop.
        self.microphone_consent = microphone_consent
        # Closes the capture device (thread-safe); called the moment audio is no longer allowed.
        self.microphone_stop = microphone_stop
        self.microphone_asked = False
        self.media_transport: str | None = None
        self.media_publisher: Any = None
        self._media_task: asyncio.Task | None = None
        self._media_stop: asyncio.Event | None = None
        # Audio beacon (#97): plays server-scheduled chirps while the exam is active.
        self.beacon_fetch = beacon_fetch
        self.beacon_sink = beacon_sink
        self.beacon_player: BeaconPlayer | None = None
        self._beacon_task: asyncio.Task | None = None
        self._beacon_stop: asyncio.Event | None = None
        # A laptop pre-exam check is running (#101): the webcam (id_face, gaze_calibration) or the
        # microphone (voice_sample) is open and published so the server-side worker can judge it.
        self.check_capture = False
        self.check_camera = False
        self.check_microphone = False
        self._check_lock = threading.Lock()

    def microphone_ready(self) -> bool:
        """Live microphone: policy asks for it over LiveKit, the candidate consented and a device exists."""
        return (self.microphone_enabled and self.media_transport == MEDIA_TRANSPORT_LIVEKIT and self.microphone is not None
                and self.runtime.supervisor.consent.granted(Capability.MICROPHONE) and self.microphone_available())

    def set_microphone_consent(self, granted: bool) -> None:
        """The candidate's answer to the microphone consent prompt. Call on the agent's event loop."""
        supervisor = self.runtime.supervisor
        if supervisor.consent.granted(Capability.MICROPHONE) == granted:
            return
        supervisor.consent = replace(supervisor.consent, microphone=granted)
        if not granted:
            # Stop hearing the room now; the publisher unpublishes the track on its next pass
            # and the gated reader below never reopens the device without consent.
            self._stop_microphone()
        try:
            self.runtime.wal.append("CONSENT_CHANGED", {"event_type": "CONSENT_CHANGED", "capability": "microphone",
                                                       "granted": granted, "observed_at": time.time()}, priority="high")
        except Exception:
            log.warning("Could not journal the microphone consent change")

    def _stop_microphone(self) -> None:
        if self.microphone_stop is None:
            return
        try:
            self.microphone_stop()
        except Exception:
            log.warning("Microphone capture did not stop cleanly")

    def _read_microphone(self) -> bytes | None:
        """Microphone audio only while consent, policy and the active exam all allow it (checked per read)."""
        if self.microphone is None or not (self.microphone_ready() and self.media_active()):
            return None
        if self.checking() and not self.check_microphone:
            return None
        return self.microphone()

    def poll_integrity(self, now: float) -> None:
        """Schedule independently of sensors, screen policy, and readiness gates.

        Only a completed background result touches the WAL. A slow native probe
        cannot hold up commands, heartbeats, or the GUI, or spawn extra workers.
        """
        active = self.integrity_consent and self.runtime.supervisor.desired_lifecycle_state is LifecycleState.IN_EXAM
        if active != self._integrity_active:
            self._integrity_active = active
            self._integrity_generation += 1
            self._integrity_last = None
            self._integrity_next = 0.0
        if self._integrity_task is not None and self._integrity_task.done():
            generation, hints = self._integrity_task.result()
            self._integrity_task = None
            if active and generation == self._integrity_generation:
                changed = [field for field in hints if self._integrity_last is None or hints[field] != self._integrity_last.get(field)]
                # Unchanged hints are re-sent every minute: the server notes a stream that stops (#115).
                keep_alive = self._integrity_last is not None and now - self._integrity_sent_at >= INTEGRITY_KEEP_ALIVE_S
                if changed or keep_alive:
                    try:
                        self.runtime.wal.append("INTEGRITY_HINT", {"event_type": "INTEGRITY_HINT", "capability": "workspace",
                                                                 "hints": hints, "changed": changed, "observed_at": time.time()})
                    except Exception:
                        # An optional hint must not interrupt exam control when
                        # the local journal is temporarily unavailable/full.
                        log.warning("Integrity hint could not be journaled")
                    else:
                        self._integrity_last = hints
                        self._integrity_sent_at = now
        if active and self._integrity_task is None and now >= self._integrity_next:
            self._integrity_next = now + 15.0
            self._integrity_task = asyncio.create_task(self._sample_integrity(self._integrity_generation))

    async def _sample_integrity(self, generation: int) -> tuple[int, dict]:
        try:
            hints = await asyncio.to_thread(self.integrity_probe.snapshot)
        except Exception as error:
            hints = unknown_snapshot(f"probe: {type(error).__name__}")
        return generation, hints

    def status(self, workspace_present: bool | None = None) -> dict[str, Any]:
        supervisor = self.runtime.supervisor
        decision = supervisor.consent_decision
        allowed = ["camera"] if decision and decision.may_start(Capability.CAMERA) and supervisor.consent.granted(Capability.CAMERA) else []
        if decision and decision.may_start(Capability.SCREEN) and self.screen_ready:
            allowed.append("screen")
        if allowed and self.microphone_ready():
            allowed.append("microphone")
        if self.workspace and not (self.workspace.snapshot()[0] if workspace_present is None else workspace_present):
            allowed.clear()
        state = supervisor.observed_lifecycle_state.value
        if supervisor.desired_lifecycle_state is LifecycleState.IN_EXAM and not supervisor.may_start_ai():
            state = "BLOCKED" if state == "BLOCKED" else "DEGRADED"
        payload: dict[str, Any] = {"observed_lifecycle_state": state, "allowed_capabilities": allowed,
                                   "observation_mode": "desktop-v1" if self.desktop else "camera-face-presence"}
        if (state == "DEGRADED" and self._resume_after_reconnect and "camera" in allowed and not supervisor.camera_retry
                and supervisor.desired_lifecycle_state is LifecycleState.IN_EXAM):
            # Only the connection was lost: the server may resume once it holds the whole journal.
            payload["resume_ready"] = True
            payload["wal_through"] = self.runtime.wal.highest_seq()
        return {"v": 1, "type": "agent-status", "payload": payload}

    def _connect(self):
        """Open the gateway socket, with the device credential in the upgrade when the connector takes headers."""
        try:
            takes_headers = "headers" in inspect.signature(self.connector).parameters
        except (TypeError, ValueError):
            takes_headers = False
        if not takes_headers:
            return self.connector(self.runtime.gateway)
        return self.connector(self.runtime.gateway, headers={
            "x-session-id": str(self.credentials["session_id"]),
            "x-device-credential-id": str(self.credentials["device_credential_id"]),
            "authorization": f"Bearer {self.credentials.get('refresh_token')}"})

    def reconnect_resolved(self) -> None:
        """A controller command decided the session's state: the reconnect claim is over."""
        self._resume_after_reconnect = False

    def media_active(self) -> bool:
        supervisor = self.runtime.supervisor
        if self.connected and self.checking():
            return True
        return (self.connected and supervisor.desired_lifecycle_state is LifecycleState.IN_EXAM
                and supervisor.may_start_ai() and self.workspace_ready())

    def checking(self) -> bool:
        """A laptop pre-exam check window is open, before (or outside) the running exam."""
        state = self.runtime.supervisor.desired_lifecycle_state
        return self.check_capture and state not in (LifecycleState.IN_EXAM, LifecycleState.ENDED, LifecycleState.BLOCKED)

    def set_check_capture(self, active: bool, microphone: bool = False) -> None:
        """Open the consented webcam (or, for the voice sample, the consented microphone) for a laptop
        pre-exam check, published so the server-side worker sees the evidence window, and close it
        again afterwards unless the exam runs.

        Called from a thread per request (opening a device blocks): requests are serialized, so a
        quick cancel waits for the open it cancels and then closes the device."""
        with self._check_lock:
            self._set_check_capture(active, microphone)

    def _set_check_capture(self, active: bool, microphone: bool) -> None:
        if active:
            if microphone:
                if not self.microphone_ready():
                    return
                self.check_microphone = True
            else:
                if not self.runtime.supervisor.consent.granted(Capability.CAMERA):
                    return
                self.check_camera = True
                self.sensor.start()
            self.check_capture = True
            return
        camera, mic = self.check_camera, self.check_microphone
        self.check_capture = self.check_camera = self.check_microphone = False
        if self.runtime.supervisor.desired_lifecycle_state is LifecycleState.IN_EXAM:
            return
        if camera or not mic:
            self.sensor.stop()
        if mic:
            # The publisher unpublishes the track on its next pass; release the device now.
            self._stop_microphone()

    def media_sources(self) -> set[str]:
        """Sources the candidate consented to and this laptop can currently provide."""
        if self.checking():
            # Pre-exam checks publish only what the running step needs: the webcam, or the microphone
            # for the voice sample.
            sources = set()
            if self.check_camera and self.runtime.supervisor.consent.granted(Capability.CAMERA):
                sources.add(SOURCE_CAMERA)
            if self.check_microphone and self.microphone_ready():
                sources.add(SOURCE_MICROPHONE)
            return sources
        allowed = set(self.status()["payload"]["allowed_capabilities"])
        sources = set()
        if "camera" in allowed:
            sources.add(SOURCE_CAMERA)
        if "screen" in allowed and self.screen_capture is not None:
            sources.add(SOURCE_SCREEN)
        if "microphone" in allowed:
            sources.add(SOURCE_MICROPHONE)
        return sources

    def _media_unavailable(self, capability: str, reason: str) -> None:
        self.runtime.wal.append("OBSERVATION_UNAVAILABLE", {"event_type": "OBSERVATION_UNAVAILABLE", "capability": capability,
                                                           "transport": MEDIA_TRANSPORT_LIVEKIT, "reason": reason,
                                                           "observed_at": time.time()}, priority="high")

    def start_media(self, transport: str | None) -> None:
        """Start the LiveKit publisher for this connection; the legacy preview path stays available."""
        if transport != MEDIA_TRANSPORT_LIVEKIT or self.media_token is None or self._media_task is not None:
            return
        read_frame = getattr(self.sensor, "read_frame", None)
        camera = read_frame if callable(read_frame) else (lambda: getattr(self.sensor, "frame", None))
        screen = (lambda: self.screen_capture(True) if self.screen_ready else None) if self.screen_capture else None
        self.media_publisher = self.media_publisher_factory(
            token=self.media_token, should_publish=self.media_active, allowed=self.media_sources,
            report_unavailable=self._media_unavailable, camera_frame=camera, screen_frame=screen,
            microphone=self._read_microphone if self.microphone is not None else None, microphone_stop=self._stop_microphone)
        self._media_stop = asyncio.Event()
        self._media_task = asyncio.create_task(self.media_publisher.run(self._media_stop))

    def beacon_active(self) -> bool:
        supervisor = self.runtime.supervisor
        return (self.connected and supervisor.desired_lifecycle_state is LifecycleState.IN_EXAM
                and supervisor.may_start_ai() and self.workspace_ready())

    def _beacon_report(self, event: dict[str, Any]) -> None:
        self.runtime.wal.append(event["event_type"], event, priority="normal" if event["event_type"] == "BEACON_PLAYED" else "high")

    def start_beacon(self, enabled: bool) -> None:
        if not enabled or self.beacon_fetch is None or self._beacon_task is not None:
            return
        self.beacon_player = BeaconPlayer(fetch=self.beacon_fetch, sink=self.beacon_sink, active=self.beacon_active, report=self._beacon_report)
        self._beacon_stop = asyncio.Event()
        self._beacon_task = asyncio.create_task(self.beacon_player.run(self._beacon_stop))

    async def stop_beacon(self) -> None:
        task, self._beacon_task = self._beacon_task, None
        if task is None:
            return
        if self._beacon_stop is not None:
            self._beacon_stop.set()
        try:
            await asyncio.wait_for(task, 3)
        except asyncio.TimeoutError:
            pass
        except Exception as error:
            log.warning("Beacon stopped with %s", type(error).__name__)

    async def stop_media(self) -> None:
        task, self._media_task = self._media_task, None
        if task is None:
            return
        if self._media_stop is not None:
            self._media_stop.set()
        try:
            await asyncio.wait_for(task, 6)
        except asyncio.TimeoutError:
            pass
        except Exception as error:
            log.warning("Live media stopped with %s", type(error).__name__)

    def screen_operational(self) -> bool:
        return self.screen_capture is not None and not self.screen_capture_failed and self.single_display()

    def workspace_ready(self) -> bool:
        return self.workspace is None or self.workspace.ready()

    async def run(self, *, max_connections: int | None = None) -> None:
        connections = 0
        failures = 0
        try:
            while not self.stopped.is_set():
                connections += 1
                failures += 1
                try:
                    async with self._connect() as websocket:
                        await self.connection(websocket)
                        if self.runtime.supervisor.desired_lifecycle_state is LifecycleState.ENDED:
                            return
                except PermissionError:
                    raise
                except asyncio.CancelledError:
                    raise
                except Exception as error:
                    # Deliberately avoid logging credentials, URLs with secrets, or payloads.
                    log.warning("Connection unavailable (%s); camera stopped; awaiting reconnect", type(error).__name__)
                finally:
                    if self.connected and time.monotonic() - self._connected_at >= HEALTHY_CONNECTION_S:
                        failures = 1
                    if self.connected and self.runtime.supervisor.desired_lifecycle_state is LifecycleState.IN_EXAM:
                        # Replayed on reconnect so reviewers see the interruption in the timeline.
                        # A full or unwritable journal must not skip the cleanup below or end reconnection;
                        # the server records its own DISCONNECTED event regardless.
                        try:
                            self.runtime.wal.append("OBSERVATION_UNAVAILABLE", {"event_type": "OBSERVATION_UNAVAILABLE", "capability": "connection",
                                                                              "observed_at": time.time()}, priority="high")
                        except Exception as error:
                            log.warning("Could not journal the connection interruption (%s)", type(error).__name__)
                    if self.connected and self.workspace and self.runtime.supervisor.desired_lifecycle_state is not LifecycleState.ENDED:
                        self.workspace.interrupt()
                        self.workspace_updated()
                    if self.connected:
                        supervisor = self.runtime.supervisor
                        self._resume_after_reconnect = (supervisor.desired_lifecycle_state is LifecycleState.IN_EXAM
                                                        and supervisor.may_start_ai()) or (
                            self._resume_after_reconnect and supervisor.desired_lifecycle_state is LifecycleState.IN_EXAM
                            and supervisor.observed_lifecycle_state is LifecycleState.DEGRADED)
                    self.connected = False
                    await self.stop_media()
                    await self.stop_beacon()
                    self.sharing_changed(False)
                    await asyncio.to_thread(self.runtime.supervisor.suspend_observation)
                    self.runtime.shell.set_lifecycle(self.runtime.supervisor.observed_lifecycle_state)
                if max_connections is not None and connections >= max_connections:
                    return
                try:
                    await asyncio.wait_for(self.stopped.wait(), reconnect_delay(failures))
                except asyncio.TimeoutError:
                    pass
        finally:
            self.sensor.stop()

    async def connection(self, websocket) -> None:
        status_revisions: deque[int | None] = deque()

        async def send(message: dict[str, Any], *, workspace_revision: int | None = None) -> None:
            if message["type"] == "agent-status":
                status_revisions.append(workspace_revision)
            await websocket.send(json.dumps(message, separators=(",", ":")))
        async def handshake(expected: str) -> dict[str, Any]:
            message = json.loads(await asyncio.wait_for(websocket.recv(), 10))
            if message.get("type") == "nack":
                raise PermissionError("Gateway rejected device authentication")
            if message.get("v") != 1 or message.get("type") != expected:
                raise PermissionError("Unexpected gateway authentication response")
            return message
        await send(self.manager.hello_payload())
        await handshake("hello-ok")
        await send(self.manager.resume_payload(self.runtime.wal.acked_through()))
        resumed = await handshake("resumed")
        server_state = resumed.get("payload", {})
        if server_state.get("session_id") != self.credentials["session_id"]:
            raise PermissionError("Gateway resumed a different session")
        self.connected = True
        self._connected_at = time.monotonic()
        self.manager.connection_generation = server_state.get("connection_generation", 0)
        # A fresh agent joining an exam already under way takes the server's state (it would
        # otherwise claim READY, which the gateway refuses mid-exam).
        self.runtime.supervisor.adopt_server_exam(server_state.get("desired_lifecycle_state"), server_state.get("control_generation"))
        policy = [cap for cap in (Capability.CAMERA, Capability.SCREEN) if server_state.get(cap.value + "_enabled") is True]
        self.runtime.supervisor.apply_consent(policy)
        self.microphone_enabled = server_state.get("microphone_enabled") is True
        self.lockdown_enabled = server_state.get("lockdown_enabled") is True
        assistive = server_state.get("lockdown_assistive")
        self.lockdown_assistive = tuple(name for name in assistive if isinstance(name, str)) if isinstance(assistive, list) else ()
        self.media_transport = server_state.get("media_transport")
        if (self.microphone_enabled and self.media_transport == MEDIA_TRANSPORT_LIVEKIT and self.microphone_consent is not None
                and not self.microphone_asked and not self.runtime.supervisor.consent.granted(Capability.MICROPHONE)):
            self.microphone_asked = True
            self.microphone_consent()
        self.start_media(self.media_transport)
        self.start_beacon(server_state.get("audio_beacon_enabled") is True)
        requires_screen = Capability.SCREEN in policy and self.desktop
        self.runtime.supervisor.display_ready = self.screen_operational if requires_screen else None
        self.screen_ready = self.screen_operational()
        # Pre-exam readiness and recovery are explicit, never a free-form active-state claim.
        workspace = self.workspace.snapshot() if self.workspace else (True, 0)
        status = self.status(workspace[0])
        local_state = status["payload"]["observed_lifecycle_state"]
        if server_state.get("desired_lifecycle_state") != "ENDED" and (local_state in {"READY", "DEGRADED", "BLOCKED"}
                                                                       or local_state == server_state.get("observed_lifecycle_state") == "PAUSED"):
            await send(status, workspace_revision=workspace[1])
        next_flush = next_heartbeat = time.monotonic()
        next_sample = time.monotonic() + self.interval
        # The server reports what it already holds durably: acks for a previous socket may have
        # been lost with it. Acknowledge those locally so they are not replayed (and acked later).
        held = server_state.get("acked_through")
        if type(held) is int and held > 0:
            await asyncio.to_thread(self.runtime.wal.ack_through, min(held, self.runtime.wal.highest_seq()))
        self._highest_sent = self.runtime.wal.acked_through()
        self._receipts_sent.clear()
        self._face_condition = None
        next_summary = 0.0
        sent: set[int] = set()
        terminal_deadline: float | None = None
        kinds: list[str] = []
        preview_mode = "room"
        demand_until = next_preview = 0.0
        sharing = False
        overloaded = 0
        resend_receipts = False
        microphone_ready = self.microphone_ready()
        while not self.stopped.is_set():
            now = time.monotonic()
            supervisor = self.runtime.supervisor
            self.poll_integrity(now)
            current_workspace = self.workspace.snapshot() if self.workspace else workspace
            if current_workspace != workspace:
                present, revision = current_workspace
                if revision != workspace[1] and supervisor.may_start_ai():
                    await asyncio.to_thread(supervisor.suspend_observation)
                    self.runtime.wal.append("OBSERVATION_UNAVAILABLE", {"capability": "workspace", "observed_at": time.time()}, priority="high")
                workspace = current_workspace
                status = self.status(present)
                if status["payload"]["observed_lifecycle_state"] in {"READY", "PAUSED", "DEGRADED", "BLOCKED"}:
                    await send(status, workspace_revision=revision)
            screen_ready = self.screen_operational()
            if requires_screen and screen_ready != self.screen_ready:
                self.screen_ready = screen_ready
                if not screen_ready and supervisor.may_start_ai():
                    await asyncio.to_thread(supervisor.suspend_observation)
                    self.runtime.wal.append("OBSERVATION_UNAVAILABLE", {"capability": "screen", "observed_at": time.time()}, priority="high")
                status = self.status()
                if status["payload"]["observed_lifecycle_state"] in {"READY", "PAUSED", "DEGRADED", "BLOCKED"}:
                    await send(status)
            if self.microphone_ready() != microphone_ready:
                # Consent given or withdrawn, or the device appeared or vanished: readiness changes.
                microphone_ready = self.microphone_ready()
                status = self.status()
                if status["payload"]["observed_lifecycle_state"] in {"READY", "PAUSED", "DEGRADED", "BLOCKED"}:
                    await send(status)
            if now >= next_heartbeat:
                await send(self.manager.heartbeat_payload())
                next_heartbeat = now + 5
            if now >= next_flush:
                if resend_receipts:
                    resend_receipts = False
                    for receipt in list(self._receipts_sent.values()):
                        await send(receipt)
                for row in self.runtime.wal.pending(limit=20):
                    if row["seq_no"] in sent:
                        continue
                    await send(wire_event(row))
                    sent.add(row["seq_no"])
                    self._highest_sent = max(self._highest_sent, row["seq_no"])
                    if len(sent) >= 20:
                        break
                next_flush = now + 1
            if supervisor.may_start_ai() and self.workspace_ready() and now >= next_sample:
                try:
                    observation = await asyncio.to_thread(self.sensor.sample)
                    if now >= next_summary:
                        self.runtime.wal.append("CAMERA_OBSERVATION", observation)
                        next_summary = now + 60
                    faces = observation.get("face_count")
                    condition = "FACE_ABSENT" if faces == 0 else "MULTIPLE_FACES" if isinstance(faces, int) and faces > 1 else None
                    if condition != self._face_condition:
                        self._face_condition = condition
                        self._condition_since = now
                        self._condition_reported = False
                    duration = now - self._condition_since
                    if condition and not self._condition_reported and duration >= 5:
                        self.runtime.wal.append(condition, {"event_type": condition, "duration_s": round(duration, 1), "observed_at": time.time()}, priority="high")
                        self._condition_reported = True
                except Exception:
                    await asyncio.to_thread(self.runtime.supervisor.suspend_observation)
                    self.runtime.wal.append("OBSERVATION_UNAVAILABLE", {"event_type": "OBSERVATION_UNAVAILABLE", "capability": "camera", "observed_at": time.time()}, priority="high")
                    await send(self.status())
                next_sample = now + self.interval
            active = supervisor.may_start_ai() and self.workspace_ready() and demand_until > now and bool(kinds)
            if active != sharing:
                sharing = active
                self.sharing_changed(sharing)
            if active and now >= next_preview:
                next_preview = now + (1.2 if preview_mode == "detail" else 6.0)
                if "screen" in kinds and self.screen_capture and self.screen_ready:
                    try:
                        frame = await asyncio.to_thread(self.screen_capture, preview_mode == "detail")
                        if not self.workspace_ready():
                            continue
                        if not frame:
                            raise RuntimeError("Display unavailable")
                    except Exception:
                        self.screen_capture_failed = True
                        self.screen_ready = False
                        self.runtime.wal.append("OBSERVATION_UNAVAILABLE", {"capability": "screen", "observed_at": time.time()}, priority="high")
                        await asyncio.to_thread(self.runtime.supervisor.suspend_observation)
                        await send(self.status())
                        continue
                    if len(frame) <= 60_000:
                        await send({"v": 1, "type": "live-frame", "payload": {"kind": "screen", "data": base64.b64encode(frame).decode()}})
                if "camera" in kinds and (preview := getattr(self.sensor, "preview", None)):
                    frame = await asyncio.to_thread(preview)
                    if self.workspace_ready() and frame and len(frame) <= 60_000:
                        await send({"v": 1, "type": "live-frame", "payload": {"kind": "camera", "data": base64.b64encode(frame).decode()}})
            if self.runtime.supervisor.desired_lifecycle_state is LifecycleState.ENDED:
                terminal_deadline = terminal_deadline or now + 15
                if not self._receipts_sent and not self.runtime.wal.pending(limit=1) or now >= terminal_deadline:
                    return
            try:
                message = json.loads(await asyncio.wait_for(websocket.recv(), 0.2))
            except asyncio.TimeoutError:
                continue
            if not isinstance(message, dict) or message.get("v") != 1:
                raise PermissionError("Gateway sent an unsupported protocol message")
            kind = message.get("type")
            if kind == "live-demand" and self.desktop:
                allowed = self.status()["payload"]["allowed_capabilities"]
                demand = message.get("payload", {})
                requested = [value for value in ("camera", "screen") if value in demand.get("kinds", []) and value in allowed]
                mode = "detail" if demand.get("mode") == "detail" else "room"
                if requested and (not kinds or mode != preview_mode):
                    next_preview = time.monotonic() + (0.1 if mode == "detail" else random.random() * 4.0)
                kinds = requested
                preview_mode = mode
                demand_until = time.monotonic() + 3.5
            elif kind == "ack":
                ack = message.get("payload", {}).get("acked_through")
                # An ack may run ahead of this socket's sends (events the server got on an earlier
                # one), but never past the journal: such an ack belongs to another event stream.
                if type(ack) is not int or ack < 0 or ack > self.runtime.wal.highest_seq():
                    raise PermissionError("Gateway acknowledgment is outside the sent event range")
                await asyncio.to_thread(self.runtime.wal.ack_through, ack)
                sent = {seq for seq in sent if seq > ack}
                overloaded = 0
            elif kind == "nack":
                payload = message.get("payload", {})
                seq = payload.get("seq_no")
                if payload.get("code") in BATCH_TERMINAL_NACKS and payload.get("scope") == "batch" and type(seq) is int and seq in sent:
                    # Keep the event as local evidence, marked rejected; never resend it or reconnect over it.
                    await asyncio.to_thread(self.runtime.wal.reject, seq, str(payload["code"]))
                    sent.discard(seq)
                    log.warning("Gateway refused event %s (%s); quarantined locally", seq, payload["code"])
                    continue
                if payload.get("terminal") or payload.get("code") in {"AUTH_DENIED", "SCHEMA_REJECT"}:
                    raise PermissionError("Gateway rejected data; local evidence was retained for operator review")
                if payload.get("code") in RETRYABLE_NACKS and not status_revisions:
                    # Keep the connection; replay unacknowledged events and receipts after a pause.
                    overloaded += 1
                    hint = payload.get("retry_after_s")
                    delay = float(hint) if isinstance(hint, (int, float)) and 0 < hint <= 60 else reconnect_delay(overloaded, cap=10.0)
                    sent.clear()
                    resend_receipts = bool(self._receipts_sent)
                    next_flush = time.monotonic() + delay
                    continue
                raise ConnectionError("Gateway could not save data; reconnect will replay the local journal")
            elif kind == "command":
                command = message.get("payload", {})
                if command.get("session_id") != self.credentials["session_id"]:
                    raise PermissionError("Controller command belongs to another session")
                try:
                    if type(command.get("control_generation")) is not int:
                        raise PermissionError("Controller command is missing its control generation")
                    result = await asyncio.to_thread(self.runtime.supervisor.handle_command, command)
                    if command.get("type") in LIFECYCLE_COMMANDS:
                        self.reconnect_resolved()
                except DuplicateCommand as duplicate:
                    result = duplicate.prior
                observed = result.get("state", result.get("observed", self.runtime.supervisor.observed_lifecycle_state.value))
                receipt = {"v": 1, "type": "command-result", "payload": {"command_id": command.get("command_id"), "ok": result.get("ok") is True,
                           "observed_lifecycle_state": observed, "error": result.get("error")}}
                if result.get("displayed_at") is not None:
                    receipt["payload"]["displayed_at"] = result["displayed_at"]
                self._receipts_sent[str(command.get("command_id"))] = receipt
                await send(receipt)
                self.runtime.shell.set_lifecycle(self.runtime.supervisor.observed_lifecycle_state)
                if not self.runtime.supervisor.may_start_ai():
                    self._face_condition = None
                    next_summary = 0.0
                status = self.status()
                if status["payload"]["observed_lifecycle_state"] in {"DEGRADED", "BLOCKED"}:
                    await send(status)
            elif kind == "command-result-ok":
                self._receipts_sent.pop(str(message.get("payload", {}).get("command_id")), None)
            elif kind == "agent-status-ok":
                if status_revisions:
                    revision = status_revisions.popleft()
                    if self.workspace and revision is not None:
                        self.workspace.confirm(revision)
                        self.workspace_updated()
            elif kind != "heartbeat-ok":
                raise PermissionError("Gateway sent an unknown message type")


def run_remote(runtime: AgentRuntime, api: str) -> None:
    try:
        store = CredentialStore(runtime.wal.path.parent.parent / "credentials.json")
        credentials = load_credentials(runtime, api, store)
        agent = RemoteAgent(runtime, credentials)
        asyncio.run(agent.run())
    except KeyboardInterrupt:
        pass
    finally:
        runtime.close()
