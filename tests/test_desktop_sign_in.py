"""Candidate sign-in on the laptop: User ID and password instead of a laptop token and a candidate code."""
import argparse
import os
import subprocess
import sys
import uuid

import pytest


class Response:
    def __init__(self, status, body):
        self.status_code = status
        self._body = body

    def json(self):
        if isinstance(self._body, Exception):
            raise self._body
        return self._body


def test_sign_in_posts_the_typed_details_and_returns_the_server_answer(monkeypatch):
    import requests
    from agent.remote import sign_in
    seen = {}

    def post(url, json, timeout, allow_redirects, cert):
        seen.update(url=url, json=json, cert=cert, redirects=allow_redirects)
        return Response(200, {"session_id": "s", "device_credential_id": "d", "refresh_token": "r", "exam": {"id": "e"}})

    monkeypatch.setattr(requests, "post", post)
    saved = [{"session_id": "s", "device_credential_id": "d", "refresh_token": "r"}]
    body = sign_in("https://exam.example.edu/", " S1001 ", "k7qm-3xhp", devices=saved, exam_id="e", cert=("c", "k"))
    assert body["exam"]["id"] == "e"
    assert seen["url"] == "https://exam.example.edu/api/v1/candidate/sign-in"
    assert seen["json"]["user_id"] == "S1001"
    assert seen["json"]["password"] == "k7qm-3xhp", "the server normalizes the password"
    assert seen["json"]["devices"] == saved and seen["json"]["exam_id"] == "e"
    assert seen["cert"] == ("c", "k") and seen["redirects"] is False


@pytest.mark.parametrize("status,body,expected", [
    (401, {"code": "AUTH_DENIED", "error": "The User ID or password is incorrect."}, "SIGN_IN_REFUSED_TEXT"),
    (401, ValueError("not json"), "SIGN_IN_REFUSED_TEXT"),
    (400, {"code": "VALIDATION", "error": "Enter your User ID."}, "MISSING_SIGN_IN_TEXT"),
    (429, {"code": "QUOTA", "error": "Too many attempts for this User ID. Wait 30 seconds, then try again."}, "Too many attempts for this User ID. Wait 30 seconds, then try again."),
    (409, {"code": "NO_OPEN_EXAM", "error": "There is no exam open for you right now. Check the time of your exam, or ask your invigilator."},
     "There is no exam open for you right now. Check the time of your exam, or ask your invigilator."),
    (409, {"code": "CONFLICT", "error": "ended enrollment cannot be resumed"}, "EXAM_ENDED_TEXT"),
    (503, {"code": "OVERLOADED", "error": "busy"}, "SERVICE_TROUBLE_TEXT"),
])
def test_refused_sign_ins_read_as_plain_sentences(monkeypatch, status, body, expected):
    import requests
    from agent import remote
    monkeypatch.setattr(requests, "post", lambda *a, **k: Response(status, body))
    with pytest.raises(remote.SignInRefused) as refused:
        remote.sign_in("https://exam.example.edu", "S1001", "x")
    assert str(refused.value) == getattr(remote, expected, expected)
    assert refused.value.status == status
    assert "laptop token" not in str(refused.value).lower() and "candidate code" not in str(refused.value).lower()


def test_the_handoff_is_fetched_with_the_device_credential_and_missing_for_a_token_laptop(monkeypatch):
    import requests
    from agent.remote import fetch_candidate_handoff
    calls = []

    def post(url, headers, timeout, allow_redirects, cert):
        calls.append((url, headers))
        return answers.pop(0)

    monkeypatch.setattr(requests, "post", post)
    credentials = {"session_id": "s1", "device_credential_id": "d1", "refresh_token": "r1"}
    answers = [Response(201, {"handoff": "a" * 64, "expires_at": "x"})]
    assert fetch_candidate_handoff("https://exam.example.edu", credentials) == "a" * 64
    assert calls[0][0] == "https://exam.example.edu/api/v1/desktop/s1/candidate-handoff"
    assert calls[0][1] == {"Authorization": "Bearer r1", "X-Device-Credential-Id": "d1"}
    answers = [Response(403, {"code": "SIGN_IN_REQUIRED"})]
    assert fetch_candidate_handoff("https://exam.example.edu", credentials) is None
    answers = [Response(201, {"handoff": "not hex"})]
    assert fetch_candidate_handoff("https://exam.example.edu", credentials) is None


def test_each_signed_in_exam_has_its_own_local_folder():
    from agent.remote import sign_in_folder
    one = sign_in_folder("https://exam.example.edu", " S1001 ", "exam-1")
    assert isinstance(one, uuid.UUID)
    assert one == sign_in_folder("https://exam.example.edu/", "s1001", "exam-1"), "the same candidate and exam"
    assert one != sign_in_folder("https://exam.example.edu", "s1001", "exam-2")
    assert one != sign_in_folder("https://exam.example.edu", "s1002", "exam-1")
    assert one != sign_in_folder("https://other.example.edu", "s1001", "exam-1")


def test_signing_in_offers_the_saved_laptop_credential_and_keeps_it_when_reused():
    from agent.remote import signed_in_enrollment
    saved = {"exam-1": {"session_id": "s1", "device_credential_id": "d1", "refresh_token": "r1", "api_origin": "x", "gateway_url": "y"}}
    seen = {}

    def request(api, user_id, password, *, devices, exam_id, cert):
        seen.update(devices=devices, exam_id=exam_id)
        return {"exam": {"id": "exam-1", "title": "Physics"}, "session_id": "s1", "device_credential_id": "d1", "reused": True}

    result = signed_in_enrollment("https://exam.example.edu", "S1001", "pw", None, known_exams=["exam-1", "exam-9"],
                                  saved=saved.get, request=request)
    assert seen["devices"] == [{"session_id": "s1", "device_credential_id": "d1", "refresh_token": "r1"}], "only the secret parts are sent"
    assert result["record"] is None, "a reused credential is already saved"
    assert result["exam"]["id"] == "exam-1"

    def fresh(api, user_id, password, *, devices, exam_id, cert):
        return {"exam": {"id": "exam-2", "title": "Maths"}, "session_id": "s2", "device_credential_id": "d2", "refresh_token": "r2", "family_id": "f", "reused": False}

    result = signed_in_enrollment("https://exam.example.edu", "S1001", "pw", "exam-2", known_exams=[], saved=saved.get, request=fresh)
    assert result["record"] == {"session_id": "s2", "device_credential_id": "d2", "refresh_token": "r2", "family_id": "f"}
    assert result["folder"] == str(__import__("agent.remote", fromlist=["x"]).sign_in_folder("https://exam.example.edu", "S1001", "exam-2"))

    def choose(api, user_id, password, *, devices, exam_id, cert):
        return {"choose_exam": [{"exam_id": "a", "title": "A", "code": "A1"}, {"exam_id": "b", "title": "B", "code": "B1"}]}

    assert signed_in_enrollment("https://exam.example.edu", "S1001", "pw", None, known_exams=[], saved=saved.get, request=choose) == \
        {"choose": [{"exam_id": "a", "title": "A", "code": "A1"}, {"exam_id": "b", "title": "B", "code": "B1"}]}


def test_the_exam_page_address_carries_the_handoff_only_in_the_fragment():
    from agent.remote import exam_page_url
    assert exam_page_url("https://exam.example.edu", None) == "https://exam.example.edu/candidate"
    assert exam_page_url("https://exam.example.edu", "a" * 64) == "https://exam.example.edu/candidate#handoff=" + "a" * 64


# --- the sign-in screen (real offscreen Qt) ---------------------------------------------------

@pytest.fixture(scope="module")
def qt():
    environment = {**os.environ, "QT_QPA_PLATFORM": "offscreen"}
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
        values = {}
        def __init__(self, *_): pass
        def value(self, key, *_): return self.values.get(key)
        def setValue(self, key, value): self.values[key] = value

    monkeypatch.setattr(desktop, "QSettings", Settings)
    window = desktop.DesktopWindow(argparse.Namespace(api="http://localhost", development=True, cert_dir=None))
    window.show()
    application.processEvents()
    yield window
    window.close()
    window.deleteLater()
    application.processEvents()


def test_the_first_screen_asks_for_user_id_and_password_with_the_laptop_token_under_other_ways(qt, window):
    desktop, application = qt
    for field, text in ((window.user_id, desktop.USER_ID_LABEL), (window.password, desktop.PASSWORD_LABEL)):
        labels = [label for label in window.findChildren(desktop.QLabel) if label.buddy() is field]
        assert labels and labels[0].text() == text
    assert desktop.USER_ID_LABEL == "User ID" and desktop.PASSWORD_LABEL == "Password"
    assert window.password.echoMode() == desktop.QLineEdit.EchoMode.Password
    window.password_toggle.setChecked(True)
    assert window.password.echoMode() == desktop.QLineEdit.EchoMode.Normal
    window.password_toggle.setChecked(False)
    assert window.sign_in_button.text() == "Sign in"
    # The laptop token is still there, but only under Other ways to connect.
    assert window.other_ways.text() == "Other ways to connect"
    assert not window.token.isVisible() and not window.connect_button.isVisible()
    window.other_ways.setChecked(True)
    application.processEvents()
    assert window.token.isVisible() and window.connect_button.isVisible()
    assert "candidate code" not in desktop.SIGN_IN_EXPLANATION.lower() and "laptop token" not in desktop.SIGN_IN_EXPLANATION.lower()


def test_sign_in_needs_both_fields_and_the_notices_and_keeps_what_was_typed_after_a_refusal(qt, window, monkeypatch):
    desktop, application = qt
    from agent.remote import SIGN_IN_REFUSED_TEXT
    started = []
    monkeypatch.setattr(window, "run_agent", lambda *a, **k: (started.append((a, k)), window.problem.emit(SIGN_IN_REFUSED_TEXT), window.finished.emit()))
    window.camera.setChecked(True)
    window.integrity.setChecked(True)
    window.user_id.setText("S1001")
    window.sign_in()
    assert window.notice.text() == desktop.MISSING_SIGN_IN_TEXT and not started
    window.password.setText("k7qm 3xhp")
    window.camera.setChecked(False)
    window.sign_in()
    assert window.notice.text() == desktop.MISSING_SIGN_IN_TEXT and not started, "the notices are still required"
    window.camera.setChecked(True)
    window.sign_in()
    window.live_worker.join(5)
    application.processEvents()
    (args, kwargs), = started
    assert kwargs["sign_in"] == {"user_id": "S1001", "password": "k7qm 3xhp", "exam_id": None}
    assert args[0] == "", "no laptop token"
    assert window.notice.text() == SIGN_IN_REFUSED_TEXT
    assert window.user_id.text() == "S1001" and window.password.text() == "k7qm 3xhp"
    assert window.sign_in_button.isEnabled()


def test_with_several_open_exams_the_candidate_chooses_one_and_signs_in_to_it(qt, window, monkeypatch):
    desktop, application = qt
    runs = []
    monkeypatch.setattr(window, "run_agent", lambda *a, **k: (runs.append(k.get("sign_in")), window.finished.emit()))
    window.camera.setChecked(True)
    window.integrity.setChecked(True)
    window.user_id.setText("S1001")
    window.password.setText("K7QM-3XHP")
    options = [{"exam_id": "a", "title": "Maths", "code": "M1"}, {"exam_id": "b", "title": "Physics", "code": "P1"}]
    monkeypatch.setattr(window, "ask_exam_choice", lambda choices: choices[1]["exam_id"])
    window.exam_choice_needed.emit(options)
    application.processEvents()
    if window.live_worker:
        window.live_worker.join(5)
    application.processEvents()
    assert runs == [{"user_id": "S1001", "password": "K7QM-3XHP", "exam_id": "b"}]
    # Cancelling the choice signs in to nothing.
    monkeypatch.setattr(window, "ask_exam_choice", lambda choices: None)
    window.exam_choice_needed.emit(options)
    application.processEvents()
    assert len(runs) == 1
    assert window.notice.text() == desktop.CHOOSE_EXAM_TEXT


def test_the_page_asking_to_sign_in_again_reaches_the_app(qt):
    desktop, application = qt
    owner = desktop.QWidget()
    profile = desktop.QWebEngineProfile(owner)
    page = desktop.CandidatePage(profile, owner, "http://localhost")
    seen = []
    page.sign_in_again.connect(lambda: seen.append(True))
    page.javaScriptConsoleMessage(None, desktop.SIGN_IN_AGAIN_PREFIX, 1, "")
    assert seen == [True]
    assert desktop.SIGN_IN_AGAIN_PREFIX == "__PHONE_PROCTOR_SIGN_IN_AGAIN__"
    # The page may only navigate to /candidate, with or without the handoff fragment.
    assert page.acceptNavigationRequest(desktop.QUrl("http://localhost/candidate#handoff=" + "a" * 64), None, True)
    assert not page.acceptNavigationRequest(desktop.QUrl("http://localhost/elsewhere#handoff=x"), None, True)
    page.deleteLater()
    application.sendPostedEvents(None, desktop.QEvent.Type.DeferredDelete)
    owner.deleteLater()
