"""#138 (round-6 Python/UI judge, lean.py, honest.py, dim2.py, fn.py): the worker side.

- Leaning in and out: rocking forward and back is mostly a change of scale, which the phase correlation behind the
  one-axis test did not see, so a person leaning steadily was "looped". The one-axis test now asks whether one
  component carries the candidate's motion (the principal components of their widely blurred poses), whatever the
  motion is: a shift, a change of scale, or both in step. Leaning cases are in test_ai_worker_136's rocking test.
- Dark room: an honest person at brightness x0.35 with sensor noise of sigma 6-8 changes by less than the noise from
  one sample to the next, so every comparison was "static" and they were frozen. Where the picture has too little
  contrast for its noise (FROZEN_MIN_CONTRAST, FROZEN_MIN_SNR), the frozen check does not judge; a dim still with
  less noise is still frozen. Below FROZEN_MIN_CONTRAST the change floor (CHANGE_LEVEL_MIN) also shrinks with the
  contrast, so a very dark picture with little noise is judged on the person's movements, not on a fixed floor.
"""
from __future__ import annotations

import cv2
import numpy as np
import pytest

from ai_worker import stall
from ai_worker.findings import STREAM_STALLED
from ai_worker.stall import FROZEN_MS, ContentMonitor
from test_ai_worker_133 import _background, _jpeg, _noisy, _person, _person_frames, _replay
from test_ai_worker_136 import _leaning

S = "11111111-1111-1111-1111-111111111111"
T0 = 1_700_000_000_000
H, W = 480, 640


def _run(frames, step=1000, monitor=None):
    monitor = monitor or ContentMonitor(S, "TR", "laptop:camera")
    out = []
    for i, frame in enumerate(frames):
        out += monitor.observe(T0 + i * step, frame, True)
    return out


def starts(findings):
    return [(f.details or {}).get("reason") for f in findings if f.type == STREAM_STALLED and f.phase == "start"]


# ---------------------------------------------------------------- leaning in and out is one motion


@pytest.mark.parametrize("motion", [
    # lean.py: mostly a change of scale (about the bottom of the frame), with or without a vertical shift in step.
    ("lean", 4, 0.1, 12, 0.03, 3), ("lean", 4, 0.08, 0, 0.05, 5), ("lean", 2.5, 0.04, 5, 0.08, 4),
    # j5/rock.py: from side to side, metronomic (its far ends as common as its middle).
    ("rock", 0.0, 4, 30, 0.5, 1), ("rock", 0.12, 4, 15, 2.0, 4),
])
def test_rocking_or_leaning_is_one_axis_motion(motion):
    monitor = ContentMonitor(S, "TR", "laptop:camera")
    ratios = []
    if motion[0] == "lean":
        frames = _leaning(120, *motion[1:])
    else:
        jitter, period, swing, amp, seed = motion[1:]
        frames = _person_frames(120, amp, seed, rock=(period, swing, jitter))
    for i, frame in enumerate(frames):
        monitor.observe(T0 + i * 1000, frame, True)
        if i >= 30:
            ratios.append(monitor.axis_ratio())
    assert max(ratios) < stall.LOOP_AXIS_RATIO, max(ratios)


def test_a_person_moving_in_two_ways_is_not_one_axis_motion():
    monitor = ContentMonitor(S, "TR", "laptop:camera")
    _run(_replay(list(_person_frames(10, 25.0, 11)), 60, 6, sigma=3), monitor=monitor)
    assert monitor.axis_ratio() > 1.5 * stall.LOOP_AXIS_RATIO


def _spliced(frames, every, kind):
    """fn.py: every `every`-th frame of a replay replaced by a black or grey frame, or shifted 40 px."""
    for i, frame in enumerate(frames):
        if i % every == every - 1:
            if kind == "black":
                frame = np.zeros_like(frame)
            elif kind == "grey":
                frame = np.full_like(frame, 128)
            else:
                frame = cv2.warpAffine(frame, np.float32([[1, 0, 40], [0, 1, 0]]), (W, H), borderMode=cv2.BORDER_REFLECT)
        yield frame


@pytest.mark.parametrize("kind,every,variant,clip", [
    ("black", 10, {"sigma": 3}, (10, 25.0, 11)), ("black", 10, {"sigma": 3, "shift": 2.0}, (10, 25.0, 11)),
    ("grey", 10, {"sigma": 3, "shift": 2.0}, (10, 25.0, 11)), ("shift", 10, {"sigma": 3, "shift": 2.0, "jpeg": 70}, (10, 25.0, 11)),
    # A clip of someone swaying 8 px: a black frame now and then is further from their poses than all their motion.
    ("black", 10, {"sigma": 3}, (12, 8.0, 31)), ("grey", 20, {"sigma": 3}, (12, 8.0, 31)),
])
def test_a_two_axis_replay_with_spliced_frames_is_still_looped(kind, every, variant, clip):
    # A frame of something else now and then must not make the replay look like one motion (the far poses are left out).
    monitor = ContentMonitor(S, "TR", "laptop:camera")
    out = _run(_spliced(_replay(list(_person_frames(*clip)), 150, 6, **variant), every, kind), monitor=monitor)
    assert monitor.axis_ratio() > stall.LOOP_AXIS_RATIO, (kind, variant, clip)
    assert starts(out) == ["looped"], (kind, variant, clip)


# ---------------------------------------------------------------- a dark room


def _dim_person(seconds, amp, seed, gain, sigma, down=False):
    """honest.py: a person sitting still in a dark room (the picture scaled by `gain`, sensor noise `sigma`)."""
    rng = np.random.default_rng(seed)
    bg = _background(seed)
    sway = breath = drift = 0.0
    for _ in range(seconds):
        sway += 2 * np.pi / (4.3 * rng.uniform(0.8, 1.2))
        breath += 2 * np.pi / (3.7 * rng.uniform(0.8, 1.2))
        drift = max(-3 * amp, min(3 * amp, drift + rng.normal(0, 0.15 * amp)))
        cx, cy = W / 2 + amp * np.sin(sway) + drift, H / 2 - 20 + 0.6 * amp * np.sin(breath)
        frame = _person(bg.copy(), cx, cy, blink=(not down) and rng.random() < 0.1)
        if down:  # head bowed over notes: the top of the head covers most of the face
            cv2.ellipse(frame, (int(cx), int(cy - 10)), (74, 80), 0, 0, 360, (40, 40, 50), -1, cv2.LINE_AA)
        yield _noisy(frame * gain, rng, sigma)


@pytest.mark.parametrize("amp,seed,gain,sigma,down", [
    (0.5, 1, 0.35, 6, False), (0.5, 2, 0.35, 6, False), (1.0, 1, 0.35, 8, False), (1.0, 2, 0.35, 8, False),
    (1.0, 1, 0.4, 6, True), (1.0, 2, 0.4, 6, True), (2.0, 1, 0.35, 6, False),
    (0.5, 1, 0.2, 1, False), (0.5, 2, 0.2, 1, False),  # very dark but little noise: the change floor follows the contrast
])
def test_an_honest_person_in_a_dark_room_is_not_frozen(amp, seed, gain, sigma, down):
    assert starts(_run(_dim_person(150, amp, seed, gain, sigma, down))) == [], (amp, seed, gain, sigma, down)


def _dim_still(seconds, gain, sigma, seed=1):
    rng = np.random.default_rng(seed)
    photo = _person(_background(seed), W / 2, H / 2 - 20) * gain
    for _ in range(seconds):
        yield _noisy(photo, rng, sigma) if sigma else photo.astype(np.uint8)


@pytest.mark.parametrize("gain,sigma", [(0.35, 0), (0.35, 1), (0.35, 2), (0.35, 3), (0.2, 0), (0.2, 1), (0.5, 4)])
def test_a_dim_still_picture_is_still_frozen(gain, sigma):
    out = _run(_dim_still(40, gain, sigma))
    assert [f.details for f in out] == [{"reason": "frozen"}], (gain, sigma)
    assert out[0].started_at == T0


@pytest.mark.parametrize("sigma", [12, 15])
def test_a_bright_still_with_strong_noise_is_still_frozen(sigma):
    # #128: a still with noise of sigma 1 to 15 is frozen; plenty of contrast, however noisy.
    assert starts(_run(_dim_still(40, 1.0, sigma))) == ["frozen"]


def test_the_low_contrast_limits_are_modest():
    # Only a picture far below a lit webcam's contrast (a thumbnail spread of about 20 grey levels) is left unjudged.
    assert stall.FROZEN_MIN_CONTRAST <= 14
    assert 6 <= stall.FROZEN_MIN_SNR <= 12
