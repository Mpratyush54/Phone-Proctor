"""Laptop consent notices must match the server's published notice file (#104).

The server stores the SHA-256 of the exact text the candidate saw and refuses any text it did
not publish, so the laptop's strings and the current notice file (server/consent/notices.v4.json,
#107, #123, phone lockdown mode) may never drift.
"""
import ast
import hashlib
import json
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
NOTICES = json.loads((ROOT / "server" / "consent" / "notices.v4.json").read_text("utf-8"))
V1 = json.loads((ROOT / "server" / "consent" / "notices.v1.json").read_text("utf-8"))


def _string_value(node: ast.AST, known: dict[str, str]):
    """A string literal, a name of a string defined above, or `a + b` of those."""
    if isinstance(node, ast.BinOp) and isinstance(node.op, ast.Add):
        left, right = _string_value(node.left, known), _string_value(node.right, known)
        return left + right if isinstance(left, str) and isinstance(right, str) else None
    if isinstance(node, ast.Name):
        return known.get(node.id)
    try:
        value = ast.literal_eval(node)
    except ValueError:
        return None
    return value if isinstance(value, str) else None


def client_constants() -> dict[str, str]:
    """String constants of agent/desktop_client.py, read without importing Qt."""
    tree = ast.parse((ROOT / "agent" / "desktop_client.py").read_text("utf-8"))
    out: dict[str, str] = {}
    for node in tree.body:
        if isinstance(node, ast.Assign) and len(node.targets) == 1 and isinstance(node.targets[0], ast.Name):
            value = _string_value(node.value, out)
            if isinstance(value, str):
                out[node.targets[0].id] = value
    return out


def notice(notice_id: str) -> dict:
    return next(n for n in NOTICES["notices"] if n["id"] == notice_id)


def test_laptop_notice_texts_match_the_published_file():
    c = client_constants()
    assert notice(c["CAMERA_CONSENT_NOTICE"])["text"]["en"] == c["CAMERA_CONSENT_TEXT"]
    # Shown as the checkbox sentence with the details right below it.
    assert c["CAMERA_CONSENT_TEXT"] == c["CAMERA_CONSENT_AGREEMENT"] + " " + c["CAMERA_CONSENT_DETAILS"]
    assert notice(c["SCREEN_CONSENT_NOTICE"])["text"]["en"] == c["SCREEN_CONSENT_TEXT"]
    assert notice(c["MICROPHONE_CONSENT_NOTICE"])["text"]["en"] == c["MICROPHONE_CONSENT_TITLE"] + "\n\n" + c["MICROPHONE_CONSENT_TEXT"]
    assert notice(c["INTEGRITY_CONSENT_NOTICE"])["text"]["en"] == c["INTEGRITY_CONSENT_TEXT"]
    assert c["INTEGRITY_CONSENT_TEXT"] == c["INTEGRITY_CONSENT_AGREEMENT"] + " " + c["INTEGRITY_CONSENT_DETAILS"]
    for notice_id in ("CAMERA_CONSENT_NOTICE", "SCREEN_CONSENT_NOTICE", "MICROPHONE_CONSENT_NOTICE", "INTEGRITY_CONSENT_NOTICE"):
        assert notice(c[notice_id])["device"] == "laptop"
    # Every laptop notice the server publishes is shown and recorded by the laptop app.
    shown = {c[name] for name in ("CAMERA_CONSENT_NOTICE", "SCREEN_CONSENT_NOTICE", "MICROPHONE_CONSENT_NOTICE", "INTEGRITY_CONSENT_NOTICE")}
    assert shown == {n["id"] for n in NOTICES["notices"] if n["device"] == "laptop"}


def test_v3_notices_name_the_face_template_and_the_integrity_data():
    """#123: the biometric template, its re-matching, the baselines and the integrity hints are disclosed."""
    c = client_constants()
    assert c["CAMERA_CONSENT_NOTICE"] == "laptop.camera.v3" and c["INTEGRITY_CONSENT_NOTICE"] == "laptop.integrity.v1"
    for phrase in ("face template", "128 numbers", "every 10 to 20 minutes", "head-pose baseline", "deleted when your exam session ends"):
        assert phrase in c["CAMERA_CONSENT_DETAILS"], phrase
    for phrase in ("displays", "remote-access apps", "virtual machine", "virtual camera", "hidden from screen capture",
                   "Window titles and what is inside windows are not collected", "fingerprint", "never proof of cheating"):
        assert phrase in c["INTEGRITY_CONSENT_DETAILS"], phrase


def test_notice_file_shape():
    ids = [n["id"] for n in NOTICES["notices"]]
    assert len(ids) == len(set(ids))
    assert {"phone.snapshot.v1", "phone.live_video.v3", "phone.sensors.v1", "laptop.camera.v3", "laptop.microphone.v2", "laptop.integrity.v1"} <= set(ids)
    for n in NOTICES["notices"]:
        assert n["text"][NOTICES["default_locale"]].strip()
        assert n["capabilities"]


def test_laptop_notices_state_what_is_recorded_and_the_old_texts_stay_as_published():
    """#115: the v1 microphone notice promised clips that did not exist. v2 states what is recorded
    and for how long; v1 stays unchanged so the records made under it can still be verified."""
    c = client_constants()
    assert c["CAMERA_CONSENT_NOTICE"] == "laptop.camera.v3" and c["MICROPHONE_CONSENT_NOTICE"] == "laptop.microphone.v2"
    for text in (c["CAMERA_CONSENT_TEXT"], c["MICROPHONE_CONSENT_TEXT"]):
        assert "starts at the flag" in text and "Nothing before the flag is recorded" in text
        assert "one year after the exam closes" in text and "90 days" in text
    assert "still photo" in c["CAMERA_CONSENT_TEXT"] and "recorded on video" in c["CAMERA_CONSENT_TEXT"]
    assert "around a moment" not in c["MICROPHONE_CONSENT_TEXT"]
    v1 = {n["id"]: n for n in V1["notices"]}
    assert "short clips around a moment the system flags" in v1["laptop.microphone.v1"]["text"]["en"]
    for notice_id, n in v1.items():
        same = [m for m in NOTICES["notices"] if m["id"] == notice_id]
        assert not same or same[0]["text"] == n["text"], f"{notice_id} kept its id but changed its text"


def test_post_consent_sends_notice_hash_with_the_device_credential(monkeypatch):
    try:
        from agent import desktop_client
    except Exception as error:  # PySide6 / Qt WebEngine unavailable in this runtime
        pytest.skip(f"desktop client unavailable: {error}")
    sent = {}

    class Response:
        status_code = 201

    def post(url, headers=None, json=None, **kwargs):
        sent.update(url=url, headers=headers, json=json, kwargs=kwargs)
        return Response()

    monkeypatch.setattr(desktop_client.requests, "post", post)
    credentials = {"session_id": "s-1", "refresh_token": "r", "device_credential_id": "d"}
    item = desktop_client.consent_item(desktop_client.CAMERA_CONSENT_NOTICE, desktop_client.CAMERA_CONSENT_TEXT, True)
    assert desktop_client.post_consent("https://exam.example.edu", credentials, [item])
    assert sent["url"] == "https://exam.example.edu/api/v1/sessions/s-1/consent"
    assert sent["headers"] == {"Authorization": "Bearer r", "X-Device-Credential-Id": "d"}
    assert sent["json"]["consents"][0]["notice_sha256"] == hashlib.sha256(desktop_client.CAMERA_CONSENT_TEXT.encode()).hexdigest()
    assert sent["kwargs"]["allow_redirects"] is False

    def broken(*_args, **_kwargs):
        raise desktop_client.requests.ConnectionError("offline")

    monkeypatch.setattr(desktop_client.requests, "post", broken)
    assert desktop_client.post_consent("https://exam.example.edu", credentials, [item]) is False


def test_record_consent_retries_then_blocks_with_a_retry_message(monkeypatch):
    """#123: recording consent is required. Network and server errors are retried; when it still
    fails the app gets a clear message to show (it must not continue on a best-effort basis)."""
    try:
        from agent import desktop_client
    except Exception as error:  # PySide6 / Qt WebEngine unavailable in this runtime
        pytest.skip(f"desktop client unavailable: {error}")
    credentials = {"session_id": "s-1", "refresh_token": "r", "device_credential_id": "d"}
    item = desktop_client.consent_item(desktop_client.INTEGRITY_CONSENT_NOTICE, desktop_client.INTEGRITY_CONSENT_TEXT, True)
    calls, waits = [], []

    class Response:
        def __init__(self, status, body=None):
            self.status_code, self._body = status, body or {}

        def json(self):
            return self._body

    replies = iter([None, Response(503), Response(201)])

    def post(url, **kwargs):
        calls.append(url)
        reply = next(replies)
        if reply is None:
            raise desktop_client.requests.ConnectionError("offline")
        return reply

    monkeypatch.setattr(desktop_client.requests, "post", post)
    desktop_client.record_consent("https://exam.example.edu", credentials, [item], wait=waits.append)
    assert len(calls) == 3 and len(waits) == 2, "offline, then a server error, then stored"

    calls.clear()
    monkeypatch.setattr(desktop_client.requests, "post", lambda url, **kwargs: calls.append(url) or Response(503))
    with pytest.raises(desktop_client.ConsentNotRecorded) as failed:
        desktop_client.record_consent("https://exam.example.edu", credentials, [item], wait=lambda _s: None)
    assert str(failed.value) == desktop_client.CONSENT_NOT_SAVED_TEXT
    assert len(calls) == desktop_client.CONSENT_ATTEMPTS
    assert isinstance(failed.value, PermissionError), "the connect flow shows PermissionError messages and stops"

    # A refusal retrying cannot fix stops at once; the guardian rule shows the server's explanation.
    calls.clear()
    guardian = Response(409, {"code": "GUARDIAN_CONSENT_REQUIRED", "error": "This candidate is under 18."})
    monkeypatch.setattr(desktop_client.requests, "post", lambda url, **kwargs: calls.append(url) or guardian)
    with pytest.raises(desktop_client.ConsentNotRecorded) as minor:
        desktop_client.record_consent("https://exam.example.edu", credentials, [item], wait=lambda _s: None)
    assert str(minor.value) == "This candidate is under 18." and len(calls) == 1
