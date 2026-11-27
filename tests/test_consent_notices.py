"""Laptop consent notices must match the server's published notice file (#104).

The server stores the SHA-256 of the exact text the candidate saw and refuses any text it did
not publish, so the laptop's strings and server/consent/notices.v1.json may never drift.
"""
import ast
import hashlib
import json
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
NOTICES = json.loads((ROOT / "server" / "consent" / "notices.v1.json").read_text("utf-8"))


def client_constants() -> dict[str, str]:
    """String constants of agent/desktop_client.py, read without importing Qt."""
    tree = ast.parse((ROOT / "agent" / "desktop_client.py").read_text("utf-8"))
    out = {}
    for node in tree.body:
        if isinstance(node, ast.Assign) and len(node.targets) == 1 and isinstance(node.targets[0], ast.Name):
            try:
                value = ast.literal_eval(node.value)
            except ValueError:
                continue
            if isinstance(value, str):
                out[node.targets[0].id] = value
    return out


def notice(notice_id: str) -> dict:
    return next(n for n in NOTICES["notices"] if n["id"] == notice_id)


def test_laptop_notice_texts_match_the_published_file():
    c = client_constants()
    assert notice(c["CAMERA_CONSENT_NOTICE"])["text"]["en"] == c["CAMERA_CONSENT_TEXT"]
    assert notice(c["SCREEN_CONSENT_NOTICE"])["text"]["en"] == c["SCREEN_CONSENT_TEXT"]
    assert notice(c["MICROPHONE_CONSENT_NOTICE"])["text"]["en"] == c["MICROPHONE_CONSENT_TITLE"] + "\n\n" + c["MICROPHONE_CONSENT_TEXT"]
    for notice_id in ("CAMERA_CONSENT_NOTICE", "SCREEN_CONSENT_NOTICE", "MICROPHONE_CONSENT_NOTICE"):
        assert notice(c[notice_id])["device"] == "laptop"


def test_notice_file_shape():
    ids = [n["id"] for n in NOTICES["notices"]]
    assert len(ids) == len(set(ids))
    assert {"phone.snapshot.v1", "phone.live_video.v1"} <= set(ids)
    for n in NOTICES["notices"]:
        assert n["text"][NOTICES["default_locale"]].strip()
        assert n["capabilities"]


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
