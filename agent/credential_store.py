"""User-bound Windows DPAPI storage, or a private file on Unix.

Restart resumes the session without reusing the enrollment token.
"""

from __future__ import annotations

import json
import os
import stat
import sys
import ctypes
from pathlib import Path
from typing import Any

from utils.paths import user_data_root

DPAPI_PREFIX = b"PHONE_PROCTOR_DPAPI_V1\n"


def _dpapi(data: bytes, *, decrypt: bool = False) -> bytes:
    """Encrypt for the current Windows user; never prompt or use machine scope."""
    from ctypes import wintypes

    class Blob(ctypes.Structure):
        _fields_ = [("cbData", wintypes.DWORD), ("pbData", ctypes.POINTER(ctypes.c_ubyte))]

    buffer = (ctypes.c_ubyte * len(data)).from_buffer_copy(data)
    source = Blob(len(data), buffer)
    result = Blob()
    crypt32 = ctypes.WinDLL("crypt32", use_last_error=True)
    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel32.LocalFree.argtypes = [ctypes.c_void_p]
    kernel32.LocalFree.restype = ctypes.c_void_p
    if decrypt:
        ok = crypt32.CryptUnprotectData(ctypes.byref(source), None, None, None, None, 1, ctypes.byref(result))
    else:
        ok = crypt32.CryptProtectData(ctypes.byref(source), None, None, None, None, 1, ctypes.byref(result))
    if not ok:
        raise ctypes.WinError(ctypes.get_last_error())
    try:
        return ctypes.string_at(result.pbData, result.cbData)
    finally:
        kernel32.LocalFree(result.pbData)


class CredentialStore:
    def __init__(self, path: Path | None = None) -> None:
        self.path = path or (user_data_root() / "credentials.json")
        self.path.parent.mkdir(parents=True, exist_ok=True)

    def save(self, record: dict[str, Any]) -> None:
        forbidden = {"enrollment_token", "pairing_token"}
        cleaned = {k: v for k, v in record.items() if k not in forbidden}
        tmp = self.path.with_suffix(".tmp")
        raw = json.dumps(cleaned, indent=2).encode("utf-8")
        if sys.platform == "win32":
            raw = DPAPI_PREFIX + _dpapi(raw)
        # Permission applies while writing, before replacing the prior record.
        fd = os.open(str(tmp), os.O_WRONLY | os.O_CREAT | os.O_TRUNC, stat.S_IRUSR | stat.S_IWUSR)
        with os.fdopen(fd, "wb") as stream:
            stream.write(raw)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(tmp, self.path)
        try:
            os.chmod(self.path, stat.S_IRUSR | stat.S_IWUSR)
        except OSError:
            pass

    def load(self) -> dict[str, Any] | None:
        if not self.path.exists():
            return None
        raw = self.path.read_bytes()
        if raw.startswith(DPAPI_PREFIX):
            if sys.platform != "win32":
                raise PermissionError("These credentials belong to a Windows user; enroll this device again")
            raw = _dpapi(raw[len(DPAPI_PREFIX):], decrypt=True)
        elif sys.platform == "win32":
            from agent.product_mode import current_mode, ProductMode
            if current_mode() is ProductMode.PRODUCT:
                raise PermissionError("Unprotected legacy credentials must be replaced by a new enrollment")
        return json.loads(raw.decode("utf-8"))

    def clear(self) -> None:
        if self.path.exists():
            self.path.unlink()
