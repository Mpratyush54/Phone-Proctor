"""Synthetic, pre-encoded VP8 clips for the media load generator (no real person's image).

    python loadtest/gen_clips.py --out loadtest/clips [--ffmpeg ffmpeg]

Clips (IVF, looped by media.py; all webcam/phone clips are 300 frames at 15 fps with a keyframe every
30 frames, so media.py can switch between them on a keyframe without a decoder glitch):
  cam_face.ivf     640x480 webcam: one drawn face that sways a little, textured room, sensor noise (~600 kbps)
  cam_noface.ivf   the same room with nobody in it (FACE_ABSENT injection)
  cam_two.ivf      two faces (MULTIPLE_FACES injection)
  phone_desk.ivf   640x480 phone side view of a desk and keyboard, sensor noise (~500 kbps)
  screen.ivf       1280x720 screen share at 5 fps: a document with a moving cursor and changing line (~250 kbps)

Bitrates follow agent/live_publisher.py VIDEO_ENCODING (camera top layer 700 kbps at 15 fps,
screen 900 kbps cap at 5 fps); real screen content rarely reaches the cap.
"""

from __future__ import annotations

import argparse
import subprocess
import sys
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from tests.synthetic_face import draw_face  # noqa: E402


def room(h: int, w: int, rng) -> np.ndarray:
    import cv2
    base = np.zeros((h, w, 3), np.uint8)
    for y in range(h):
        base[y, :] = (90 + y * 60 // h, 100 + y * 40 // h, 110)
    cv2.rectangle(base, (30, 40), (190, 200), (60, 90, 120), -1)        # a poster
    cv2.rectangle(base, (w - 200, 60), (w - 40, 260), (140, 140, 150), -1)  # a door
    cv2.rectangle(base, (0, int(h * 0.8)), (w, h), (70, 60, 50), -1)    # the desk edge
    texture = cv2.resize(rng.integers(0, 40, (h // 8, w // 8, 3), dtype=np.uint8), (w, h), interpolation=cv2.INTER_CUBIC)
    return cv2.add(base, texture)


def encode(frames, w: int, h: int, fps: float, kbps: int, gop: int, out: Path, ffmpeg: str) -> None:
    cmd = [ffmpeg, "-y", "-loglevel", "error", "-f", "rawvideo", "-pix_fmt", "bgr24", "-s", f"{w}x{h}", "-r", str(fps), "-i", "-",
           "-c:v", "libvpx", "-deadline", "realtime", "-cpu-used", "4", "-b:v", f"{kbps}k", "-minrate", f"{kbps}k", "-maxrate", f"{kbps}k",
           "-bufsize", f"{kbps}k", "-g", str(gop), "-keyint_min", str(gop), "-auto-alt-ref", "0", "-lag-in-frames", "0",
           "-error-resilient", "1", "-pix_fmt", "yuv420p", "-f", "ivf", str(out)]
    proc = subprocess.Popen(cmd, stdin=subprocess.PIPE)
    count = 0
    for frame in frames:
        count += 1
        proc.stdin.write(frame.tobytes())
    proc.stdin.close()
    if proc.wait() != 0:
        raise SystemExit(f"ffmpeg failed for {out}")
    print(f"{out.name}: {out.stat().st_size * 8 / 1000 / (count / fps):.0f} kbps", flush=True)


def webcam(faces: int, n: int = 300, noise: float = 5.0):
    import cv2
    rng = np.random.default_rng(7)
    bg = room(480, 640, rng)
    for k in range(n):
        frame = bg.copy()
        phase = 2 * np.pi * k / n
        if faces >= 1:
            draw_face(frame, 320 + int(12 * np.sin(phase)) - (110 if faces == 2 else 0), 230 + int(6 * np.sin(2 * phase)), 95 + int(4 * np.cos(phase)))
        if faces >= 2:
            draw_face(frame, 470 + int(8 * np.cos(phase)), 250, 80)
        frame = cv2.add(frame.astype(np.int16), rng.normal(0, noise, frame.shape).astype(np.int16), dtype=cv2.CV_8U) if noise else frame
        yield np.clip(frame, 0, 255).astype(np.uint8)


def phone(n: int = 300, noise: float = 5.0):
    import cv2
    rng = np.random.default_rng(11)
    bg = room(480, 640, rng)
    cv2.rectangle(bg, (60, 300), (580, 420), (40, 40, 45), -1)  # keyboard
    for r in range(4):
        for c in range(12):
            cv2.rectangle(bg, (75 + c * 42, 310 + r * 27), (110 + c * 42, 332 + r * 27), (70, 70, 75), -1)
    cv2.rectangle(bg, (120, 40), (520, 280), (200, 200, 205), -1)  # the laptop screen, seen from the side
    for k in range(n):
        frame = bg.copy()
        # A hand moving over the keyboard now and then.
        x = 200 + int(150 * np.sin(2 * np.pi * k / 100))
        cv2.ellipse(frame, (x, 360), (50, 30), 0, 0, 360, (150, 180, 225), -1)
        frame = cv2.add(frame.astype(np.int16), rng.normal(0, noise, frame.shape).astype(np.int16), dtype=cv2.CV_8U)
        yield np.clip(frame, 0, 255).astype(np.uint8)


def screen(n: int = 150):
    import cv2
    rng = np.random.default_rng(3)
    page = np.full((720, 1280, 3), 250, np.uint8)
    cv2.rectangle(page, (0, 0), (1280, 56), (60, 70, 90), -1)
    lines = []
    for i in range(22):
        y = 100 + i * 26
        width = int(rng.integers(500, 1100))
        lines.append((y, width))
        cv2.rectangle(page, (80, y), (80 + width, y + 12), (120, 120, 130), -1)
    for k in range(n):
        frame = page.copy()
        y, width = lines[(k // 5) % len(lines)]
        cv2.rectangle(frame, (80, y), (80 + width, y + 12), (40, 90, 200), -1)    # the line being edited
        if (k // 2) % 2:
            cv2.rectangle(frame, (82 + width, y - 2), (85 + width, y + 14), (0, 0, 0), -1)  # cursor blink
        yield frame


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--out", default=str(Path(__file__).resolve().parent / "clips"))
    parser.add_argument("--ffmpeg", default="ffmpeg")
    args = parser.parse_args()
    out = Path(args.out)
    out.mkdir(parents=True, exist_ok=True)
    encode(webcam(1), 640, 480, 15, 600, 30, out / "cam_face.ivf", args.ffmpeg)
    encode(webcam(0), 640, 480, 15, 600, 30, out / "cam_noface.ivf", args.ffmpeg)
    encode(webcam(2), 640, 480, 15, 600, 30, out / "cam_two.ivf", args.ffmpeg)
    encode(phone(), 640, 480, 15, 500, 30, out / "phone_desk.ivf", args.ffmpeg)
    encode(screen(), 1280, 720, 5, 250, 10, out / "screen.ivf", args.ffmpeg)


if __name__ == "__main__":
    main()
