"""#139 (round-7 red team redteam7/ and Python judge r7/): the worker side.

- Re-filmed replays: a clip of someone rocking or leaning played on a tablet in front of the webcam picks up a small
  wobble (0.5-1 px), sensor noise and compression. Its motion is one component, so the near-exact one-axis match
  (#136) applied and the replay was missed. A replay repeats everything at the clip's length, a person rocking only
  the rocking: a one-axis loop is also found, under the usual LOOP_RATIO, at a lag that matches clearly better than
  every shorter lag at which the motion recurs (LOOP_DIP), held for LOOP_DIP_CONFIRM_MS.
- Rolling light bands: lights flickering at 100/120 Hz against a 29.97 fps camera roll dark and light bands across
  the picture, and their phase repeats every few seconds, so a still candidate was "looped". A block of the central
  area now moves only when it also changes without each row's brightness (flat_area()).
- A change of resolution made the low-contrast test compare thumbnails of different shapes, which raised on every
  later frame and switched the dark and frozen checks off. The comparison state starts over on a shape change.
- The frozen check skipped any low-contrast, noisy picture; it now skips only a dark one (FROZEN_DARK_MEAN): a
  washed-out still in normal light is frozen again.
"""
from __future__ import annotations

import cv2
import numpy as np
import pytest

from ai_worker import stall
from ai_worker.findings import STREAM_STALLED
from ai_worker.stall import ContentMonitor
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


# ---------------------------------------------------------------- re-filmed replays of one-axis clips

_CLIPS = {}


def _one_axis_clip(kind):
    """redteam7/refilm.py and lean_cmp.py: 20 s of someone rocking from side to side (metronomic, with sway, breathing
    and blinks) or leaning in and out."""
    if kind not in _CLIPS:
        if kind == "rock":
            _CLIPS[kind] = list(_person_frames(20, 0.5, 3, rock=(4, 30, 0.0)))
        elif kind == "leanA":
            _CLIPS[kind] = list(_leaning(20, 4, 0.1, 12, 0.0, 3))
        else:
            _CLIPS[kind] = list(_leaning(20, 2.5, 0.04, 5, 0.0, 4))
    return _CLIPS[kind]


@pytest.mark.parametrize("kind", ["rock", "leanA", "leanB"])
def test_a_re_filmed_replay_of_rocking_or_leaning_is_looped(kind):
    # A tablet in front of the webcam: each frame wobbles by up to 0.5 px, picks up noise and JPEG q75. (Through a pixel
    # or more of wobble such a replay matches no closer than a person rocking like a metronome: a documented limit.)
    monitor = ContentMonitor(S, "TR", "laptop:camera")
    out = _run(_replay(_one_axis_clip(kind), 200, 7, sigma=3, shift=0.5, jpeg=75), monitor=monitor)
    assert monitor.axis_ratio() < stall.LOOP_AXIS_RATIO, "the clip moves along one axis"
    assert "looped" in starts(out), kind
    assert set(starts(out)) == {"looped"}


def test_a_loop_found_only_on_a_better_lag_must_hold_longer():
    assert stall.LOOP_DIP_CONFIRM_MS >= 2 * stall.LOOP_CONFIRM_MS
    assert 0.6 <= stall.LOOP_DIP <= 0.85


@pytest.mark.parametrize("motion", [
    # j5/rock.py: metronomic (jitter 0) and nearly so, where the person's rocking period does not drift at all.
    ("rock", 0.0, 4, 30, 0.5, 2), ("rock", 0.0, 2.5, 15, 1.0, 3), ("rock", 0.0, 5, 30, 2.0, 1), ("rock", 0.0, 3, 20, 2.0, 3),
    ("rock", 0.03, 4, 30, 0.5, 2), ("rock", 0.2, 4, 30, 0.5, 3),
    ("lean", 3, 0.06, 8, 0.0, 1), ("lean", 4, 0.1, 12, 0.0, 7),
])
def test_a_person_rocking_like_a_metronome_is_still_not_a_loop(motion):
    # Their rocking recurs at one lag, but their sway, breathing and blinks do not: no lag leads for long.
    if motion[0] == "rock":
        jitter, period, swing, amp, seed = motion[1:]
        frames = _person_frames(300, amp, seed, rock=(period, swing, jitter))
    else:
        frames = _leaning(240, *motion[1:])
    assert starts(_run(frames)) == [], motion


# ---------------------------------------------------------------- rolling light bands


def _rolling_bands(frames, amp, rows, step, seed, jitter=0.004):
    """r7/probe5.py: a light at 120 Hz against a 29.97 fps camera rolls bands of `rows` px across the picture; their
    phase advances by `step` of a band per sample (a sample lands within a camera frame of its time)."""
    rng = np.random.default_rng(seed)
    y = np.arange(H, dtype=np.float32)[:, None, None]
    for i, frame in enumerate(frames):
        phase = step * i + jitter * rng.uniform(-1, 1)
        yield np.clip(frame.astype(np.float32) * (1 + amp * np.sin(2 * np.pi * (y / rows + phase))), 0, 255).astype(np.uint8)


@pytest.mark.parametrize("amp,rows,step,person,seed", [
    (0.1, 160, 0.13, 0.5, 1), (0.1, 160, 0.13, 0.5, 2), (0.05, 100, 0.2, 0.5, 1), (0.1, 120, 0.12, 0.5, 1), (0.1, 240, 0.1, 1.0, 3),
])
def test_rolling_light_bands_over_a_still_candidate_are_not_a_loop(amp, rows, step, person, seed):
    assert starts(_run(_rolling_bands(_person_frames(180, person, seed), amp, rows, step, seed))) == [], (amp, rows, step)


def test_a_replay_is_still_looped_when_both_motion_tests_see_it_move():
    # The person in a replay moves with and without each row's brightness: the row-free motion test lets it through.
    clip = list(_person_frames(10, 25.0, 11))
    assert starts(_run(_replay(clip, 120, 6, sigma=3, shift=1.0))) == ["looped"]


def test_the_loop_area_ignores_a_brightness_profile_down_the_rows():
    rng = np.random.default_rng(1)
    still = _person(_background(1), W / 2, H / 2 - 20)
    banded = next(_rolling_bands([still], 0.1, 160, 0.13, 1))
    plain, rolled = (stall.flat_area(stall.smooth(stall.thumbnail(f.astype(np.uint8)))) for f in (still, banded))
    assert float(np.abs(plain - rolled).mean()) < 0.5 * stall.LOOP_BLOCK_MOTION


# ---------------------------------------------------------------- a change of resolution


def _still(gain=1.0):
    return (_person(_background(1), W / 2, H / 2 - 20) * gain).astype(np.float32)


def test_a_camera_that_switches_resolution_to_a_shutter_is_dark():
    # r7/probe2.py: lit at 640x480 for 10 s, then back at 1280x720 showing black (a privacy shutter).
    rng = np.random.default_rng(2)
    frames = [_noisy(_still(), rng, 3) for _ in range(10)] + [np.zeros((720, 1280, 3), np.uint8)] * 30
    assert starts(_run(frames)) == ["dark"]


def test_a_dim_still_across_a_resolution_switch_is_frozen():
    rng = np.random.default_rng(2)
    dim = _still(0.35)
    frames = [_noisy(dim, rng, 1.5) for _ in range(10)] + [_noisy(cv2.resize(dim, (1280, 720)), rng, 1.5) for _ in range(40)]
    assert starts(_run(frames)) == ["frozen"]


def test_switching_resolution_does_not_restart_the_frozen_time():
    # A still photo whose camera switches between 4:3 and 16:9 every 15 s is still frozen at 20 s, from its start.
    rng = np.random.default_rng(3)
    wide = cv2.resize(_still(), (1280, 720))
    frames = [_noisy(_still() if (i // 15) % 2 == 0 else wide, rng, 3) for i in range(40)]
    out = _run(frames)
    assert starts(out) == ["frozen"]
    assert out[0].started_at == T0


# ---------------------------------------------------------------- the low-contrast skip is for dark pictures only


def _washed_out(seconds, gain, flat, sigma, quality=None, seed=1):
    """redteam7/flat2.py, r7/probe1.py: a still with its contrast lowered (a faded print, the camera's contrast turned
    down) by `flat` about its mean, scaled by `gain`, with noise and optionally JPEG."""
    rng = np.random.default_rng(seed)
    photo = _still()
    photo = (photo - photo.mean()) * flat + photo.mean()
    photo = photo * gain
    for _ in range(seconds):
        frame = _noisy(photo, rng, sigma)
        yield _jpeg(frame, quality) if quality else frame


@pytest.mark.parametrize("gain,flat,sigma,quality", [
    (1.0, 0.5, 8, 75), (1.0, 0.5, 8, 85), (1.0, 0.6, 10, 80), (0.7, 0.7, 10, 80),  # flat2.py
    (1.0, 0.4, 6, None), (1.0, 0.5, 6, None), (1.0, 0.3, 4, None),                 # probe1.py
])
def test_a_washed_out_still_in_normal_light_is_frozen(gain, flat, sigma, quality):
    out = _run(_washed_out(40, gain, flat, sigma, quality))
    assert starts(out) == ["frozen"], (gain, flat, sigma, quality)
    assert out[0].started_at == T0


def test_only_a_dark_picture_skips_the_frozen_check():
    assert 50 <= stall.FROZEN_DARK_MEAN <= 80
    flat = np.full((90, 160), 120, np.float32) + np.random.default_rng(0).normal(0, 4, (90, 160)).astype(np.float32)
    earlier = flat + np.random.default_rng(1).normal(0, 4, (90, 160)).astype(np.float32)
    assert not stall.low_contrast(stall.smooth(flat), stall.smooth(earlier))
    assert stall.low_contrast(stall.smooth(flat * 0.4), stall.smooth(earlier * 0.4))
