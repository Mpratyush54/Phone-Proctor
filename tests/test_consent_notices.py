"""Laptop consent notices must match the server's published notice file (#104).

The server stores the SHA-256 of the exact text the candidate saw and refuses any text it did
not publish, so the laptop's strings and the current notice file (server/consent/notices.v2.json,
#107) may never drift.
"""
import ast
import hashlib
import json
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
NOTICES = json.loads((ROOT / "server" / "consent" / "notices.v2.json").read_text("utf-8"))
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
    for notice_id in ("CAMERA_CONSENT_NOTICE", "SCREEN_CONSENT_NOTICE", "MICROPHONE_CONSENT_NOTICE"):
        assert notice(c[notice_id])["device"] == "laptop"


def test_notice_file_shape():
    ids = [n["id"] for n in NOTICES["notices"]]
    assert len(ids) == len(set(ids))
    assert {"phone.snapshot.v1", "phone.live_video.v2", "laptop.camera.v2", "laptop.microphone.v2"} <= set(ids)
    for n in NOTICES["notices"]:
        assert n["text"][NOTICES["default_locale"]].strip()
        assert n["capabilities"]


def test_laptop_notices_state_what_is_recorded_and_the_old_texts_stay_as_published():
    """#115: the v1 microphone notice promised clips that did not exist. v2 states what is recorded
    and for how long; v1 stays unchanged so the records made under it can still be verified."""
    c = client_constants()
    assert c["CAMERA_CONSENT_NOTICE"] == "laptop.camera.v2" and c["MICROPHONE_CONSENT_NOTICE"] == "laptop.microphone.v2"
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
