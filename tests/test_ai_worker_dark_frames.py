"""#121.6: a camera privacy toggle (Android, macOS, some webcams) keeps a track live but sends
all-black frames. The phone app cannot see it, so the worker must: the laptop camera raises
FACE_ABSENT and the phone's back camera SCREEN_CODE_MISSING, exactly as with no frames."""

from __future__ import annotations

import numpy as np
import pytest

from ai_worker.control import WorkerConfig
from ai_worker.faces import FaceCounter, FacePresenceMonitor
from ai_worker.placement import PlacementMonitor
from ai_worker.screen_code import MISSING_AFTER_MS, ScreenCodeMonitor
from ai_worker.service import AiWorker, LaptopView, PhoneView

SESSION = "33333333-3333-4333-8333-333333333333"
T0 = 1_700_000_000_000


class Control:
    def post_findings(self, findings):
        return {"results": []}

    def check_code(self, session_id, code, at):  # pragma: no cover - a black frame has no code
        raise AssertionError("a black frame must not yield a screen code")


def worker():
    w = AiWorker(WorkerConfig(api="http://cp", token="t", exam_id="e", tier1=False), control=Control())
    w.in_exam = {SESSION}
    return w


def black(height=480, width=640, noise=0, seed=0):
    """All-black, or nearly black with sensor noise (what some privacy shutters deliver)."""
    if not noise:
        return np.zeros((height, width, 3), np.uint8)
    return np.random.default_rng(seed).integers(0, noise + 1, (height, width, 3), dtype=np.uint8)


def kinds(findings):
    return [(f.type, f.phase) for f in findings]


@pytest.mark.parametrize("noise", [0, 6])
def test_black_laptop_camera_frames_raise_face_absent(noise):
    w = worker()
    view = LaptopView(SESSION, "TR_cam", FacePresenceMonitor(SESSION, "TR_cam"), FaceCounter(None))
    out = []
    for i in range(8):
        out += w.laptop_frame(view, black(noise=noise, seed=i), T0 + i * 1000)
    assert ("FACE_ABSENT", "start") in kinds(out)


@pytest.mark.parametrize("noise", [0, 6])
def test_black_phone_back_camera_frames_raise_screen_code_missing(noise):
    w = worker()
    view = PhoneView(SESSION, "TR_phone", ScreenCodeMonitor(SESSION, "TR_phone"), PlacementMonitor(SESSION, "TR_phone"))
    out = []
    for i in range(0, MISSING_AFTER_MS // 1000 + 2):
        out += w.phone_frame(view, black(noise=noise, seed=i), T0 + i * 1000)
    assert ("SCREEN_CODE_MISSING", "start") in kinds(out)
    missing = next(f for f in out if f.type == "SCREEN_CODE_MISSING")
    assert missing.started_at == T0, "the missing time counts from the first black frame"


def test_black_phone_frames_after_a_valid_code_still_raise_screen_code_missing():
    """The toggle flipped mid-exam: codes were read, then the view went black."""
    from ai_worker.screen_code import Check
    w = worker()
    view = PhoneView(SESSION, "TR_phone", ScreenCodeMonitor(SESSION, "TR_phone"), PlacementMonitor(SESSION, "TR_phone"))
    view.code.observe(T0, "ABCDEF", Check(True))
    out = []
    for i in range(1, MISSING_AFTER_MS // 1000 + 2):
        out += w.phone_frame(view, black(), T0 + i * 1000)
    assert ("SCREEN_CODE_MISSING", "start") in kinds(out)
