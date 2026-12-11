"""#151 items 2 and 3 (round-11 red team).

2. The phone's desk view turned away for 9 s and back for 3 s, over and over, was away 75 % of the time
   and never flagged: PHONE_VIEW_CHANGED needed 10 s of change, and 3 clear frames reset the count. A
   share-of-window rule (like the stream's muted_often, #128) now flags a view changed for more than
   30 % of the last 2 minutes over at least 2 stretches (details reason "changed_often").
3. The room scan's coverage is horizontal flow turned into degrees, so sliding the phone along a shelf
   passed. A pass now also needs loop closure: after the claimed turn, a frame reached through a chain of
   overlapping frames shows the first view again; otherwise 'review' with 'no_loop_closure'.
"""
from __future__ import annotations

import asyncio

import numpy as np
import pytest

cv2 = pytest.importorskip("cv2")

from ai_worker.control import WorkerConfig
from ai_worker.findings import PHONE_VIEW_CHANGED
from ai_worker.placement import CHANGED_SHARE, CHANGED_SHARE_WINDOW_MS, PlacementMonitor, ViewComparator
from ai_worker.prechecks import Observation, PanEstimator, evaluate, view_signature
from ai_worker.screen_code import ScreenCodeMonitor
from ai_worker.service import AiWorker, PhoneView
from tests.test_ai_worker_prechecks import FakeControl, FakeCounter, pan_frames, panorama

SESSION = "11111111-2222-4333-8444-555555555555"
T0 = 1_700_000_000_000


# ---------------------------------------------------------------- item 2: phone view turned away often


def room(seed: int = 1) -> np.ndarray:
    rng = np.random.default_rng(seed)
    world = np.full((720, 2560, 3), 90, np.uint8)
    for _ in range(120):
        x, y = int(rng.integers(0, 2500)), int(rng.integers(0, 700))
        c = tuple(int(v) for v in rng.integers(0, 255, 3))
        if rng.random() < 0.6:
            cv2.rectangle(world, (x, y), (x + int(rng.integers(20, 200)), y + int(rng.integers(20, 150))), c, -1)
        else:
            cv2.circle(world, (x, y), int(rng.integers(10, 60)), c, -1)
    return world


WORLD = room()
DESK = WORLD[:, :1280].copy()
AWAY = WORLD[:, 1100:2380].copy()  # the phone turned to the side


def run(frames, seconds: int = 600, step_ms: int = 1000):
    """Feed `frames(t)` (t in seconds) through a comparator and a monitor at one frame per `step_ms`."""
    comparator = ViewComparator()
    comparator.set_reference(DESK)
    monitor = PlacementMonitor(SESSION, "TR")
    out = []
    for i in range(seconds * 1000 // step_ms):
        changed, confidence = comparator.changed(frames(i * step_ms / 1000))
        for finding in monitor.observe(T0 + i * step_ms, changed, confidence):
            finding.raised_at = T0 + i * step_ms  # when the monitor emitted it (test bookkeeping)
            out.append(finding)
    return out


def kinds(findings):
    return [(f.type, f.phase) for f in findings]


@pytest.mark.parametrize("away_s,back_s", [(9, 3), (9, 4), (10, 3), (5, 4), (6, 6)])
def test_a_view_turned_away_most_of_the_time_is_flagged_as_changed_often(away_s, back_s):
    out = run(lambda t: AWAY if int(t) % (away_s + back_s) < away_s else DESK)
    assert kinds(out)[:1] == [(PHONE_VIEW_CHANGED, "start")], kinds(out)
    first = out[0]
    assert first.details["reason"] == "changed_often"
    share = away_s / (away_s + back_s)
    assert CHANGED_SHARE < first.details["changed_share"] <= 1.0
    assert first.started_at - T0 < 15_000, "dated from the first stretch away"
    assert first.raised_at - T0 <= 90_000, "raised within the first 90 s"
    # One episode while it goes on: a 3 s return does not end it and start a new one each cycle.
    assert kinds(out) == [(PHONE_VIEW_CHANGED, "start")], (share, kinds(out))


def test_long_stretches_away_end_up_in_one_lasting_episode():
    """18 s away, 6 s back: the 10 s rule flags each of the first stretches; once the share is high the
    episode stays open across the returns, and it never starts before the previous one ended."""
    out = run(lambda t: AWAY if int(t) % 24 < 18 else DESK)
    assert kinds(out)[-1] == (PHONE_VIEW_CHANGED, "start") and len(out) <= 5, kinds(out)
    assert out[-1].details["reason"] == "changed_often"
    assert all(later.started_at >= earlier.ended_at for earlier, later in zip(out, out[1:]) if earlier.phase == "end")


def test_changed_often_ends_once_the_view_stays_back_and_the_share_falls():
    out = run(lambda t: (AWAY if int(t) % 12 < 9 else DESK) if t < 120 else DESK, seconds=400)
    assert kinds(out) == [(PHONE_VIEW_CHANGED, "start"), (PHONE_VIEW_CHANGED, "end")]
    end = out[1]
    assert T0 + 108_000 <= end.ended_at <= T0 + 121_000, "ends when the view came back for good"
    assert end.raised_at - T0 <= 120_000 + CHANGED_SHARE_WINDOW_MS


def occluded(frame, seed):
    """A hand reaching past the phone: a large skin-coloured blob over part of the view."""
    rng = np.random.default_rng(seed)
    out = frame.copy()
    cx, cy = int(rng.integers(300, 980)), int(rng.integers(200, 520))
    cv2.ellipse(out, (cx, cy), (380, 260), float(rng.integers(0, 180)), 0, 360, (120, 150, 200), -1)
    return out


def test_honest_desk_views_are_not_flagged():
    # A hand reaching past every 20 s, covering the view for 2-3 s.
    assert run(lambda t: occluded(DESK, int(t)) if int(t) % 20 in (5, 6, 7) else DESK) == []
    # Once a minute for 6 s (a longer reach, a sleeve in the way), 10 % of the time.
    assert run(lambda t: occluded(DESK, int(t)) if int(t) % 60 < 6 else DESK) == []
    # Lighting changes: brightness drifting between 60 % and 130 %, a lamp switched on and off.
    def light(t):
        gain = 0.95 + 0.35 * np.sin(t / 7.0) + (0.15 if int(t) % 30 < 10 else 0.0)
        return np.clip(DESK.astype(np.float32) * gain, 0, 255).astype(np.uint8)
    assert run(light) == []
    # Small knocks: the phone nudged a few pixels or a degree, now and then.
    h, w = DESK.shape[:2]
    def knocked(t):
        k = int(t) // 40
        angle, dx, dy = ((k % 3) - 1) * 1.0, ((k % 5) - 2) * 4, ((k % 4) - 1.5) * 3
        matrix = cv2.getRotationMatrix2D((w / 2, h / 2), angle, 1.0)
        matrix[:, 2] += (dx, dy)
        return cv2.warpAffine(DESK, matrix, (w, h), borderMode=cv2.BORDER_REFLECT)
    assert run(knocked) == []


def test_short_isolated_changes_and_single_long_moves_keep_their_behaviour():
    monitor = PlacementMonitor(SESSION, "TR")
    out = []
    # 4 s away twice in 2 minutes: two stretches, but under 30 %.
    for i in range(120):
        out += monitor.observe(T0 + i * 1000, i % 60 < 4)
    assert out == []
    # A single long change is the sustained rule's (10 s), with no reason in its details.
    monitor = PlacementMonitor(SESSION, "TR")
    for i in range(12):
        out += monitor.observe(T0 + i * 1000, True)
    assert kinds(out) == [(PHONE_VIEW_CHANGED, "start")] and not out[0].details


def test_mutes_and_gaps_do_not_count_as_changed_time():
    """Changed time is observed time: a view that differs in each glance, muted (or without frames) in
    between, adds only the seconds it was seen. 3 s seen changed in every 13 s is under the share."""
    for gap in ("mute", "no_frames"):
        monitor = PlacementMonitor(SESSION, "TR")
        out = []
        at = T0
        for cycle in range(20):
            for i in range(4):  # 3 s changed (4 frames)
                out += monitor.observe(at + i * 1000, True)
            if gap == "mute":
                monitor.pause()
                at += 3_000 + 6_000
            else:
                at += 3_000 + 9_000  # longer than GAP_MS without a frame
            for i in range(4):  # back to the accepted view (the first frame after a gap is not judged)
                out += monitor.observe(at + i * 1000, False)
            at += 4_000
        assert out == [], gap
    # Changed in the glance before a mute and in the one after it, back to normal only every other mute:
    # about 6 s seen changed in every 47 s. Counting the muted time as changed would make it about half.
    for gap in ("mute", "no_frames"):
        monitor = PlacementMonitor(SESSION, "TR")
        out = []
        at = T0
        for cycle in range(10):
            for glance in range(2):
                for i in range(4):
                    out += monitor.observe(at + i * 1000, True)
                if gap == "mute":
                    monitor.pause()
                at += 3_000 + 20_000
            for i in range(4):
                out += monitor.observe(at + i * 1000, False)
            at += 4_000
        assert out == [], (gap, [(f.phase, f.details) for f in out])


# ---------------------------------------------------------------- item 3: room scan without turning


def wall_strip(seed: int = 2) -> np.ndarray:
    rng = np.random.default_rng(seed)
    wall = np.full((480, 4000, 3), 120, np.uint8)
    for _ in range(500):
        x, y = int(rng.integers(0, 3950)), int(rng.integers(0, 470))
        c = tuple(int(v) for v in rng.integers(0, 255, 3))
        cv2.rectangle(wall, (x, y), (x + int(rng.integers(10, 80)), y + int(rng.integers(10, 80))), c, -1)
    return wall


def scan(frames, interval_ms: int = 500, start: int = 1_000):
    pan = PanEstimator()
    return [Observation(start + i * interval_ms, 0, pan.update(f, start + i * interval_ms), view=view_signature(f))
            for i, f in enumerate(frames)]


def slide(step_px: int, wall=None):
    wall = wall_strip() if wall is None else wall
    return [wall[:, x:x + 640] for x in range(50, wall.shape[1] - 640, step_px)][:30]


@pytest.mark.parametrize("step_px", [60, 100, 120])
def test_sliding_the_phone_sideways_does_not_pass_the_room_scan(step_px):
    observations = scan(slide(step_px))
    verdict, reasons = evaluate("room_scan", observations)
    assert verdict != "pass", reasons
    covered = int(reasons[0].split(":")[1])
    if covered >= 300:
        assert verdict == "review" and "no_loop_closure" in reasons, reasons


def test_a_slide_with_a_hidden_snap_back_to_the_first_view_does_not_pass():
    """Slide along the shelf (the flow claims a turn), then jump back to the first view between two frames
    (lens covered, or one blurred frame): the last frame matches the first, but no chain of overlapping
    frames leads there."""
    frames = slide(120)
    blurred = cv2.GaussianBlur(frames[len(frames) // 2], (61, 61), 0)
    for tail in ([frames[0], frames[1]], [blurred, frames[0], frames[1]], [np.zeros_like(frames[0]), frames[0], frames[1]]):
        verdict, reasons = evaluate("room_scan", scan(frames + tail))
        assert verdict != "pass", reasons


def test_a_scan_that_starts_with_the_lens_covered_cannot_close_on_featureless_frames():
    """A black (or uniform) first view would match anything: featureless views never match, so starting
    the scan with the lens covered and then sliding does not pass."""
    frames = slide(120)
    black = np.zeros_like(frames[0])
    for start in ([black, black, black], [np.full_like(frames[0], 128)] * 3):
        verdict, reasons = evaluate("room_scan", scan(start + frames + start))
        assert verdict != "pass", reasons


def test_honest_full_turns_still_pass():
    for frames in (pan_frames(360), pan_frames(420), pan_frames(360, step_deg=12)):
        verdict, reasons = evaluate("room_scan", scan(frames, 250))
        assert verdict == "pass", reasons
    # Turned the other way.
    assert evaluate("room_scan", scan(pan_frames(360)[::-1], 250))[0] == "pass"


def test_honest_turns_with_exposure_drift_tilt_dropped_and_blurred_frames_pass():
    frames = pan_frames(372)
    rng = np.random.default_rng(4)
    noisy = []
    for i, f in enumerate(frames):
        gain = 1.0 - 0.25 * i / len(frames)  # auto-exposure drifts over the turn
        g = np.clip(f.astype(np.float32) * gain + rng.normal(0, 4, f.shape), 0, 255).astype(np.uint8)
        dy = int(round(6 * np.sin(i / 9)))  # the phone tilts a little up and down
        g = np.roll(g, dy, axis=0)
        if i in (17, 38):
            g = cv2.GaussianBlur(g, (31, 31), 0)  # motion blur in a fast moment
        noisy.append(g)
    del noisy[25:27]  # two frames dropped
    observations = scan(noisy, 250)
    verdict, reasons = evaluate("room_scan", observations)
    assert verdict == "pass", reasons


def pinhole_turn(degrees: float, step_deg: float = 6.0, width: int = 640, height: int = 360, hfov: float = 66.0):
    """Frames of a pinhole camera turning inside a textured cylinder (perspective, not a crop)."""
    scene = cv2.resize(panorama(3600, 600, seed=11), (3600, 600))
    f = (width / 2) / np.tan(np.radians(hfov / 2))
    xs = np.arange(width) - width / 2
    ys = np.arange(height) - height / 2
    X, Y = np.meshgrid(xs, ys)
    radius = scene.shape[1] / (2 * np.pi)
    frames = []
    for i in range(int(degrees / step_deg) + 1):
        theta = np.arctan2(X, f) + np.radians(i * step_deg)
        u = (theta % (2 * np.pi)) * radius
        v = scene.shape[0] / 2 + Y * radius / np.hypot(X, f)
        frames.append(cv2.remap(scene, u.astype(np.float32), v.astype(np.float32), cv2.INTER_LINEAR, borderMode=cv2.BORDER_REFLECT))
    return frames


def test_a_pinhole_camera_turning_a_full_circle_passes():
    """A real camera's perspective: views far apart in the turn still match (the signature is cylindrical),
    so stopping 24 degrees short of the first view, or turning on past it, passes."""
    for degrees in (366, 336, 420):
        verdict, reasons = evaluate("room_scan", scan(pinhole_turn(degrees), 250))
        assert verdict == "pass", (degrees, reasons)
    # Stopping 42 degrees short (the flow, pinhole angles since the handheld fix, measures it exactly) is left to a person.
    assert evaluate("room_scan", scan(pinhole_turn(318), 250)) == ("review", ["coverage_deg:318", "no_loop_closure"])


def test_without_view_signatures_the_old_rules_apply():
    """Observations recorded without a view signature (none of the worker's own frames lack one) keep
    the coverage-only verdicts the tests of #101 and #131 describe."""
    full = [Observation(T0 + i, 0, None if i == 0 else 6.0) for i in range(61)]
    assert evaluate("room_scan", full) == ("pass", ["coverage_deg:360"])


def test_the_worker_records_view_signatures_and_a_slide_is_sent_for_review(monkeypatch):
    control = FakeControl()
    worker = AiWorker(WorkerConfig(api="http://cp", token="t", exam_id="e"), control=control)
    view = PhoneView(SESSION, "TR_phone", ScreenCodeMonitor(SESSION), PlacementMonitor(SESSION))
    view.faces = FakeCounter(0)
    now = {"t": T0}
    monkeypatch.setattr("ai_worker.service.now_ms", lambda: now["t"])

    def state(check_state, ended=None):
        return {"status": "OPEN", "server_time": now["t"], "sessions": [{"session_id": SESSION, "in_exam": False,
                "checks": [{"step": "room_scan", "state": check_state, "attempt": 1, "started_at": T0, "ended_at": ended}]}]}
    worker.apply_state(state("in_progress"))
    frames = slide(120)
    for i, frame in enumerate(frames):
        worker.phone_frame(view, frame, T0 + 100 + i * 500)
    recorded = worker.prechecks.observations[(SESSION, "phone:camera")]
    assert all(o.view is not None for o in recorded)
    now["t"] = T0 + 100 + len(frames) * 500
    worker.apply_state(state("submitted", ended=now["t"]))
    now["t"] += 2_000
    asyncio.run(worker.post_checks())
    [(_, step, verdict, reasons, _)] = control.verdicts
    assert step == "room_scan" and verdict != "pass", reasons
