"""#148 item 3 (round-10 red team, r10me/jitter*.py) and #149 item 1: the frozen check.

- A still with a photometric change on every sample (gamma alternating by 0.1 or more, switching every 3-5 s or random;
  a white balance of +-15 %; a gain of +-25 %; light blobs; a left-right gradient flipping sign) was never frozen: each
  comparison saw most of the picture change. Each comparison now first matches the earlier thumbnail to the newer one
  photometrically (photometric_match(): a tone curve and an illumination field); a difference explained by them alone is
  static. A person's small movements, which move edges, are not explained by them.
- On the canonical (no-state) path the low-contrast skip took its noise from nearest-pixel canonicals of different
  resolutions, where a grainy or finely patterned still aliases into a large "noise", and the skip reset the frozen time:
  a dim grainy still or a 1-px checker cycling through 4 or 16 sizes was never frozen. The skip there now takes its noise
  from the area-averaged canonicals and means "not judged" (no reset).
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


def _still(gain=1.0):
    return _person(_background(1), W / 2, H / 2 - 20) * gain


# Photometric changes per sample (r10me/jitter.py): f is the still (float32 BGR), i the sample number.
def _gamma(amount, period=1):
    return lambda f, rng, i: 255 * (f / 255) ** (1 + amount * (1 if (i // period) % 2 else -1))


def _gamma_random(amount):
    return lambda f, rng, i: 255 * (f / 255) ** (1 + rng.uniform(-amount, amount))


def _gain(amount):
    return lambda f, rng, i: (f - 120) * (1 + amount * (1 if i % 2 else -1)) + 120


def _white_balance(amount):
    return lambda f, rng, i: f * (1 + rng.uniform(-amount, amount, 3))[None, None, :]


def _gradient(amount):
    def transform(f, rng, i):
        return f + np.linspace(-amount, amount, f.shape[1], dtype=np.float32)[None, :, None] * (1 if i % 2 else -1)
    return transform


def _gain_gradient(amount):
    """A gain varying from 1 - amount to 1 + amount across the picture, flipping sign on every sample."""
    def transform(f, rng, i):
        return f * (1 + np.linspace(-amount, amount, f.shape[1], dtype=np.float32)[None, :, None] * (1 if i % 2 else -1))
    return transform


def _blobs(amount, scale):
    """A fresh low-frequency light field on every sample: random levels on a grid `scale` frame pixels apart."""
    def transform(f, rng, i):
        h, w = f.shape[:2]
        small = rng.normal(0, amount, (max(1, h // scale), max(1, w // scale))).astype(np.float32)
        return f + cv2.resize(small, (w, h), interpolation=cv2.INTER_CUBIC)[..., None]
    return transform


def _combined():
    gamma, balance, gradient = _gamma_random(0.2), _white_balance(0.15), _gradient(20)
    return lambda f, rng, i: gradient(balance(gamma(f, rng, i), rng, i), rng, i)


JITTER = {
    "gamma alternating 0.1": _gamma(0.1), "gamma alternating 0.2": _gamma(0.2), "gamma alternating 0.3": _gamma(0.3),
    "gamma 0.1 every 3 s": _gamma(0.1, 3), "gamma 0.15 every 5 s": _gamma(0.15, 5),
    "random gamma 0.15": _gamma_random(0.15), "random gamma 0.3": _gamma_random(0.3),
    "white balance 15 %": _white_balance(0.15), "white balance 20 %": _white_balance(0.2),
    "gain 25 %": _gain(0.25), "gain 40 %": _gain(0.4),
    "flipping gradient 20": _gradient(20), "flipping gradient 40": _gradient(40), "flipping gain gradient 20 %": _gain_gradient(0.2),
    "light blobs 10 / 160 px": _blobs(10, 160),
    "gamma, white balance and gradient": _combined(),
}
# Known misses (docs/detection-limits.md): light patterns redrawn on every sample at about an eighth of the frame or finer
# and a few grey levels or more (_blobs(8, 80), _blobs(10, 40)), or broad and strong (_blobs(20, 160)); gamma swinging by
# 0.4 or the white balance by 30 % on every sample.
FOUR = [(640, 480 + 4 * k) for k in range(4)]


def _jittered(transform, seconds=60, sizes=((W, H),), seed=0, gain=1.0, sigma=3):
    rng = np.random.default_rng(seed)
    still = _still(gain)
    for i in range(seconds):
        size = sizes[i % len(sizes)]
        frame = still if size == (W, H) else cv2.resize(still, size, interpolation=cv2.INTER_AREA)
        yield _noisy(np.clip(transform(frame.astype(np.float32), rng, i), 0, 255), rng, sigma)


# ---------------------------------------------------------------- photometric jitter on a still


@pytest.mark.parametrize("name", list(JITTER))
def test_a_still_with_photometric_jitter_is_frozen(name):
    out = _run(_jittered(JITTER[name]))
    assert starts(out)[:1] == ["frozen"], name
    assert out[0].started_at <= T0 + 5_000


@pytest.mark.parametrize("name", ["gamma alternating 0.2", "random gamma 0.3", "white balance 15 %", "gain 25 %",
                                  "flipping gradient 20", "light blobs 10 / 160 px"])
def test_a_still_with_photometric_jitter_cycling_resolutions_is_frozen(name):
    # Four resolutions in turn (at most FROZEN_SHAPES are kept: the canonical comparison too).
    assert starts(_run(_jittered(JITTER[name], sizes=FOUR)))[:1] == ["frozen"], name
    sixteen = [(640, 480 + 4 * k) for k in range(16)]
    assert starts(_run(_jittered(JITTER[name], sizes=sixteen)))[:1] == ["frozen"], name


@pytest.mark.parametrize("name", ["gamma alternating 0.2", "random gamma 0.3", "gain 25 %"])
def test_a_dim_still_with_photometric_jitter_is_frozen(name):
    # A dim still with little noise is judged (#138); jitter must not inflate its noise into the low-contrast skip.
    assert starts(_run(_jittered(JITTER[name], gain=0.35, sigma=1)))[:1] == ["frozen"], name


def test_photometric_match_explains_tone_and_light_but_not_movement():
    rng = np.random.default_rng(3)
    still = _still().astype(np.float32)

    def thumb(frame):
        return stall.smooth(stall.frozen_thumbnail(_noisy(np.clip(frame, 0, 255), rng, 3)))

    earlier = thumb(still)
    for transform in (_gamma(0.3), _gain(0.3), _white_balance(0.2), _gradient(30)):
        newer = thumb(transform(still.copy(), rng, 1))
        assert not stall.static(newer, earlier)
        assert stall.static(newer, stall.photometric_match(newer, earlier))
    # A person moved by a pixel: no tone curve or light field explains it.
    moved = thumb(_person(_background(1), W / 2 + 1, H / 2 - 20))
    assert not stall.static(moved, stall.photometric_match(moved, earlier))


# ---------------------------------------------------------------- honest people stay unfrozen


@pytest.mark.parametrize("gain,sigma,seed", [(0.6, 8, 1), (0.35, 6, 3)])
def test_photometric_matching_keeps_a_dim_persons_movements(gain, sigma, seed):
    # The light field is estimated on the flat part of the picture only: a person's movements show at edges, and a field
    # fitted there too would absorb half of them in a dim noisy room (#140).
    raw, matched, previous = [], [], None
    for frame in _dim_person(40, 0.5, seed, gain, sigma):
        thumb = stall.smooth(stall.frozen_thumbnail(frame.astype(np.uint8)))
        if previous is not None:
            raw.append(stall.changed_fraction(thumb, previous))
            matched.append(stall.changed_fraction(thumb, stall.photometric_match(thumb, previous)))
        previous = thumb
    assert np.median(matched) >= 0.8 * np.median(raw), (np.median(matched), np.median(raw))
    assert np.mean(matched) >= 0.8 * np.mean(raw), (np.mean(matched), np.mean(raw))



@pytest.mark.parametrize("amp,seed", [(0.25, 1), (0.25, 2), (0.5, 3), (0.5, 4)])
def test_a_person_sitting_still_is_not_frozen(amp, seed):
    assert starts(_run(_person_frames(150, amp, seed))) == []


@pytest.mark.parametrize("gain,sigma", [(0.6, 8), (0.6, 10), (0.5, 6), (0.7, 6), (1.0, 8)])
def test_a_person_in_a_dim_noisy_room_is_not_frozen(gain, sigma):
    # #140: area averaging made them pass; the normalisation must not erase their movements.
    for seed in (1, 2):
        assert starts(_run(_dim_person(120, 0.5, seed, gain, sigma))) == [], (gain, sigma, seed)


def test_a_person_under_changing_light_is_not_frozen():
    # A light changing on every sample over a person: their movements still show once the light is matched.
    rng = np.random.default_rng(9)
    frames = [np.clip(_gamma(0.2)(f.astype(np.float32), rng, i), 0, 255).astype(np.uint8)
              for i, f in enumerate(_person_frames(120, 0.5, 5))]
    assert starts(_run(frames)) == []


def _rolling(frames, amp, rows, step, seed):
    """r7/probe5.py: a light flickering at 120 Hz against a 29.97 fps camera rolls bands down the picture."""
    rng = np.random.default_rng(seed)
    y = np.arange(H, dtype=np.float32)[:, None, None]
    for i, frame in enumerate(frames):
        phase = step * i + 0.004 * rng.uniform(-1, 1)
        yield np.clip(frame.astype(np.float32) * (1 + amp * np.sin(2 * np.pi * (y / rows + phase))), 0, 255).astype(np.uint8)


@pytest.mark.parametrize("amp,rows,step,seed", [(0.1, 120, 0.12, 1), (0.05, 100, 0.2, 1), (0.1, 160, 0.13, 2)])
def test_a_person_under_rolling_light_bands_is_not_frozen(amp, rows, step, seed):
    # What the match leaves of the bands is change, not noise: it must not raise the change level over the person's movements.
    assert starts(_run(_rolling(_person_frames(120, 0.5, seed), amp, rows, step, seed))) == []


def test_a_still_candidate_under_changing_light_is_frozen_but_their_movement_ends_it():
    # A real lighting change with a still candidate counts as static (the candidate is still)...
    rng = np.random.default_rng(4)
    frames = [_noisy(np.clip(_gain(0.2)(_still(), rng, i), 0, 255), rng, 3) for i in range(30)]
    frames += list(_person_frames(30, 25.0, 6))  # ... until they move.
    out = _run(frames)
    assert [(f.phase, (f.details or {}).get("reason")) for f in out] == [("start", "frozen"), ("end", None)]


# ---------------------------------------------------------------- #149: the canonical low-contrast skip


def _grain(sigma, gain):
    grain = np.random.default_rng(5).normal(0, sigma, (H, W, 1))
    return np.clip(_still(gain) + grain, 0, 255).astype(np.uint8)


def _checker():
    yy, xx = np.mgrid[0:H, 0:W]
    return np.clip(_still(0.5) + 60 * ((xx + yy) % 2)[..., None], 0, 255).astype(np.uint8)


def _cycled(still, sizes, seconds=90):
    rng = np.random.default_rng(1)
    frames = {size: cv2.resize(still, size, interpolation=cv2.INTER_AREA) for size in sizes}
    return [_noisy(frames[sizes[i % len(sizes)]], rng, 3) for i in range(seconds)]


@pytest.mark.parametrize("n", [4, 16])
def test_a_dim_grainy_still_cycling_resolutions_is_frozen(n):
    # r10j/grain.py: grain of sigma 20 at x0.5 aliases differently at each size on the nearest-pixel canonicals.
    sizes = [(640, 480 + 4 * k) for k in range(n)]
    assert starts(_run(_cycled(_grain(20, 0.5), sizes))) == ["frozen"]


@pytest.mark.parametrize("n", [4, 16])
def test_a_fine_checker_still_cycling_resolutions_is_frozen(n):
    # r10j/chk.py: a 1-px checker.
    sizes = [(640, 480 + 4 * k) for k in range(n)]
    assert starts(_run(_cycled(_checker(), sizes))) == ["frozen"]


def test_the_canonical_low_contrast_skip_never_resets_the_frozen_time(monkeypatch):
    # A skipped canonical comparison is "not judged": the frozen time a same-shape comparison started carries on.
    still = _grain(20, 0.5)
    rng = np.random.default_rng(2)
    monitor = ContentMonitor(S, "TR", "laptop:camera")
    for i in range(6):
        monitor.observe(T0 + i * 1000, _noisy(still, rng, 3), True)
    since = monitor.unchanged_since
    assert since is not None
    monkeypatch.setattr(stall, "low_contrast", lambda *args, **kwargs: True)
    monitor.observe(T0 + 6000, _noisy(cv2.resize(still, (640, 500)), rng, 3), True)  # a new shape: canonical path
    assert monitor.unchanged_since == since


@pytest.mark.parametrize("gain,sigma", [(0.6, 8), (0.35, 6), (0.35, 8)])
def test_a_person_in_a_dark_noisy_room_cycling_resolutions_is_not_frozen(gain, sigma):
    # The dark noisy honest room stays unjudged on the canonical path (its noise, measured on the averaged canonicals and
    # scaled to the nearest-pixel thumbnail's, is as large as before).
    sizes = [(640, 480 + 4 * k) for k in range(13)]
    frames = [cv2.resize(f.astype(np.uint8), sizes[i % 13], interpolation=cv2.INTER_AREA) for i, f in enumerate(_dim_person(120, 0.5, 1, gain, sigma))]
    assert starts(_run(frames)) == []
