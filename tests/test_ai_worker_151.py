"""#151 items 1 and 4 (round-11 red team, r11j/shift.py, pair.py, fp1.py) and #152 F1: the frozen check.

- Item 1: a still shifted by a random +-0.5 to 2 px on every sample (a virtual camera's "shake" filter, a printed photo
  held up), or rotated by +-0.5 degrees, was never frozen: every comparison saw its edges move. Each comparison now
  first registers the two thumbnails (register(): a translation per tile, one rigid warp fitted to them). When one warp
  explains every tile, the earlier thumbnail is warped onto the newer one before it is judged; a difference that one
  warp explains is a static scene. A person moves against a fixed background, so the tiles disagree and nothing is
  warped (nor matched photometrically: a moving person is change, #152 F1).
- Item 4: in a low-texture scene the photometric match absorbed 1-1.5 px head shifts (the smallest counted shift rose
  from 1.0 to 1.5 px, and from 0.5 to 1.5 px vertically): a shift the tiles see is now change before any matching.
"""
from __future__ import annotations

import time

import cv2
import numpy as np
import pytest

from ai_worker import stall
from ai_worker.findings import STREAM_STALLED
from ai_worker.stall import ContentMonitor
from test_ai_worker_133 import _background, _noisy, _person, _person_frames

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
    return _person(_background(1), W / 2, H / 2 - 20)


def _shaken(seconds, shift, rotation=0.0, seed=1, sigma=2.0, still=None, sizes=None, gamma=0.0):
    """A still warped by a random shift (+-shift px on each axis) and rotation (+-rotation degrees) on every sample,
    with sensor noise; optionally resized through `sizes` (one per sample, cycling) and a random gamma (+-gamma)."""
    rng = np.random.default_rng(seed)
    still = _still() if still is None else still
    h, w = still.shape[:2]
    for i in range(seconds):
        move = cv2.getRotationMatrix2D((w / 2, h / 2), rng.uniform(-rotation, rotation), 1.0)
        move[:, 2] += rng.uniform(-shift, shift, 2)
        frame = cv2.warpAffine(still, move, (w, h), flags=cv2.INTER_LINEAR, borderMode=cv2.BORDER_REFLECT)
        if gamma:
            frame = 255 * (np.clip(frame, 0, 255) / 255) ** (1 + rng.uniform(-gamma, gamma))
        if sizes is not None:
            frame = cv2.resize(frame, sizes[i % len(sizes)], interpolation=cv2.INTER_AREA)
        yield _noisy(frame, rng, sigma)


@pytest.mark.parametrize("shift", [0.5, 1.0, 2.0])
def test_a_still_shaken_on_every_sample_is_frozen(shift):
    assert starts(_run(_shaken(45, shift))) == ["frozen"], shift


@pytest.mark.parametrize("seed", [1, 2])
def test_a_still_rotated_on_every_sample_is_frozen(seed):
    assert starts(_run(_shaken(45, 0.0, rotation=0.5, seed=seed))) == ["frozen"]


def test_a_still_shaken_and_rotated_with_gamma_jitter_is_frozen():
    assert starts(_run(_shaken(45, 1.0, rotation=0.3, gamma=0.1))) == ["frozen"]


def test_a_shaken_photograph_in_jpeg_is_frozen():
    rng = np.random.default_rng(5)
    room = _background(5)
    cv2.rectangle(room, (40, 300), (200, 470), (90, 60, 40), -1)  # furniture behind the candidate
    cv2.rectangle(room, (470, 40), (610, 160), (200, 200, 210), 3)
    photo = _person(room, W / 2, H / 2 - 20)
    frames = (cv2.imdecode(cv2.imencode(".jpg", f, [cv2.IMWRITE_JPEG_QUALITY, 80])[1], cv2.IMREAD_COLOR)
              for f in _shaken(45, 0.75, still=photo, seed=int(rng.integers(100))))
    assert starts(_run(frames)) == ["frozen"]


def test_a_shaken_still_cycling_resolutions_is_frozen():
    """The canonical path (#143): every sample a size with no state of its own."""
    sizes = [(640, 480), (800, 600), (960, 720), (1024, 768), (1280, 960)]
    assert starts(_run(_shaken(45, 1.0, sizes=sizes))) == ["frozen"]


# ---------------------------------------------------------------- honest people are never warped away


def _close_up(seconds, seed, plain=False, amp=1.0, sigma=3.0):
    """A person close to the camera (the face fills most of the frame): the head and the shoulders sway on their own
    (rhythmic, irregular), blinks and breathing, against a textured or a plain wall."""
    rng = np.random.default_rng(seed)
    bg = np.full((H, W, 3), 128, np.float32) if plain else _background(seed)
    head = body = breath = 0.0
    for _ in range(seconds):
        head += 2 * np.pi / (4.3 * rng.uniform(0.8, 1.2))
        body += 2 * np.pi / (6.1 * rng.uniform(0.8, 1.2))
        breath += 2 * np.pi / (3.7 * rng.uniform(0.8, 1.2))
        big = cv2.resize(bg, (W * 4, H * 4), interpolation=cv2.INTER_NEAREST)
        bx, by = 4 * (W / 2 + 0.7 * amp * np.sin(body)), 4 * (H + 40 - 1.5 * amp * np.sin(breath))
        cv2.ellipse(big, (int(bx), int(by)), (4 * 330, 4 * 170), 0, 180, 360, (60, 70, 120), -1, cv2.LINE_AA)
        hx, hy = 4 * (W / 2 + amp * np.sin(head)), 4 * (H / 2 - 10 + 0.5 * amp * np.sin(breath))
        cv2.ellipse(big, (int(hx), int(hy)), (4 * 150, 4 * 200), 0, 0, 360, (140, 160, 200), -1, cv2.LINE_AA)
        cv2.ellipse(big, (int(hx), int(hy - 4 * 150)), (4 * 165, 4 * 80), 0, 180, 360, (40, 40, 50), -1, cv2.LINE_AA)
        blink = rng.random() < 0.1
        for dx in (-60, 60):
            if blink:
                cv2.line(big, (int(hx + 4 * (dx - 20)), int(hy - 4 * 30)), (int(hx + 4 * (dx + 20)), int(hy - 4 * 30)), (60, 60, 70), 12, cv2.LINE_AA)
            else:
                cv2.circle(big, (int(hx + 4 * dx), int(hy - 4 * 30)), 4 * 14, (40, 40, 50), -1, cv2.LINE_AA)
        cv2.ellipse(big, (int(hx), int(hy + 4 * 90)), (4 * 45, 4 * 8), 0, 0, 360, (80, 80, 150), -1, cv2.LINE_AA)
        yield _noisy(cv2.resize(big, (W, H), interpolation=cv2.INTER_AREA), rng, sigma)


@pytest.mark.parametrize("plain,seed", [(False, 1), (False, 2), (True, 3), (True, 4)])
def test_a_person_close_to_the_camera_is_not_frozen(plain, seed):
    assert "frozen" not in starts(_run(_close_up(150, seed, plain=plain))), (plain, seed)


@pytest.mark.parametrize("amp,seed", [(0.5, 11), (0.5, 12), (1.0, 13), (2.0, 14)])
def test_a_swaying_person_is_not_frozen(amp, seed):
    assert "frozen" not in starts(_run(_person_frames(150, amp, seed)))


# ---------------------------------------------------------------- item 4: small head shifts in low-texture scenes


def _low_texture(dx=0.0, dy=0.0, sigma=3.0, seed=1, contrast=1.0):
    """r11j/fp1.py's low-texture scene: a pale wall with faint texture, a person barely darker or lighter, drawn at a
    sub-pixel position (rendered at 4x and area-averaged), soft optics, sensor noise."""
    k = 4
    rng = np.random.default_rng(seed)
    base = cv2.GaussianBlur(np.random.default_rng(7).normal(0, 1, (H, W)).astype(np.float32), (0, 0), 25)
    base = base / (base.std() + 1e-6) * 4 + 120
    big = cv2.resize(np.repeat(base[..., None], 3, 2), (W * k, H * k), interpolation=cv2.INTER_LINEAR)

    def grey(v):
        return (120 + (v - 120) * contrast,) * 3

    x, y = k * (W / 2 + dx), k * (H / 2 - 20 + dy)
    cv2.ellipse(big, (int(x), int(y + 210 * k)), (170 * k, 90 * k), 0, 180, 360, grey(112), -1, cv2.LINE_AA)
    cv2.ellipse(big, (int(x), int(y)), (70 * k, 92 * k), 0, 0, 360, grey(132), -1, cv2.LINE_AA)
    cv2.ellipse(big, (int(x), int(y - 70 * k)), (78 * k, 40 * k), 0, 180, 360, grey(105), -1, cv2.LINE_AA)
    for ex in (-28, 28):
        cv2.circle(big, (int(x + ex * k), int(y - 15 * k)), 7 * k, grey(117), -1, cv2.LINE_AA)
    frame = cv2.GaussianBlur(cv2.resize(big, (W, H), interpolation=cv2.INTER_AREA), (0, 0), 1.5)
    return np.clip(frame + rng.normal(0, sigma, frame.shape), 0, 255).astype(np.uint8)


def _thumb(frame):
    return stall.smooth(stall.frozen_thumbnail(frame))


@pytest.mark.parametrize("dx,dy", [(1.5, 0.0), (0.0, 1.0), (1.0, 1.0)])
def test_a_small_head_shift_in_a_low_texture_scene_is_change(dx, dy):
    """pair.py / thr.py: pre-#148 the centre counted a 1.5 px horizontal and a 0.5 px vertical shift."""
    a, b = _thumb(_low_texture(dx, dy, seed=2)), _thumb(_low_texture(0, 0, seed=1))
    whole, middle, _ = stall.judge(a, b)
    assert not middle, (dx, dy)


def test_a_small_head_shift_of_a_low_contrast_face_is_change():
    a, b = _thumb(_low_texture(0, 1.0, seed=2, contrast=0.6)), _thumb(_low_texture(0, 0, seed=1, contrast=0.6))
    assert not stall.judge(a, b)[1]


def test_the_low_texture_scene_alone_is_static():
    a, b = _thumb(_low_texture(seed=2)), _thumb(_low_texture(seed=1))
    assert stall.judge(a, b)[:2] == (True, True)


# ---------------------------------------------------------------- register()


def test_register_finds_one_warp_for_a_shaken_still_and_none_for_a_person():
    still = _still()
    move = cv2.getRotationMatrix2D((W / 2, H / 2), 0.4, 1.0)
    move[:, 2] += (1.6, -1.2)
    a = _thumb(cv2.warpAffine(still, move, (W, H), flags=cv2.INTER_LINEAR, borderMode=cv2.BORDER_REFLECT).astype(np.uint8))
    b = _thumb(still.astype(np.uint8))
    warp = stall.register(a, b)
    assert not isinstance(warp, str), warp
    # The person shifted against the room: no single warp; by 1 px the photometric match still decides, by 2 px it is change.
    c = _thumb(_person(_background(1), W / 2 + 1, H / 2 - 20).astype(np.uint8))
    assert stall.register(c, b) == stall.UNEXPLAINED
    c = _thumb(_person(_background(1), W / 2 + 2, H / 2 - 20).astype(np.uint8))
    assert stall.register(c, b) == stall.MOVED


@pytest.mark.parametrize("name", ["light blobs 10 / 160 px", "flipping gain gradient 20 %", "gain 40 %"])
def test_register_never_calls_a_light_or_tone_change_a_move(name):
    """Compared on locally normalised thumbnails: a light field or a gain moves no tile far enough to skip the match."""
    from test_ai_worker_148 import JITTER, _jittered
    thumbs = [_thumb(f) for f in _jittered(JITTER[name], seconds=8)]
    verdicts = [stall.register(a, b) for a, b in zip(thumbs[1:], thumbs)]
    assert not any(isinstance(v, str) and v == stall.MOVED for v in verdicts), name


# ---------------------------------------------------------------- #152 F1: cost


def test_the_frozen_check_on_a_moving_person_skips_the_photometric_match(monkeypatch):
    calls = []
    real = stall.photometric_match
    monkeypatch.setattr(stall, "photometric_match", lambda *a, **k: calls.append(1) or real(*a, **k))
    _run(_person_frames(30, 6.0, 3))
    assert len(calls) <= 3, len(calls)


def test_a_person_moving_a_pixel_or_so_is_rarely_matched(monkeypatch):
    """Moves too small for the tiles to call change outright: the tone gate (tone_fit()) still spares most matches."""
    calls = []
    real = stall.photometric_match
    monkeypatch.setattr(stall, "photometric_match", lambda *a, **k: calls.append(1) or real(*a, **k))
    _run(_person_frames(30, 1.5, 5))
    assert len(calls) <= 11, len(calls)


def test_observe_on_a_moving_person_stays_cheap():
    cv2.setNumThreads(1)
    try:
        frames = list(_person_frames(40, 6.0, 4))
        monitor = ContentMonitor(S, "TR", "laptop:camera")
        times = []
        for i, frame in enumerate(frames):
            t = time.perf_counter()
            monitor.observe(T0 + i * 1000, frame, True)
            times.append(time.perf_counter() - t)
        # A generous bound against regressions (the pre-#148 check took about a third of it on the same machine).
        assert np.median(times[10:]) < 0.02
    finally:
        cv2.setNumThreads(0)
