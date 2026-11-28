"""#140 (round-8 Python judge, r8py/dim2.py and alt.py): the worker side.

- Dim, noisy room: an honest candidate at brightness x0.6-0.65 (a thumbnail mean of 70-85, just above FROZEN_DARK_MEAN,
  or a contrast just above FROZEN_MIN_CONTRAST) with sensor noise of sigma 8-10 and 0.5-1 px of movement was judged,
  and their movements stayed below the noise of the nearest-pixel thumbnail: frozen. No skip rule on brightness,
  contrast and noise tells them from a washed-out still in normal light (mean 75, contrast 9, SNR 4.4), which must stay
  frozen. The frozen check now compares area-averaged thumbnails (frozen_thumbnail()): each thumbnail pixel averages
  the frame pixels it covers, so the sensor noise drops about fourfold while an edge moves just as far.
- A still alternating between two shapes (4:3 and 16:9) on every sample dropped the earlier thumbnails at every change,
  so it was never compared, and never frozen. The comparison state is now kept per thumbnail shape.
"""
from __future__ import annotations

import cv2
import numpy as np
import pytest

from ai_worker import stall
from ai_worker.findings import STREAM_STALLED
from ai_worker.stall import ContentMonitor
from test_ai_worker_133 import _background, _noisy, _person, _person_frames
from test_ai_worker_138 import _dim_person, _dim_still
from test_ai_worker_139 import _washed_out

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


# ---------------------------------------------------------------- an honest candidate in a dim, noisy room


@pytest.mark.parametrize("gain,sigma,amp,seed,down", [
    # r8py/dim2.py cases that were frozen (thumbnail mean 70-83, contrast 11.6-13, SNR 5-6.7).
    (0.6, 8, 0.5, 3, False), (0.6, 8, 0.5, 4, False), (0.6, 10, 0.5, 5, False), (0.6, 10, 0.5, 6, False),
    (0.6, 10, 1.0, 4, False), (0.65, 10, 1.0, 2, False), (0.65, 10, 1.0, 4, False),
    (0.6, 10, 1.0, 2, True), (0.6, 10, 1.0, 6, True),
])
def test_an_honest_person_in_a_dim_noisy_room_is_not_frozen(gain, sigma, amp, seed, down):
    assert starts(_run(_dim_person(100, amp, seed, gain, sigma, down))) == [], (gain, sigma, amp, seed, down)


def test_a_still_in_the_same_dim_noisy_room_is_still_frozen():
    # The same picture without the person's movements: frozen from its start.
    rng = np.random.default_rng(4)
    photo = _person(_background(4), W / 2, H / 2 - 20) * 0.6
    out = _run([_noisy(photo, rng, 8) for _ in range(40)])
    assert starts(out) == ["frozen"]
    assert out[0].started_at == T0


def test_the_frozen_comparison_averages_the_noise_away():
    # A 640-pixel frame of noise (sigma 10) is averaged over 4 x 4 pixels: its thumbnail's noise is about a quarter of
    # the nearest-pixel thumbnail's.
    frame = np.random.default_rng(0).normal(128, 10, (480, 640)).clip(0, 255).astype(np.uint8)
    averaged, nearest = stall.frozen_thumbnail(frame), stall.thumbnail(frame)
    assert averaged.shape == nearest.shape == (120, 160)
    assert float(averaged.std()) < 0.35 * float(nearest.std())
    small = np.full((90, 120), 100, np.uint8)  # no wider than the thumbnail: unchanged
    assert np.array_equal(stall.frozen_thumbnail(small), stall.thumbnail(small))
    assert stall.frozen_thumbnail(None) is None


def test_the_loop_checks_keep_the_nearest_pixel_thumbnail():
    # Only the frozen comparison is averaged: the poses (one-axis test) and loop areas are tuned on the nearest-pixel one.
    frame = _noisy(_person(_background(1), W / 2, H / 2 - 20), np.random.default_rng(0), 8)
    monitor = ContentMonitor(S, "TR", "laptop:camera")
    monitor.observe(T0, frame, True)
    blurred = stall.smooth(stall.thumbnail(frame))
    assert np.array_equal(monitor.poses[0][1], stall.pose(stall.centre(blurred)))
    assert np.array_equal(monitor.areas[0][1], stall.loop_area(blurred).astype(np.float16))


@pytest.mark.parametrize("gain,flat,sigma,quality", [(1.0, 0.6, 10, 80), (0.7, 0.7, 10, 80), (1.0, 0.4, 6, None)])
def test_washed_out_stills_are_still_frozen(gain, flat, sigma, quality):
    out = _run(_washed_out(40, gain, flat, sigma, quality))
    assert starts(out) == ["frozen"], (gain, flat, sigma, quality)


@pytest.mark.parametrize("gain,sigma", [(0.35, 2), (0.2, 1), (1.0, 15)])
def test_dim_or_noisy_stills_are_still_frozen(gain, sigma):
    assert starts(_run(_dim_still(40, gain, sigma))) == ["frozen"], (gain, sigma)


# ---------------------------------------------------------------- a still alternating between shapes


def _still():
    return _person(_background(1), W / 2, H / 2 - 20).astype(np.uint8)


@pytest.mark.parametrize("size,every", [((640, 360), 1), ((640, 500), 1), ((1280, 720), 2)])
def test_a_still_alternating_its_shape_is_frozen(size, every):
    # r8py/alt.py: 4:3 and 16:9 (or 640x480 and 640x500) on every sample, or every other sample.
    rng = np.random.default_rng(1)
    still = _still()
    other = cv2.resize(still, size)
    out = _run([_noisy(still if (i // every) % 2 == 0 else other, rng, 3) for i in range(60)])
    assert starts(out) == ["frozen"], (size, every)
    assert out[0].started_at <= T0 + 2_000


def test_a_person_alternating_shapes_is_not_frozen():
    # A moving person on a camera alternating between 4:3 and 16:9: each shape is compared with its own earlier samples.
    out = _run([f if i % 2 == 0 else cv2.resize(f, (640, 360)) for i, f in enumerate(_person_frames(90, 1.0, 5))])
    assert starts(out) == []


def test_a_shape_seen_long_ago_does_not_carry_its_time():
    # A still at 4:3 for 3 s, then the person moving at 16:9 for 15 s, then the same still at 4:3: frozen only from
    # the switch back, not from the first 4:3 samples (the 4:3 state from before is too old to compare with).
    rng = np.random.default_rng(2)
    still = _still()
    moving = [cv2.resize(f, (640, 360)) for f in _person_frames(15, 1.0, 5)]
    frames = [_noisy(still, rng, 3) for _ in range(3)] + moving + [_noisy(still, rng, 3) for _ in range(40)]
    out = _run(frames)
    assert starts(out) == ["frozen"]
    assert out[0].started_at >= T0 + 17_000


def test_the_comparison_state_is_kept_for_a_few_shapes_only():
    monitor = ContentMonitor(S, "TR", "laptop:camera")
    rng = np.random.default_rng(3)
    for i, width in enumerate((640, 600, 560, 520, 480, 440)):
        monitor.observe(T0 + i * 1000, _noisy(cv2.resize(_still(), (width, 480)), rng, 3), True)
    assert len(monitor.shapes) <= stall.FROZEN_SHAPES


def test_a_resolution_switch_to_a_shutter_is_still_dark():
    # r7/probe2.py: lit at 640x480, then black at 1280x720.
    rng = np.random.default_rng(2)
    frames = [_noisy(_still(), rng, 3) for _ in range(10)] + [np.zeros((720, 1280, 3), np.uint8)] * 30
    assert starts(_run(frames)) == ["dark"]
