"""The laptop app's connect screen uses the console's terms (#120, admin/DESIGN.md "Wording")."""
import ast
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SOURCE = (ROOT / "agent" / "desktop_client.py").read_text("utf-8")


def constants() -> dict[str, str]:
    """Module-level string constants, read without importing Qt."""
    out = {}
    for node in ast.parse(SOURCE).body:
        if isinstance(node, ast.Assign) and len(node.targets) == 1 and isinstance(node.targets[0], ast.Name):
            try:
                value = ast.literal_eval(node.value)
            except ValueError:
                continue
            if isinstance(value, str):
                out[node.targets[0].id] = value
    return out


def test_connect_screen_says_laptop_token_and_reconnect_to_my_exam():
    c = constants()
    assert c["TOKEN_LABEL"] == "Laptop token"
    assert "laptop token" in c["CONNECT_EXPLANATION"]
    assert "laptop token" in c["MISSING_TOKEN_TEXT"]
    assert c["RECONNECT_LABEL"] == "Reconnect to my exam"


def test_no_developer_terms_reach_the_candidate():
    c = constants()
    assert "hostname" not in c["ADDRESS_MISMATCH_TEXT"].lower()
    assert "gateway" not in c["ADDRESS_MISMATCH_TEXT"].lower()
    for literal in ("enrollment token", "last enrollment", "same institution hostname"):
        assert literal not in SOURCE, literal


def test_refused_laptop_tokens_read_as_plain_sentences():
    """#125: no status codes or "Enrollment was denied"; the right advice for each refusal."""
    from agent.remote import (EXAM_ENDED_TEXT, EXAM_NOT_OPEN_TEXT, SERVICE_TROUBLE_TEXT, TOKEN_REFUSED_TEXT, TOO_MANY_ATTEMPTS_TEXT,
                              enrollment_refusal_text)
    assert TOKEN_REFUSED_TEXT == "That laptop token isn't valid or was already used. Check it with your invigilator."
    assert enrollment_refusal_text(400) == TOKEN_REFUSED_TEXT
    assert enrollment_refusal_text(401, "The enrollment code is invalid or expired.") == TOKEN_REFUSED_TEXT
    assert enrollment_refusal_text(409, "The enrollment code was already used.") == TOKEN_REFUSED_TEXT
    assert enrollment_refusal_text(409, "Enrollment for this exam is not open.") == EXAM_NOT_OPEN_TEXT
    assert enrollment_refusal_text(409, "ended enrollment cannot be resumed") == EXAM_ENDED_TEXT
    assert enrollment_refusal_text(429) == TOO_MANY_ATTEMPTS_TEXT
    assert enrollment_refusal_text(503) == SERVICE_TROUBLE_TEXT
    for status in (400, 401, 403, 404, 409, 429, 500, 503):
        text = enrollment_refusal_text(status)
        assert "HTTP" not in text and str(status) not in text and "denied" not in text.lower()


def test_enroll_raises_the_plain_sentence_and_stores_nothing(monkeypatch):
    import requests
    from agent.remote import EnrollmentRefused, TOKEN_REFUSED_TEXT, enroll

    class Response:
        status_code = 409
        def json(self): return {"code": "CONFLICT", "error": "The enrollment code was already used."}

    monkeypatch.setattr(requests, "post", lambda *a, **k: Response())
    try:
        enroll("http://127.0.0.1:1", "abc", "fp")
    except EnrollmentRefused as error:
        assert str(error) == TOKEN_REFUSED_TEXT
        assert error.status == 409
        assert isinstance(error, PermissionError), "callers that catch PermissionError still show it"
    else:
        raise AssertionError("expected a refusal")


def test_token_field_has_a_real_label_a_show_toggle_and_is_kept_on_failure():
    c = constants()
    assert c["SHOW_TOKEN_LABEL"] == "Show" and c["HIDE_TOKEN_LABEL"] == "Hide"
    assert "setBuddy(self.token)" in SOURCE, "a visible label tied to the field"
    assert "setPlaceholderText(TOKEN_LABEL)" not in SOURCE, "the label is not only a placeholder"
    assert "self.token.clear()" not in SOURCE, "the typed token is kept when connecting fails"
