"""#136 (round-5 red team redteam5/w5.py and fix.py, judge j5/rock.py): the worker side.

- Animated-patch freeze: a still face photo with a small animated patch in a corner (a ticking clock, a GIF)
  was never frozen, because the share of changed pixels was measured over the whole thumbnail. The frozen
  check now also judges the central area (LOOP_REGION, where the candidate sits): a still centre for
  FROZEN_MS is frozen too (`region: centre`). Honest people never keep a still centre for more than 2 s.
- Rocking: steady self-paced rocking (each cycle 0-12 % longer or shorter, e.g. stimming) was "looped". A loop
  whose motion is one oscillation along one axis (LOOP_AXIS_RATIO) is now judged only on a near-exact match
  (LOOP_RATIO_ONE_AXIS): a replay of such a clip through noise, JPEG or VP8 still is, a person rocking is not.
"""
from __future__ import annotations

import numpy as np
import pytest

from ai_worker import stall
from ai_worker.findings import STREAM_STALLED
from ai_worker.stall import FROZEN_MS, ContentMonitor
from test_ai_worker_133 import _background, _jpeg, _noisy, _person, _person_frames, _replay

S = "11111111-1111-1111-1111-111111111111"
T0 = 1_700_000_000_000
H, W = 480, 640


def _run(frames, step=1000):
    monitor = ContentMonitor(S, "TR", "laptop:camera")
    out = []
    for i, frame in enumerate(frames):
        out += monitor.observe(T0 + i * step, frame, True)
    return out


def starts(findings):
    return [(f.details or {}).get("reason") for f in findings if f.type == STREAM_STALLED and f.phase == "start"]


# ---------------------------------------------------------------- a still face with an animated corner


def _photo_with_patch(seconds, seed=3, patch=(20, 20, 40, 40), live_after=None):
    """redteam5/w5.py D: a still photo of a face, a patch of fresh random pixels in a corner, sensor noise.
    After `live_after` seconds, a live person (swaying, breathing, blinking) instead."""
    rng = np.random.default_rng(seed)
    photo = _person(_background(seed), W / 2, H / 2 - 20)
    live = _person_frames(seconds, 1.0, seed)
    for s in range(seconds):
        if live_after is not None and s >= live_after:
            yield next(live)
            continue
        frame = photo.copy()
        y, x, h, w = patch
        frame[y:y + h, x:x + w] = rng.integers(0, 255, (h, w, 3), dtype=np.uint8)
        yield _noisy(frame, rng, 3)


@pytest.mark.parametrize("patch", [(20, 20, 40, 40), (20, 20, 40, 60), (400, 560, 60, 60), (200, 10, 80, 80)])
def test_a_still_face_with_an_animated_corner_patch_is_frozen_on_its_centre(patch):
    out = _run(_photo_with_patch(60, patch=patch))
    assert starts(out) == ["frozen"], patch
    assert out[0].details == {"reason": "frozen", "region": "centre"}
    assert out[0].started_at <= T0 + 1_000
    assert out[0].evidence[0].end - out[0].started_at >= FROZEN_MS - 1_000


def test_a_frozen_centre_ends_when_a_live_person_is_back():
    out = _run(_photo_with_patch(90, live_after=45))
    assert [(f.phase, (f.details or {}).get("region")) for f in out] == [("start", "centre"), ("end", None)]
    assert T0 + 45_000 <= out[1].ended_at <= T0 + 47_000


def test_a_person_drifting_slowly_beside_an_animated_patch_is_not_frozen():
    # Each sample barely differs from the one before; against the reference 5-10 s earlier the centre has moved.
    import cv2
    rng = np.random.default_rng(4)
    person = _person(_background(4), W / 2, H / 2 - 20)
    frames = []
    for s in range(60):
        frame = cv2.warpAffine(person, np.float32([[1, 0, 0.15 * s], [0, 1, 0]]), (W, H), borderMode=cv2.BORDER_REFLECT)
        frame[20:60, 20:60] = rng.integers(0, 255, (40, 40, 3), dtype=np.uint8)
        frames.append(_noisy(frame, rng, 3))
    assert starts(_run(frames)) == []


def test_a_still_picture_is_still_frozen_on_the_whole_frame():
    # Static everywhere: the whole-frame reason, without a region.
    rng = np.random.default_rng(1)
    photo = _person(_background(3), W / 2, H / 2 - 20)
    out = _run(_noisy(photo, rng, 3) for _ in range(40))
    assert [f.details for f in out] == [{"reason": "frozen"}]


@pytest.mark.parametrize("amp,seed", [(0.5, 1), (0.5, 4), (1.0, 2), (1.0, 5)])
def test_honest_people_never_keep_a_still_centre(amp, seed):
    # fix.py: an honest person's centre is never static for more than 2 s in a row.
    monitor = ContentMonitor(S, "TR", "laptop:camera")
    longest = 0
    out = []
    for i, frame in enumerate(_person_frames(300, amp, seed)):
        out += monitor.observe(T0 + i * 1000, frame, True)
        if monitor.centre_since is not None:
            longest = max(longest, T0 + i * 1000 - monitor.centre_since)
    assert starts(out) == []
    assert longest <= 2_000, longest


def test_an_honest_person_through_jpeg_with_a_fan_behind_them_keeps_a_moving_centre():
    assert starts(_run(_jpeg(f, 70) for f in _person_frames(150, 0.5, 6, fan=(8, 160, 60)))) == []


# ---------------------------------------------------------------- steady rocking is not a loop


def _leaning(seconds, period, scale, dy, jitter, seed, amp=0.5):
    """#138 lean.py: a person rocking forward and back: scaled about the bottom of the frame by up to +-`scale`, and
    shifted up to +-`dy` px with it, each step up to +-jitter faster or slower; sway, breathing, blinks, noise."""
    import cv2
    rng = np.random.default_rng(seed)
    bg = _background(seed)
    leaning = sway = breath = 0.0
    for _ in range(seconds):
        leaning += 2 * np.pi / (period * (1 + jitter * rng.uniform(-1, 1)))
        sway += 2 * np.pi / (4.3 * rng.uniform(0.8, 1.2))
        breath += 2 * np.pi / (3.7 * rng.uniform(0.8, 1.2))
        cx, cy = W / 2 + amp * np.sin(sway), H / 2 - 20 + 0.6 * amp * np.sin(breath)
        layer = _person(np.zeros((H, W, 3), np.float32), cx, cy, blink=rng.random() < 0.1)
        mask = (_person(np.zeros((H, W, 3), np.float32), cx, cy).sum(axis=2) > 0).astype(np.float32)
        k = 1 + scale * np.sin(leaning)
        move = np.float32([[k, 0, (1 - k) * W / 2], [0, k, (1 - k) * H + dy * np.sin(leaning)]])
        layer = cv2.warpAffine(layer, move, (W, H))
        mask = cv2.warpAffine(mask, move, (W, H))[..., None]
        yield _noisy(bg * (1 - mask) + layer * mask, rng, 3)


@pytest.mark.parametrize("motion", [
    ("rock", 0.0, 4, 30, 0.5, 1), ("rock", 0.0, 2.5, 15, 1.0, 2), ("rock", 0.03, 3, 20, 2.0, 2), ("rock", 0.03, 4, 30, 0.5, 3),
    ("rock", 0.05, 5, 30, 2.0, 3), ("rock", 0.08, 2.5, 15, 1.0, 1), ("rock", 0.1, 4, 30, 0.5, 4), ("rock", 0.12, 4, 15, 2.0, 4),
    # #138 lean.py: forward and back (period s, scale, vertical shift px, jitter, seed), 4 minutes.
    ("lean", 3, 0.06, 8, 0.0, 1), ("lean", 3, 0.06, 8, 0.05, 2), ("lean", 4, 0.1, 12, 0.03, 3),
    ("lean", 2.5, 0.04, 5, 0.08, 4), ("lean", 4, 0.08, 0, 0.05, 5), ("lean", 3, 0.06, 8, 0.1, 6),
])
def test_a_person_rocking_steadily_is_not_a_loop(motion):
    # j5/rock.py: rocking from side to side, each step up to +-jitter faster or slower, 5 minutes; #138: leaning.
    if motion[0] == "rock":
        jitter, period, swing, amp, seed = motion[1:]
        frames = _person_frames(300, amp, seed, rock=(period, swing, jitter))
    else:
        frames = _leaning(240, *motion[1:])
    assert starts(_run(frames)) == [], motion


def _rocking_clip(seconds, period, swing, seed=5):
    """A clip of someone rocking from side to side and nothing else: no sway, no breathing, no blinks."""
    bg = _background(seed)
    return [_person(bg.copy(), W / 2 + swing * np.sin(2 * np.pi * s / period), H / 2 - 20).astype(np.uint8) for s in range(seconds)]


@pytest.mark.parametrize("variant", [{"sigma": 1}, {"sigma": 3}, {"sigma": 1, "jpeg": 80}])
def test_a_replay_of_a_one_axis_clip_is_still_looped_on_a_near_exact_match(variant):
    clip = _rocking_clip(12, 4, 30)
    monitor = ContentMonitor(S, "TR", "laptop:camera")
    out = []
    for i, frame in enumerate(_replay(clip, 120, 3, **variant)):
        out += monitor.observe(T0 + i * 1000, frame, True)
    assert monitor.axis_ratio() < stall.LOOP_AXIS_RATIO, "the clip moves along one axis"
    assert starts(out) == ["looped"], variant


def test_a_replay_of_a_two_axis_clip_is_judged_with_the_usual_ratio():
    clip = list(_person_frames(10, 25.0, 11))
    monitor = ContentMonitor(S, "TR", "laptop:camera")
    out = []
    for i, frame in enumerate(_replay(clip, 120, 6, sigma=3, shift=2.0)):
        out += monitor.observe(T0 + i * 1000, frame, True)
    assert monitor.axis_ratio() > stall.LOOP_AXIS_RATIO
    assert starts(out) == ["looped"]


def test_the_one_axis_ratio_is_far_stricter_than_the_usual_one():
    assert stall.LOOP_RATIO_ONE_AXIS <= 0.5 * stall.LOOP_RATIO
    assert 0.15 <= stall.LOOP_AXIS_RATIO <= 0.3
