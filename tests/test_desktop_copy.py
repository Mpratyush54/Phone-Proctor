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
