"""#154 item 5: the one SCREEN_CODE_MISMATCH on a live-QR phone (c500 +88 s, and the same in cf60 +531 s).

Both episodes started 2.2-3.1 s into a 6 s code window (past the 2 s skew in which the previous
window's code is still accepted) and ended inside the same window, as soon as the phone showed the
current code; both came while that phone's load-generator process was starved (its live phone fell
from 15 to 4.6-7.5 frames/s, CPU 85-98 %; in c500 the same candidate's webcam had just stalled for
4.5 s). The load generator's live phone (loadtest/media.py LivePhone) refreshed its code only on a
2 s poll of the participant loop and kept pushing the last code it had: a starved event loop showed
an expired code, which the worker correctly reported as wrong. Not a misread (a QR decode either
returns the exact payload or nothing), and the product's desktop app fetches at each window's end.

The harness now refreshes 250 ms after the window ends (as the desktop app does) and never shows a
code past its validity: a generator too slow to refresh shows no code (SCREEN_CODE_MISSING after
45 s, which a 3 s stall never reaches), not a wrong one.
"""
from __future__ import annotations

import sys
import types
from pathlib import Path

import cv2
import numpy as np

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "loadtest"))

import media  # noqa: E402

from ai_worker.screen_code import QrReader  # noqa: E402

WINDOW = 6_000


class _Source:
    def __init__(self, *_a):
        self.pushed = []

    def capture_frame(self, frame):
        self.pushed.append(frame)


def _rtc():
    def frame(width, height, kind, data):
        return types.SimpleNamespace(width=width, height=height, type=kind, data=data)
    return types.SimpleNamespace(VideoSource=_Source, VideoFrame=frame, VideoBufferType=types.SimpleNamespace(RGBA="RGBA"),
                                 LocalVideoTrack=types.SimpleNamespace(create_video_track=lambda name, source: object()))


def _phone(code="ABC234", valid_until=60_000):
    phone = media.LivePhone(_rtc(), "http://cp", {"session_id": "s"})
    phone.code = code
    phone.rgba = phone.frame_for(code)
    phone.valid_until = valid_until
    return phone


def _decoded(phone):
    frame = phone.source.pushed[-1]
    rgba = np.frombuffer(frame.data, np.uint8).reshape(480, 640, 4)
    return QrReader().read(cv2.cvtColor(rgba, cv2.COLOR_RGBA2BGR))


def test_the_live_phone_shows_its_code_while_the_server_accepts_it():
    phone = _phone(valid_until=60_000)
    for now in (55_000, 60_000, 60_000 + media.SCREEN_CODE_SKEW_MS - media.EXPIRY_MARGIN_MS - 1):
        phone.push({}, 0, now_ms=now)
        assert _decoded(phone) == "ABC234", now


def test_a_starved_generator_never_shows_an_expired_code():
    """c500 +88 s / cf60 +531 s: the code was 2.2-3.1 s past its window when the worker read it."""
    phone = _phone(valid_until=60_000)
    for late in (2_226, 3_106, 30_000):
        phone.push({}, 0, now_ms=60_000 + late)
        assert _decoded(phone) is None, late
    assert phone.expired_frames == 3


def test_the_live_phone_refreshes_just_after_the_window_ends_like_the_desktop_app():
    phone = _phone(valid_until=60_000)
    assert phone.refresh_in(59_000) == (60_000 + media.REFRESH_AFTER_MS - 59_000) / 1000
    assert phone.refresh_in(61_000) == media.MIN_REFRESH_S, "overdue: at once"
    assert phone.refresh_in(0) <= 2.0, "never sleeps past the old 2 s poll"
    phone.valid_until = 0
    assert phone.refresh_in(10_000) == media.MIN_REFRESH_S
    assert media.REFRESH_AFTER_MS + media.EXPIRY_MARGIN_MS < media.SCREEN_CODE_SKEW_MS
