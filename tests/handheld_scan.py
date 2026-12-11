"""Synthetic handheld room scans for the AI worker's room_scan tests (no camera needed).

A pinhole phone camera, held upright (portrait), turns inside a textured cylindrical "room" the way a
person turns on the spot: stop-and-go steps around a slow mean, a jerk or two, the phone bobbing up and
down and rolling a little. Each sampled frame has the motion blur of its exposure at that moment, sensor
noise and codec (JPEG) artifacts. Frames are rendered at the sample times only, so a scan at 1 fps and one
at 6 fps are the same turn seen more or less often.

`sensor_buffer` turns an upright frame into what a phone actually sends over WebRTC: its landscape sensor
buffer, with rotation metadata (90 degrees) that turns it back upright.
"""

from __future__ import annotations

import math

import cv2
import numpy as np

#: Room texture: pixels per degree around the cylinder.
ROOM_PX_PER_DEG = 10


def room(seed: int = 11, height: int = 1400) -> np.ndarray:
    """A 360-degree room: furniture-sized blocks and shelves over smooth walls, with two plain wall
    stretches (little texture, as in real rooms). Horizontally periodic."""
    width = 360 * ROOM_PX_PER_DEG
    rng = np.random.default_rng(seed)
    noise = rng.integers(60, 200, (height // 40, width // 40), dtype=np.uint8)
    walls = cv2.resize(noise, (width, height), interpolation=cv2.INTER_CUBIC)
    image = cv2.cvtColor(walls, cv2.COLOR_GRAY2BGR)
    for _ in range(420):
        x, y = int(rng.integers(0, width)), int(rng.integers(0, height - 40))
        w, h = int(rng.integers(20, 160)), int(rng.integers(20, 220))
        color = tuple(int(c) for c in rng.integers(0, 255, 3))
        cv2.rectangle(image, (x, y), (min(width - 1, x + w), min(height - 1, y + h)), color, -1)
    for start in (40, 220):  # plain painted wall, 25 degrees each
        x0, x1 = start * ROOM_PX_PER_DEG, (start + 25) * ROOM_PX_PER_DEG
        image[:, x0:x1] = cv2.GaussianBlur(image[:, x0:x1], (0, 0), 25)
    return image


def turn_profile(total_deg: float = 370.0, duration_s: float = 26.0, jerk_dps: float = 0.0, seed: int = 3):
    """yaw(t) in degrees for a person turning on the spot: stop-and-go steps (about one every 1.6 s) around
    the mean speed, an optional jerk (a short burst at `jerk_dps`), scaled to `total_deg` in `duration_s`."""
    rng = np.random.default_rng(seed)
    dt = 0.005
    t = np.arange(0.0, duration_s + dt, dt)
    phase = rng.uniform(0, 2 * math.pi)
    rate = 1.0 + 0.85 * np.sin(2 * math.pi * t / 1.6 + phase)  # step, pause, step
    rate += 0.15 * rng.standard_normal(len(t)).cumsum() / math.sqrt(len(t))
    rate = np.clip(rate, 0.05, None)
    yaw = np.concatenate([[0.0], np.cumsum(rate[:-1]) * dt])
    yaw *= total_deg / yaw[-1]
    if jerk_dps > 0:
        start = duration_s * 0.55
        burst = (t >= start) & (t < start + 0.4)
        extra = np.where(burst, jerk_dps * dt, 0.0).cumsum()
        yaw = yaw * (total_deg - extra[-1]) / total_deg + extra
    return t, yaw


def render(scene: np.ndarray, yaw: float, pitch: float, roll: float, blur_deg: float, rng,
           width: int = 270, height: int = 480, hfov_long: float = 66.0) -> np.ndarray:
    """One upright (portrait) frame of a pinhole camera at `yaw`/`pitch`/`roll` degrees, with a horizontal
    motion blur of `blur_deg`, sensor noise and JPEG artifacts."""
    f = (max(width, height) / 2) / math.tan(math.radians(hfov_long / 2))
    xs = np.arange(width, dtype=np.float32) - width / 2
    ys = np.arange(height, dtype=np.float32) - height / 2
    X, Y = np.meshgrid(xs, ys)
    c, s = math.cos(math.radians(roll)), math.sin(math.radians(roll))
    Xr, Yr = c * X - s * Y, s * X + c * Y
    radius = scene.shape[1] / (2 * math.pi)
    theta = np.arctan2(Xr, f) + math.radians(yaw)
    u = (theta % (2 * math.pi)) * radius
    v = scene.shape[0] / 2 + radius * math.tan(math.radians(pitch)) + Yr * radius / np.hypot(Xr, f)
    frame = cv2.remap(scene, u.astype(np.float32), v.astype(np.float32), cv2.INTER_LINEAR, borderMode=cv2.BORDER_WRAP)
    k = int(round(blur_deg * f * math.pi / 180))
    if k >= 2:
        frame = cv2.filter2D(frame, -1, np.full((1, k), 1.0 / k, np.float32))
    frame = np.clip(frame.astype(np.float32) + rng.normal(0, 3, frame.shape), 0, 255).astype(np.uint8)
    ok, data = cv2.imencode(".jpg", frame, [cv2.IMWRITE_JPEG_QUALITY, 45])
    return cv2.imdecode(data, cv2.IMREAD_COLOR)


def handheld_scan(fps: float, total_deg: float = 370.0, duration_s: float = 26.0, jerk_dps: float = 0.0,
                  seed: int = 3, exposure_s: float = 0.03, scene: np.ndarray | None = None):
    """[(ms since start, upright BGR frame)] of a handheld turn sampled at `fps`."""
    scene = room() if scene is None else scene
    rng = np.random.default_rng(seed + 100)
    t, yaw = turn_profile(total_deg, duration_s, jerk_dps, seed)
    out = []
    for at in np.arange(0.0, duration_s, 1.0 / fps):
        i = min(len(t) - 2, int(at / (t[1] - t[0])))
        rate = (yaw[i + 1] - yaw[i]) / (t[1] - t[0])
        pitch = 4.0 * math.sin(at * 1.3) + 1.5 * math.sin(at * 4.1)  # the phone bobs up and down
        roll = 3.0 * math.sin(at * 0.9)  # and rolls a little
        out.append((int(at * 1000), render(scene, float(yaw[i]), pitch, roll, abs(rate) * exposure_s, rng)))
    return out


def sensor_buffer(upright_frame: np.ndarray) -> np.ndarray:
    """What an upright-held phone sends: the landscape sensor buffer (rotation metadata 90 turns it upright)."""
    return cv2.rotate(upright_frame, cv2.ROTATE_90_COUNTERCLOCKWISE)
