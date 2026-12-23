"""Packaging guardrails without starting Qt, a camera, or a native build."""
import importlib.util
from pathlib import Path
import plistlib

import pytest

SPEC = importlib.util.spec_from_file_location("desktop_build", Path(__file__).resolve().parents[1] / "tools" / "build-desktop.py")
desktop_build = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(desktop_build)


@pytest.mark.parametrize("api,gateway", [
    ("http://127.0.0.1:8080", "ws://127.0.0.1:8081/agent"),
    ("http://[::1]:8080", "ws://[::1]:8081/agent"),
])
def test_development_build_accepts_only_valid_local_transports(api, gateway):
    desktop_build.validate_deployment(api, gateway, True, None, "win32")


@pytest.mark.parametrize("api,gateway", [
    ("file://localhost", "ws://localhost/agent"),
    ("http://localhost", "https://localhost/agent"),
    ("http://school.example", "ws://localhost/agent"),
    ("http://localhost:99999", "ws://localhost/agent"),
    ("http://name:password@localhost", "ws://localhost/agent"),
    ("http://localhost", "ws://localhost/agent?token=private"),
])
def test_development_build_rejects_invalid_or_nonlocal_targets(api, gateway):
    with pytest.raises(ValueError):
        desktop_build.validate_deployment(api, gateway, True, None, "win32")


@pytest.mark.parametrize("platform,directory", [("win32", "C:\\ProgramData\\School\\Certificates"), ("darwin", "/Library/Application Support/School/Certificates")])
def test_production_build_requires_secure_same_host_and_absolute_certificate_location(platform, directory):
    desktop_build.validate_deployment("https://exam.school.example", "wss://exam.school.example/agent", False, directory, platform)
    for api, gateway, cert_dir in [
        ("http://exam.school.example", "wss://exam.school.example/agent", directory),
        ("https://exam.school.example", "wss://other.school.example/agent", directory),
        ("https://exam.school.example", "wss://exam.school.example/agent", "relative/certificates"),
    ]:
        with pytest.raises(ValueError):
            desktop_build.validate_deployment(api, gateway, False, cert_dir, platform)


def write_entitlements(tmp_path, data):
    path = tmp_path / "entitlements.plist"
    path.write_bytes(plistlib.dumps(data))
    return path


def test_signed_camera_build_accepts_explicit_camera_entitlement(tmp_path):
    data = {"com.apple.security.device.camera": True, "com.apple.security.cs.allow-jit": True}
    assert desktop_build.validate_macos_entitlements(write_entitlements(tmp_path, data)) == data


@pytest.mark.parametrize("data", [[], {}, {"com.apple.security.device.camera": 1},
    {"com.apple.security.device.camera": True, "com.apple.security.get-task-allow": True}])
def test_signed_distribution_rejects_missing_camera_and_debugger_entitlements(tmp_path, data):
    with pytest.raises(ValueError):
        desktop_build.validate_macos_entitlements(write_entitlements(tmp_path, data))


def test_signed_distribution_rejects_unreadable_or_malformed_entitlements(tmp_path):
    path = tmp_path / "missing.plist"
    with pytest.raises(ValueError):
        desktop_build.validate_macos_entitlements(path)
    path.write_text("not a plist", encoding="utf-8")
    with pytest.raises(ValueError):
        desktop_build.validate_macos_entitlements(path)


def test_livekit_native_library_and_protobuf_modules_are_packaged():
    options = desktop_build.LIVEKIT_PACKAGING
    pairs = list(zip(options[::2], options[1::2]))
    assert ("--hidden-import", "livekit.rtc") in pairs
    assert ("--collect-binaries", "livekit") in pairs and ("--collect-data", "livekit") in pairs, "livekit_ffi is a package resource"
    assert ("--collect-submodules", "livekit") in pairs and ("--collect-submodules", "google.protobuf") in pairs
    pytest.importorskip("livekit.rtc")
    library = desktop_build.livekit_native_library()
    assert library.is_file() and library.parent.name == "resources"
    assert desktop_build.packaging_options() == options


def test_build_refuses_to_ship_without_the_livekit_native_library(monkeypatch):
    import importlib.util
    monkeypatch.setattr(importlib.util, "find_spec", lambda name: None)
    with pytest.raises(FileNotFoundError, match="livekit"):
        desktop_build.packaging_options()
