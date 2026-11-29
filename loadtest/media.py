"""LiveKit media load generator: real publishers with control-plane tokens, and staff viewers.

    python loadtest/media.py --fixture fixture.json [--offset 0 --count N] [--procs 4] [--duration 600]
        [--ramp 60] [--mix camera=1,screen=1,mic=0,phone=1] [--live-phone 0] [--viewers 2 --tiles 25]
        [--inject inject.json] [--clips loadtest/clips] [--out out/media]

Per candidate, two LiveKit participants with the identities the control plane issues:
  laptop  webcam 640x480 15 fps (~600 kbps VP8), screen 1280x720 5 fps, optional microphone (Opus)
  phone   back camera 640x480 15 fps (~500 kbps VP8)
Video is pre-encoded (loadtest/gen_clips.py) and pushed with EncodedVideoSource, so one load
generator core carries dozens of candidates; the publisher does no encoding. The SDK does not
allow simulcast for pre-encoded tracks, so every track is one layer at the top-layer bitrate (see
docs/capacity-and-cost.md for the simulcast correction). With --live-phone K, the first K
candidates' phones instead encode live frames showing the session's real rotating screen-code QR
(fetched like the desktop app does), so the worker's screen-code path runs end to end for them.

Injection (--inject file, a JSON list): {"index": 3, "at": <epoch ms>, "kind": "face_absent"|"two_faces",
"duration": 30} switches candidate 3's webcam to the empty-room (or two-face) clip at the next
keyframe and back after `duration` s; the exact wall time of the first switched frame is logged.

Output: <out>-<proc>.jsonl with per-process stats every 10 s, injections, disconnects/reconnects.
"""

from __future__ import annotations

import argparse
import asyncio
import json
import os
import random
import struct
import subprocess
import sys
import time
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

TICK_FPS = 15.0
#: The control plane accepts a screen code for its 6 s window plus this (server media.ts SCREEN_CODE_SKEW_MS).
SCREEN_CODE_SKEW_MS = 2_000
#: The live phone fetches the next code this long after its window ends, as the desktop app does
#: (agent/desktop_client.py next_screen_code_poll) ...
REFRESH_AFTER_MS = 250
MIN_REFRESH_S = 0.05
#: ... and stops showing a code this long before the server stops accepting it (#154 item 5): a
#: generator too starved to refresh shows no code rather than an expired one.
EXPIRY_MARGIN_MS = 250


def read_ivf(path: Path) -> list[tuple[bytes, bool]]:
    data = path.read_bytes()
    if data[:4] != b"DKIF":
        raise ValueError(f"{path} is not IVF")
    header = struct.unpack_from("<H", data, 6)[0]
    frames, pos = [], header
    while pos + 12 <= len(data):
        size = struct.unpack_from("<I", data, pos)[0]
        frame = data[pos + 12:pos + 12 + size]
        frames.append((frame, (frame[0] & 1) == 0))  # VP8: bit 0 clear = keyframe
        pos += 12 + size
    return frames


class Log:
    def __init__(self, path: Path) -> None:
        path.parent.mkdir(parents=True, exist_ok=True)
        self.file = open(path, "a")

    def write(self, **row) -> None:
        row.setdefault("t", int(time.time() * 1000))
        self.file.write(json.dumps(row) + "\n")
        self.file.flush()


def post(url: str, headers: dict, body=None, timeout=10.0):
    import requests
    return requests.post(url, headers=headers, json=body if body is not None else {}, timeout=timeout)


class Encoded:
    """One pre-encoded track: clip frames pushed on the shared tick."""

    def __init__(self, rtc, name: str, kind: str, clip: str, width: int, height: int, every: int, kbps: int) -> None:
        self.rtc, self.name, self.kind, self.clip, self.width, self.height, self.every, self.kbps = rtc, name, kind, clip, width, height, every, kbps
        self.source = rtc.EncodedVideoSource(width, height)
        self.track = rtc.LocalVideoTrack.create_video_track(name, self.source)
        self.index = 0
        self.pending: str | None = None
        self.on_switch = None
        self.frames = 0
        self.bytes = 0

    def options(self):
        rtc = self.rtc
        source = rtc.TrackSource.SOURCE_SCREENSHARE if self.kind == "screen" else rtc.TrackSource.SOURCE_CAMERA
        return rtc.TrackPublishOptions(source=source, simulcast=False, video_codec=rtc.VideoCodec.VP8,
                                       video_encoder=rtc.VideoEncoderBackend.ENCODER_BACKEND_PRE_ENCODED,
                                       video_encoding=rtc.VideoEncoding(max_bitrate=self.kbps * 1000 + 200_000, max_framerate=TICK_FPS / self.every))

    def push(self, clips: dict, tick: int) -> None:
        if tick % self.every:
            return
        frames = clips[self.clip]
        data, key = frames[self.index % len(frames)]
        if self.pending and key:
            self.clip, self.pending = self.pending, None
            frames = clips[self.clip]
            data, key = frames[self.index % len(frames)]
            if self.on_switch:
                self.on_switch(self.clip)
                self.on_switch = None
        from livekit.rtc._proto import video_frame_pb2 as vf
        self.source.capture_frame(self.rtc.EncodedVideoFrame(data, self.width, self.height, vf.VideoCodec.VP8,
                                                             vf.EncodedFrameType.ENCODED_FRAME_KEY if key else vf.EncodedFrameType.ENCODED_FRAME_DELTA,
                                                             int(time.monotonic() * 1e6)))
        self.index += 1
        self.frames += 1
        self.bytes += len(data)


class LivePhone:
    """Live-encoded phone view with the session's current screen-code QR (the worker verifies it).

    #154 item 5: it used to refresh on the participant loop's 2 s poll and keep pushing the last code it
    had, so a starved generator (c500 +88 s, cf60 +531 s: its live phone at 4.6-7.5 of 15 frames/s)
    showed an expired code for a few seconds, which the worker rightly reported as SCREEN_CODE_MISMATCH.
    It now fetches 250 ms after each window ends and never shows a code past its validity.
    """

    def __init__(self, rtc, api: str, laptop: dict) -> None:
        self.rtc, self.api, self.laptop = rtc, api, laptop
        self.source = rtc.VideoSource(640, 480)
        self.track = rtc.LocalVideoTrack.create_video_track("camera", self.source)
        self.code = None
        self.valid_until = 0.0
        self.rgba = None
        self.blank = None
        #: Frames pushed without a code because the one held had expired (the generator was too slow to refresh).
        self.expired_frames = 0
        self.frames = 0
        self.bytes = 0
        self.kind = "phone_live"
        self.every = 1
        self.fetching = False

    def options(self):
        rtc = self.rtc
        return rtc.TrackPublishOptions(source=rtc.TrackSource.SOURCE_CAMERA, simulcast=True,
                                       video_encoding=rtc.VideoEncoding(max_bitrate=500_000, max_framerate=15.0))

    def frame_for(self, code: str):
        import cv2
        qr = cv2.QRCodeEncoder.create().encode("PPSC1:" + code)
        qr = cv2.resize(qr, None, fx=6, fy=6, interpolation=cv2.INTER_NEAREST)
        qr = cv2.copyMakeBorder(qr, 24, 24, 24, 24, cv2.BORDER_CONSTANT, value=255)
        frame = np.full((480, 640), 95, np.uint8)
        y, x = (480 - qr.shape[0]) // 2, (640 - qr.shape[1]) // 2
        frame[y:y + qr.shape[0], x:x + qr.shape[1]] = qr
        return cv2.cvtColor(frame, cv2.COLOR_GRAY2RGBA).tobytes()

    def refresh_in(self, now_ms: float | None = None) -> float:
        """Seconds until the next code is due: REFRESH_AFTER_MS after this one's window ends, at most 2 s."""
        now_ms = time.time() * 1000 if now_ms is None else now_ms
        if not self.valid_until:
            return MIN_REFRESH_S
        return min(2.0, max(MIN_REFRESH_S, (self.valid_until + REFRESH_AFTER_MS - now_ms) / 1000))

    def frame_bytes(self, now_ms: float | None = None):
        """What the phone shows now: its code while the server still accepts it, else no code."""
        now_ms = time.time() * 1000 if now_ms is None else now_ms
        if self.rgba is None:
            return None
        if now_ms >= self.valid_until + SCREEN_CODE_SKEW_MS - EXPIRY_MARGIN_MS:
            if self.blank is None:
                self.blank = np.full((480, 640, 4), (95, 95, 95, 255), np.uint8).tobytes()
            self.expired_frames += 1
            return self.blank
        return self.rgba

    async def refresh(self) -> None:
        if self.fetching or time.time() * 1000 < self.valid_until + REFRESH_AFTER_MS:
            return
        self.fetching = True
        try:
            import requests
            r = await asyncio.to_thread(requests.get, f"{self.api}/api/v1/desktop/{self.laptop['session_id']}/screen-code", headers={
                "Authorization": "Bearer " + self.laptop["refresh_token"], "X-Device-Credential-Id": self.laptop["device_credential_id"]}, timeout=5)
            if r.status_code == 200:
                body = r.json()
                skew = time.time() * 1000 - body["server_time"]
                if body["code"] != self.code:
                    self.code = body["code"]
                    self.rgba = await asyncio.to_thread(self.frame_for, self.code)
                self.valid_until = body["valid_until"] + skew
        except Exception:
            pass
        finally:
            self.fetching = False

    def push(self, clips: dict, tick: int, now_ms: float | None = None) -> None:
        data = self.frame_bytes(now_ms)
        if data is None:
            return
        self.source.capture_frame(self.rtc.VideoFrame(640, 480, self.rtc.VideoBufferType.RGBA, data))
        self.frames += 1


class Child:
    def __init__(self, args, fixture: dict, rows: list[dict], proc: int) -> None:
        from livekit import rtc
        self.rtc = rtc
        self.args = args
        self.fixture = fixture
        self.rows = rows
        self.api = args.api or fixture["api"]
        self.log = Log(Path(f"{args.out}-{proc}.jsonl"))
        self.proc = proc
        clips = Path(args.clips)
        self.clips = {name: read_ivf(clips / f"{name}.ivf") for name in ("cam_face", "cam_noface", "cam_two", "phone_desk", "screen")}
        self.tracks: list = []
        self.audio: list = []
        self.rooms: dict[str, object] = {}
        self.counters: dict[str, int] = {}
        self.mix = {"camera": 1.0, "screen": 1.0, "mic": 0.0, "phone": 1.0}
        for part in (args.mix or "").split(","):
            if part:
                k, v = part.split("=")
                self.mix[k.strip()] = float(v)
        self.stop = asyncio.Event()
        self.cameras: dict[int, Encoded] = {}
        inject = json.loads(Path(args.inject).read_text()) if args.inject else []
        mine = {row["index"] for row in rows}
        self.injections = [i for i in inject if i["index"] in mine]

    def bump(self, key: str, by: int = 1) -> None:
        self.counters[key] = self.counters.get(key, 0) + by

    async def token(self, row: dict, kind: str) -> dict:
        cred = row["laptop"] if kind == "laptop" else row["phone"]
        prefix = "desktop" if kind == "laptop" else "sessions"
        url = f"{self.api}/api/v1/{prefix}/{row['session_id']}/media/token"
        headers = {"Authorization": "Bearer " + cred["refresh_token"], "X-Device-Credential-Id": cred["device_credential_id"]}
        delay = 1.0
        while not self.stop.is_set():
            try:
                r = await asyncio.to_thread(post, url, headers)
                if r.status_code == 200:
                    return r.json()
                self.bump(f"token.{kind}.{r.status_code}")
            except Exception as error:
                self.bump(f"token.{kind}.{type(error).__name__}")
            await asyncio.sleep(delay * random.uniform(0.5, 1.0))
            delay = min(15.0, delay * 1.6)
        raise asyncio.CancelledError

    async def participant(self, row: dict, kind: str) -> None:
        """Connect, publish, and stay connected (reconnecting with a fresh token when the room drops)."""
        rtc = self.rtc
        i = row["index"]
        attempt = 0
        down_since = 0.0
        while not self.stop.is_set():
            room = rtc.Room()
            gone = asyncio.Event()
            room.on("disconnected", lambda *a: gone.set())
            room.on("reconnecting", lambda *a: self.log.write(kind="sdk_reconnecting", i=i, who=kind))
            room.on("reconnected", lambda *a: self.log.write(kind="sdk_reconnected", i=i, who=kind))
            published: list = []
            try:
                grant = await self.token(row, kind)
                await room.connect(self.args.livekit_url or grant["url"], grant["token"], rtc.RoomOptions(auto_subscribe=False))
                if down_since:
                    self.log.write(kind="reconnected", i=i, who=kind, down_ms=int((time.monotonic() - down_since) * 1000))
                    down_since = 0.0
                sources = set(grant.get("sources") or [])
                if kind == "laptop":
                    if "camera" in sources and self.want(i, "camera"):
                        cam = Encoded(rtc, "camera", "camera", "cam_face", 640, 480, 1, 600)
                        previous = self.cameras.get(i)
                        if previous is not None:  # keep an injection in progress across a reconnect
                            cam.clip, cam.pending, cam.on_switch = previous.clip, previous.pending, previous.on_switch
                        self.cameras[i] = cam
                        published.append(cam)
                    if "screen_share" in sources and self.want(i, "screen"):
                        published.append(Encoded(rtc, "screen", "screen", "screen", 1280, 720, 3, 250))
                else:
                    if i < self.args.live_phone:
                        phone = LivePhone(rtc, self.api, row["laptop"])
                        await phone.refresh()
                        published.append(phone)
                    else:
                        published.append(Encoded(rtc, "camera", "phone", "phone_desk", 640, 480, 1, 500))
                for track in published:
                    await room.local_participant.publish_track(track.track, track.options())
                    if track not in self.tracks:
                        self.tracks.append(track)
                mic = None
                if kind == "laptop" and "microphone" in sources and self.want(i, "mic"):
                    mic = rtc.AudioSource(48_000, 1, queue_size_ms=400)
                    await room.local_participant.publish_track(rtc.LocalAudioTrack.create_audio_track("microphone", mic),
                                                               rtc.TrackPublishOptions(source=rtc.TrackSource.SOURCE_MICROPHONE))
                    self.audio.append(mic)
                self.bump(f"connected.{kind}")
                attempt = 0
                while not gone.is_set() and not self.stop.is_set():
                    wait = 2.0
                    for track in published:
                        if isinstance(track, LivePhone):
                            await track.refresh()
                            wait = min(wait, track.refresh_in())  # the next code just after this window (#154)
                    try:
                        await asyncio.wait_for(gone.wait(), timeout=wait)
                    except asyncio.TimeoutError:
                        pass
                if mic is not None and mic in self.audio:
                    self.audio.remove(mic)
            except asyncio.CancelledError:
                break
            except Exception as error:
                self.bump(f"error.{kind}.{type(error).__name__}")
            finally:
                for track in published:
                    if track in self.tracks:
                        self.tracks.remove(track)
                try:
                    await room.disconnect()
                except Exception:
                    pass
            if self.stop.is_set():
                break
            if not down_since:
                down_since = time.monotonic()
                self.log.write(kind="disconnected", i=i, who=kind)
                self.bump(f"disconnects.{kind}")
            attempt += 1
            await asyncio.sleep(min(10.0, 0.5 * 2 ** min(attempt, 5)) * random.uniform(0.5, 1.0))

    def want(self, i: int, what: str) -> bool:
        share = self.mix.get(what, 0.0)
        return (i * 0.6180339887) % 1.0 < share  # deterministic, evenly spread share of candidates

    async def drive(self) -> None:
        """Shared 15 fps tick for every video track of this process; 100 ms audio frames."""
        tick = 0
        start = time.monotonic()
        silence = (np.random.default_rng(1).normal(0, 60, 4800)).astype("<i2").tobytes()
        while not self.stop.is_set():
            for track in list(self.tracks):
                try:
                    track.push(self.clips, tick)
                except Exception:
                    self.bump("push_error")
            if tick % 3 == 0:
                for mic in list(self.audio):
                    try:
                        await mic.capture_frame(self.rtc.AudioFrame(silence, 48_000, 1, 4800))
                    except Exception:
                        self.bump("audio_error")
            tick += 1
            delay = start + tick / TICK_FPS - time.monotonic()
            if delay < -0.5:
                self.bump("tick_late")
                start = time.monotonic() - tick / TICK_FPS
            await asyncio.sleep(max(0.0, delay))

    async def injector(self) -> None:
        for inj in sorted(self.injections, key=lambda x: x["at"]):
            await asyncio.sleep(max(0.0, inj["at"] / 1000 - time.time()))
            cam = self.cameras.get(inj["index"])
            if cam is None:
                self.log.write(kind="inject_skipped", event=inj["kind"], index=inj["index"], at=inj["at"])
                continue
            clip = "cam_noface" if inj["kind"] == "face_absent" else "cam_two"
            requested = int(time.time() * 1000)
            cam.pending = clip
            cam.on_switch = lambda _c, inj=inj, requested=requested: self.log.write(kind="inject", phase="start", requested=requested, event=inj["kind"], index=inj["index"], at=inj["at"])
            await asyncio.sleep(inj.get("duration", 30))
            cam.pending = "cam_face"
            cam.on_switch = lambda _c, inj=inj: self.log.write(kind="inject", phase="end", event=inj["kind"], index=inj["index"], at=inj["at"])

    async def stats(self) -> None:
        import psutil
        me = psutil.Process()
        me.cpu_percent()
        last = {}
        while not self.stop.is_set():
            await asyncio.sleep(10)
            by_kind: dict[str, dict] = {}
            for track in self.tracks:
                k = by_kind.setdefault(track.kind, {"tracks": 0, "frames": 0, "bytes": 0})
                k["tracks"] += 1
            totals = {}
            for track in self.tracks:
                totals.setdefault(track.kind, [0, 0])
                totals[track.kind][0] += track.frames
                totals[track.kind][1] += track.bytes
            for kind, (frames, nbytes) in totals.items():
                pf, pb = last.get(kind, (frames, nbytes))
                by_kind[kind]["fps"] = round((frames - pf) / 10, 1)
                by_kind[kind]["kbps"] = round((nbytes - pb) * 8 / 10 / 1000)
            expired = sum(getattr(track, "expired_frames", 0) for track in self.tracks)
            if expired and "phone_live" in by_kind:
                # Frames a starved generator pushed without a code rather than an expired one (#154 item 5).
                by_kind["phone_live"]["expired_frames"] = expired
            last = totals
            self.log.write(kind="stats", proc=self.proc, cpu_pct=me.cpu_percent(), rss_mb=round(me.memory_info().rss / 1048576),
                           tracks=by_kind, audio=len(self.audio), counters=dict(self.counters))

    async def run(self) -> None:
        loop = asyncio.get_running_loop()
        tasks = [asyncio.create_task(self.drive()), asyncio.create_task(self.stats()), asyncio.create_task(self.injector())]
        ramp = self.args.ramp
        n = max(1, len(self.rows))
        for k, row in enumerate(self.rows):
            delay = ramp * k / n
            tasks.append(asyncio.create_task(self._later(delay, self.participant(row, "laptop"))))
            if self.want(row["index"], "phone") and row.get("phone"):
                tasks.append(asyncio.create_task(self._later(delay + 0.5, self.participant(row, "phone"))))
        try:
            await asyncio.wait_for(self.stop.wait(), timeout=self.args.duration)
        except asyncio.TimeoutError:
            pass
        self.stop.set()
        await asyncio.sleep(1)
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
        self.log.write(kind="done", counters=dict(self.counters))

    async def _later(self, delay: float, coro) -> None:
        await asyncio.sleep(delay)
        await coro


class Viewers:
    """Staff consoles watching a grid: subscribe to `tiles` candidates' webcams each (no decoding)."""

    def __init__(self, args, fixture: dict) -> None:
        from livekit import rtc
        self.rtc, self.args, self.fixture = rtc, args, fixture
        self.log = Log(Path(f"{args.out}-viewers.jsonl"))

    async def viewer(self, k: int) -> None:
        import requests
        rtc = self.rtc
        staff = self.fixture["consoles"][k % len(self.fixture["consoles"])]
        api = self.args.api or self.fixture["api"]
        r = await asyncio.to_thread(requests.post, f"{api}/api/v1/exams/{self.fixture['exam_id']}/media/token",
                                    headers={"cookie": staff["cookie"], "x-csrf-token": staff["csrf"]}, json={}, timeout=10)
        if r.status_code != 200:
            self.log.write(kind="viewer_token_failed", status=r.status_code, body=r.text[:200])
            return
        grant = r.json()
        room = rtc.Room()
        start = (k * self.args.tiles) % max(1, len(self.fixture["candidates"]))
        wanted = {c["session_id"] for c in self.fixture["candidates"][start:start + self.args.tiles]}
        subscribed = {"n": 0}

        def maybe(publication, participant) -> None:
            if participant.identity.split(":")[0] in wanted and participant.identity.endswith(":laptop") and publication.source == rtc.TrackSource.SOURCE_CAMERA:
                publication.set_subscribed(True)
                subscribed["n"] += 1

        room.on("track_published", maybe)
        await room.connect(self.args.livekit_url or grant["url"], grant["token"], rtc.RoomOptions(auto_subscribe=False))
        for participant in room.remote_participants.values():
            for publication in participant.track_publications.values():
                maybe(publication, participant)
        while True:
            await asyncio.sleep(10)
            self.log.write(kind="viewer", k=k, subscribed=subscribed["n"])

    async def run(self) -> None:
        tasks = [asyncio.create_task(self.viewer(k)) for k in range(self.args.viewers)]
        try:
            await asyncio.wait_for(asyncio.gather(*tasks), timeout=self.args.duration)
        except (asyncio.TimeoutError, Exception):
            pass


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--fixture", default="fixture.json")
    parser.add_argument("--api", default=None)
    parser.add_argument("--livekit-url", default=None)
    parser.add_argument("--offset", type=int, default=0)
    parser.add_argument("--count", type=int, default=None)
    parser.add_argument("--procs", type=int, default=max(1, (os.cpu_count() or 2) - 1))
    parser.add_argument("--duration", type=float, default=600)
    parser.add_argument("--ramp", type=float, default=60)
    parser.add_argument("--mix", default="camera=1,screen=1,mic=0,phone=1")
    parser.add_argument("--live-phone", type=int, default=0)
    parser.add_argument("--viewers", type=int, default=0)
    parser.add_argument("--tiles", type=int, default=25)
    parser.add_argument("--inject", default=None)
    parser.add_argument("--clips", default=str(Path(__file__).resolve().parent / "clips"))
    parser.add_argument("--out", default="out/media")
    parser.add_argument("--child", type=int, default=None)
    args = parser.parse_args()
    fixture = json.loads(Path(args.fixture).read_text())
    rows = fixture["candidates"][args.offset:args.offset + args.count if args.count else None]
    if args.child is not None:
        mine = rows[args.child::args.procs]
        if args.child == args.procs:  # the viewer process
            asyncio.run(Viewers(args, fixture).run())
        else:
            asyncio.run(Child(args, fixture, mine, args.child).run())
        return
    children = []
    for k in range(args.procs + (1 if args.viewers else 0)):
        children.append(subprocess.Popen([sys.executable, __file__, *sys.argv[1:], "--child", str(k)]))
    try:
        for child in children:
            child.wait()
    except KeyboardInterrupt:
        for child in children:
            child.terminate()


if __name__ == "__main__":
    main()
