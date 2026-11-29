"""#143 (round-9 red team, r9rt/shapes_time.py; round-9 judge, r9py/cycle.py, sparse.py, demo.py): the frozen check.

- A still cycling through 4, 13 or 16 resolutions (a modified client stretching it by a few pixels each second) was never
  compared: a shape with no comparison state (new, evicted at FROZEN_SHAPES, or not seen for 12 s) compared nothing, and
  nothing reset or advanced the frozen time. A sample whose shape has no state is now compared with the previous sample
  on a fixed-size canonical thumbnail: static carries the frozen time on, a change is not judged (only a change within
  one shape resets the time).
- A still sampled every 13 s was never judged: the shape's state expired after 12 s. The expiry is removed: a shape's
  latest sample is compared whatever its age (gaps over GAP_RESET_MS start over).
- Tests for the round-8 mutation survivors: evict_newest, centre_nearest, skip_on_averaged and no_expiry.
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


def _still():
    return _person(_background(1), W / 2, H / 2 - 20).astype(np.uint8)


def _cycling(sizes, slot_ms, gap_ms, seed, seconds=150):
    """r9rt/shapes_time.py: the client changes the published resolution every `slot_ms` through `sizes`, on its own
    timetable; the worker samples at its own jittered gaps (`gap_ms`: low, high)."""
    rng = np.random.default_rng(seed)
    still = _still()
    frames = {size: cv2.resize(still, size) for size in sizes}
    monitor = ContentMonitor(S, "TR", "laptop:camera")
    out, t = [], 0
    while t < seconds * 1000:
        out += monitor.observe(T0 + t, _noisy(frames[sizes[(t // slot_ms) % len(sizes)]], rng, 3), True)
        t += int(rng.uniform(*gap_ms))
    return out


STRETCHED = {n: [(640, 480 + 4 * k) for k in range(n)] for n in (4, 13, 16)}
MIXED = [(640, 480), (640, 360), (640, 400), (640, 640), (1280, 720), (320, 240), (800, 450)]


# ---------------------------------------------------------------- a still cycling through resolutions


@pytest.mark.parametrize("n", [4, 13, 16])
@pytest.mark.parametrize("slot,gap", [(1000, (1000, 1300)), (900, (1000, 2000)), (1000, (3375, 5000)), (4700, (5000, 5001))])
def test_a_still_cycling_through_resolutions_is_frozen(n, slot, gap):
    # Sampling at 1-2 s and backed off to 3.4-5 s, on a timetable of its own.
    out = _cycling(STRETCHED[n], slot, gap, seed=n)
    assert starts(out) == ["frozen"], (n, slot, gap)
    assert out[0].started_at <= T0 + 15_000


@pytest.mark.parametrize("gap", [(1000, 1300), (3375, 5000)])
def test_a_still_cycling_through_aspect_ratios_is_frozen(gap):
    # 4:3, 16:9, 16:10, 1:1 and others, each the whole still stretched to it.
    assert starts(_cycling(MIXED, 1000, gap, seed=1)) == ["frozen"]


def test_three_shapes_at_backed_off_sampling_are_frozen():
    # r9rt/shapes.py: three shapes in turn at 5 s sampling come back after 15 s, past the shapes' own comparison.
    rng = np.random.default_rng(1)
    still = _still()
    sizes = [(640, 480), (640, 360), (640, 400)]
    assert starts(_run([_noisy(cv2.resize(still, sizes[i % 3]), rng, 3) for i in range(40)], step=5000)) == ["frozen"]


def test_different_resolutions_are_compared_on_the_canonical_thumbnail():
    still = _still()
    large = stall.canonical_thumbnail(stall.frozen_thumbnail(still))
    for size in [(640, 532), (1280, 720), (320, 240), (96, 72)]:
        for interpolation in (cv2.INTER_AREA, cv2.INTER_NEAREST):
            small = stall.canonical_thumbnail(stall.frozen_thumbnail(cv2.resize(still, size, interpolation=interpolation)))
            assert small.shape == large.shape == stall.CANONICAL_SIZE[::-1]
            if interpolation == cv2.INTER_AREA:
                assert stall.static(small, large), size
    moved = stall.canonical_thumbnail(stall.frozen_thumbnail(_person(_background(1), W / 2 + 40, H / 2 - 20).astype(np.uint8)))
    assert not stall.static(moved, large)


# ---------------------------------------------------------------- honest resolution switches

SIMULCAST = [(640, 480), (320, 240), (160, 120)]


@pytest.mark.parametrize("every", [1, 3])
@pytest.mark.parametrize("amp,seed", [(0.5, 1), (1.0, 2)])
def test_a_person_on_a_switching_simulcast_layer_is_not_frozen(every, amp, seed):
    # A layer switch on every sample (far more than LiveKit ever does) or every third sample.
    frames = [cv2.resize(f, SIMULCAST[(i // every) % 3], interpolation=cv2.INTER_AREA) for i, f in enumerate(_person_frames(120, amp, seed))]
    assert starts(_run(frames)) == []


def test_a_person_switching_between_two_aspect_ratios_and_layers_is_not_frozen():
    # Three shapes (4:3 and 16:9 at two layers) in turn: each is compared with its own samples.
    sizes = [(640, 480), (640, 360), (320, 180)]
    frames = [cv2.resize(f, sizes[i % 3], interpolation=cv2.INTER_AREA) for i, f in enumerate(_person_frames(120, 0.5, 3))]
    assert starts(_run(frames)) == []


@pytest.mark.parametrize("gain,sigma,amp", [(0.6, 8, 0.5), (0.35, 6, 0.5)])
def test_a_person_in_a_dim_room_on_a_switching_layer_is_not_frozen(gain, sigma, amp):
    frames = [cv2.resize(f.astype(np.uint8), SIMULCAST[i % 2], interpolation=cv2.INTER_AREA) for i, f in enumerate(_dim_person(120, amp, 1, gain, sigma))]
    assert starts(_run(frames)) == []


# ---------------------------------------------------------------- sparse samples


@pytest.mark.parametrize("step", [13_000, 30_000, 55_000])
def test_a_still_sampled_every_13_s_or_more_is_frozen(step):
    # r9py/sparse.py: the previous sample is compared whatever its age (gaps up to GAP_RESET_MS are unchanged time).
    rng = np.random.default_rng(1)
    out = _run([_noisy(_still(), rng, 3) for _ in range(6)], step=step)
    assert starts(out) == ["frozen"]
    assert out[0].started_at == T0
    assert out[0].details["sample_gap_ms"] == step


def test_a_person_sampled_every_13_s_is_not_frozen():
    frames = list(_person_frames(120, 0.5, 4))[::13]
    assert starts(_run(frames, step=13_000)) == []


# ---------------------------------------------------------------- the round-8 mutation survivors


def _drifting(seconds, start, speed, seed):
    """A person drifting slowly sideways (speed px/s, no sway): each sample barely differs from the one before."""
    rng = np.random.default_rng(seed)
    bg = _background(seed)
    for i in range(seconds):
        yield _noisy(_person(bg.copy(), start + speed * i, H / 2 - 20), rng, 3)


def test_a_slow_drift_on_a_fourth_shape_is_compared_with_its_reference():
    # evict_newest: after three other shapes the camera settles on a fourth. Its own references (5-10 s earlier) must be
    # kept: a person drifting 0.25 px/s barely changes from one sample to the next and only shows against them.
    frames = list(_drifting(90, W / 2, 0.25, 5))
    sized = [cv2.resize(f, (w, 480)) for f, w in zip(frames[:3], (640, 600, 560))] + [cv2.resize(f, (520, 480)) for f in frames[3:]]
    assert starts(_run(sized)) == []
    assert starts(_run(frames)) == []  # the same at one shape


def test_a_still_face_with_an_animated_corner_is_frozen_in_the_centre():
    # centre_nearest: the centre is compared on the area-averaged thumbnail; on the nearest-pixel one its noise hides it.
    rng = np.random.default_rng(5)
    still = _still().astype(np.float32)
    frames = []
    for _ in range(40):
        frame = still.copy()
        frame[20:120, 20:140] = rng.integers(0, 255, (100, 120, 1))  # an animated patch in a corner
        frames.append(_noisy(frame, rng, 3))
    out = _run(frames)
    assert starts(out) == ["frozen"]
    assert out[0].details.get("region") == "centre"
    # ... also cycling through more resolutions than are kept: the centre is compared on the canonical thumbnail too
    # (here a screen at the side flickers across a fifth of the picture, so the whole picture is never static).
    frames = []
    for i in range(40):
        frame = still.copy()
        frame[:, :130] = rng.integers(0, 255)
        frames.append(_noisy(cv2.resize(frame, STRETCHED[13][i % 13]), rng, 3))
    out = _run(frames)
    assert starts(out) == ["frozen"]
    # A flat strip that only changes brightness is explained as light by the photometric match (#148), so the
    # whole picture may be judged static rather than only its centre: either way the still is frozen.
    assert out[0].details.get("region") in (None, "centre")


def test_a_dark_noisy_still_is_not_judged():
    # skip_on_averaged: the low-contrast skip (#138) is decided on the nearest-pixel thumbnail's noise. A dark still
    # through that much noise is not told from a person sitting still in the dark (the dark check and the quality
    # signals cover it); on the averaged thumbnail the noise would be four times smaller and it would be frozen.
    assert starts(_run(list(_dim_still(40, 0.35, 7)))) == []
    # ... also across resolution switches.
    frames = [cv2.resize(f, SIMULCAST[i % 2], interpolation=cv2.INTER_AREA) for i, f in enumerate(_dim_still(40, 0.35, 7))]
    assert starts(_run(frames)) == []
    # ... and through more sizes than are kept: the canonical comparison applies the same skip.
    frames = [cv2.resize(f, STRETCHED[13][i % 13]) for i, f in enumerate(_dim_still(40, 0.35, 7))]
    assert starts(_run(frames)) == []


@pytest.mark.parametrize("seed", [1, 2])
def test_a_person_on_a_switching_layer_at_backed_off_sampling_is_not_frozen(seed):
    # no_expiry (the 12 s shape expiry, now removed): at 5 s sampling a layer comes back after 10-15 s or more. Its own
    # earlier sample is still compared, whatever its age; with the expiry the sample had only the canonical comparison,
    # which a person's small movements pass now and then and whose changes are not judged.
    order = np.random.default_rng(seed).integers(0, 3, 100)
    frames = [cv2.resize(f, SIMULCAST[int(order[i])], interpolation=cv2.INTER_AREA)
              for i, f in enumerate(list(_person_frames(300, 1.0, seed))[::5])]
    assert starts(_run(frames, step=5000)) == []


@pytest.mark.parametrize("interpolation", [cv2.INTER_NEAREST, cv2.INTER_LINEAR, cv2.INTER_CUBIC])
def test_a_still_cycling_through_small_aliased_resolutions_is_frozen(interpolation):
    # Resampled to small sizes without averaging, a still keeps differences no blur removes: such a change is not judged,
    # and a change of resolution never resets the frozen time.
    rng = np.random.default_rng(3)
    still = _still()
    sizes = [(640, 480), (200, 150), (120, 90), (96, 72), (160, 120), (640, 360)]
    frames = {size: cv2.resize(still, size, interpolation=interpolation) for size in sizes}
    assert starts(_run([_noisy(frames[sizes[i % len(sizes)]], rng, 3) for i in range(60)])) == ["frozen"]
    # Two shapes in turn, one of them small and aliased: each shape is compared with its own samples.
    assert starts(_run([_noisy(frames[sizes[2 * (i % 2)]], rng, 3) for i in range(40)])) == ["frozen"]


def test_a_change_across_a_resolution_switch_does_not_reset_the_frozen_time():
    # A still through five sizes, one of them cropped (zoomed in): the canonical comparison into and out of it changes.
    # That is not judged; the time carries on, and the cropped size is compared with its own earlier samples.
    rng = np.random.default_rng(4)
    still = _still()
    frames = [cv2.resize(still, size) for size in [(640, 480), (640, 484), (640, 488), (640, 492)]]
    frames.append(cv2.resize(still[60:420, 80:560], (480, 360)))
    assert not stall.static(stall.canonical_thumbnail(stall.frozen_thumbnail(frames[-1])), stall.canonical_thumbnail(stall.frozen_thumbnail(still)))
    out = _run([_noisy(frames[i % 5], rng, 3) for i in range(60)])
    assert starts(out) == ["frozen"]
    assert "region" not in out[0].details  # the whole picture, not only its centre
