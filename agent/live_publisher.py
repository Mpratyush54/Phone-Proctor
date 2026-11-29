"""Laptop live media.

``LivePublisher`` counts viewers for the legacy preview path (JPEG previews over the
gateway WebSocket). ``LiveKitPublisher`` publishes webcam, screen and, only when both the
exam policy and the candidate's consent allow it, microphone over LiveKit WebRTC (#95).

The laptop is an untrusted camera: it gets a short-lived, publish-only token from the
control plane and never subscribes. Media failure never blocks the exam; it is journaled
as OBSERVATION_UNAVAILABLE for the affected capability and retried with full jitter.
"""

from __future__ import annotations

import asyncio
import logging
import random
from typing import Any, Callable
from urllib.parse import urlparse

from agent.product_mode import ProductMode, current_mode

log = logging.getLogger("agent.live_publisher")

MEDIA_TRANSPORT_LIVEKIT = "livekit"
SOURCE_CAMERA = "camera"
SOURCE_SCREEN = "screen_share"
SOURCE_MICROPHONE = "microphone"
# Journal capability names used elsewhere for the same sensors.
CAPABILITY = {SOURCE_CAMERA: "camera", SOURCE_SCREEN: "screen", SOURCE_MICROPHONE: "microphone"}
# Consecutive missing frames before a source counts as unavailable.
MISSED_FRAMES = 12
# A published microphone that yields no audio for this long (device gone, failed to open) is reported.
MIC_SILENCE_S = 5.0
# A media session that stayed connected this long was healthy: a drop after it starts the reconnect backoff over,
# as the control connection does (remote.HEALTHY_CONNECTION_S, #143).
HEALTHY_SESSION_S = 60.0
# A session whose media (frames or audio) kept flowing this long after its first frame or chunk was healthy too.
# The first frame alone is not enough: a server that accepts a session and drops it at once would otherwise get a
# retry (and a media-token request) every second indefinitely (#149).
HEALTHY_MEDIA_S = 10.0
# Top simulcast layer per video source (#94): the console's opened candidate subscribes to it,
# grid tiles to the lowest layer. The Python SDK (livekit 1.2.x) accepts only the top layer's
# encoding plus ``simulcast=True``; libwebrtc derives the lower layers from the source size
# (for 640x480 roughly 320x240 and 160x120, each a quarter of the pixels).
VIDEO_ENCODING = {SOURCE_CAMERA: (700_000, 15.0), SOURCE_SCREEN: (900_000, 5.0)}


def publish_options(rtc, source_kind, name: str):
    """Track publish options asking for simulcast layers, when the SDK supports them."""
    bitrate, framerate = VIDEO_ENCODING[name]
    encoding = getattr(rtc, "VideoEncoding", None)
    try:
        if encoding is None:
            raise TypeError("no VideoEncoding")
        return rtc.TrackPublishOptions(source=source_kind, simulcast=True,
                                       video_encoding=encoding(max_bitrate=bitrate, max_framerate=framerate))
    except TypeError:
        return rtc.TrackPublishOptions(source=source_kind)


class LivePublisher:
    def __init__(self) -> None:
        self.publishing = False
        self.viewers = 0
        self.audit: list[str] = []

    def viewer_joined(self) -> None:
        self.viewers += 1
        if not self.publishing:
            self.publishing = True
            self.audit.append("START_LIVE")

    def viewer_left(self) -> str | None:
        self.viewers = max(0, self.viewers - 1)
        if self.viewers == 0 and self.publishing:
            self.publishing = False
            self.audit.append("STOP_LIVE")
            return "STOP_LIVE"
        return None


class MediaTokenError(Exception):
    """The control plane refused a media token (status 401/403: revoked; 409: policy or state)."""

    def __init__(self, status: int) -> None:
        super().__init__(f"media token refused ({status})")
        self.status = status


def fetch_media_token(api: str, credentials: dict[str, Any], *, cert=None, post: Callable | None = None, kind: str = "laptop") -> dict[str, Any]:
    """Exchange the device credential for a short-lived, publish-only LiveKit token.

    The laptop asks on its managed-desktop path (/api/v1/desktop/..., behind the mTLS ingress); a
    paired phone asks on /api/v1/sessions/.../media/token.
    """
    if post is None:
        import requests
        post = requests.post
    prefix = "desktop" if kind == "laptop" else "sessions"
    response = post(api.rstrip("/") + f"/api/v1/{prefix}/{credentials['session_id']}/media/token", headers={
        "Authorization": "Bearer " + credentials["refresh_token"],
        "X-Device-Credential-Id": credentials["device_credential_id"],
    }, timeout=(5, 10), allow_redirects=False, cert=cert)
    if response.status_code != 200:
        raise MediaTokenError(response.status_code)
    grant = response.json()
    url, token, sources = grant.get("url"), grant.get("token"), grant.get("sources")
    if not isinstance(url, str) or not isinstance(token, str) or not token or not isinstance(sources, list):
        raise ValueError("media token response is malformed")
    scheme = urlparse(url).scheme
    if scheme not in {"ws", "wss"} or (current_mode() is ProductMode.PRODUCT and scheme != "wss"):
        raise PermissionError("Live media requires a wss:// media server in product mode")
    return grant


def bgr_to_rgba(image):
    import cv2
    return cv2.cvtColor(image, cv2.COLOR_BGR2RGBA)


def jpeg_to_rgba(data: bytes):
    import cv2
    import numpy as np
    image = cv2.imdecode(np.frombuffer(data, dtype=np.uint8), cv2.IMREAD_COLOR)
    return None if image is None else bgr_to_rgba(image)


class LiveKitPublisher:
    """Publish the laptop's sensors to the exam room while ``should_publish()`` holds.

    Frames are pulled from the agent's existing capture (the camera is never opened twice).
    Leaving the active state (pause, end, revocation, lost connection) disconnects, which
    unpublishes every track.
    """

    def __init__(self, *, token: Callable[[], dict[str, Any]], should_publish: Callable[[], bool],
                 allowed: Callable[[], set[str]], report_unavailable: Callable[[str, str], None],
                 camera_frame: Callable[[], Any] | None = None, screen_frame: Callable[[], bytes | None] | None = None,
                 microphone: Callable[[], bytes | None] | None = None,
                 microphone_stop: Callable[[], None] | None = None, rtc_module: Any = None,
                 camera_fps: float = 8.0, screen_fps: float = 1.0, idle_poll: float = 0.5,
                 rng: random.Random | None = None, cap_s: float = 30.0) -> None:
        self.token = token
        self.should_publish = should_publish
        self.allowed = allowed
        self.report_unavailable = report_unavailable
        self.camera_frame = camera_frame
        self.screen_frame = screen_frame
        self.microphone = microphone
        self.microphone_stop = microphone_stop
        self._rtc = rtc_module
        self.camera_interval = 1.0 / max(0.2, camera_fps)
        self.screen_interval = 1.0 / max(0.1, screen_fps)
        self.idle_poll = idle_poll
        self.rng = rng
        self.cap_s = cap_s
        self.room: Any = None
        self.published: set[str] = set()
        self.frames_sent: dict[str, int] = {}
        self._reported: set[str] = set()
        self.failures = 0
        self.revoked = False

    @property
    def rtc(self):
        if self._rtc is None:
            from livekit import rtc
            self._rtc = rtc
        return self._rtc

    def _unavailable(self, source: str, reason: str) -> None:
        if source in self._reported:
            return
        self._reported.add(source)
        try:
            self.report_unavailable(CAPABILITY.get(source, source), reason)
        except Exception:
            log.warning("Could not journal unavailable live media (%s)", source)

    async def run(self, stop: asyncio.Event) -> None:
        from agent.remote import reconnect_delay
        while not stop.is_set():
            if not self.should_publish():
                await self._disconnect()
                await _wait(stop, self.idle_poll)
                continue
            try:
                await self._session(stop)
                self.failures = 0
                continue
            except asyncio.CancelledError:
                raise
            except MediaTokenError as error:
                self.failures += 1
                self.revoked = error.status in {401, 403}
                reason = "credential_revoked" if self.revoked else "token_refused"
            except Exception as error:
                self.failures += 1
                reason = "media_unavailable"
                log.warning("Live media unavailable (%s); the exam continues", type(error).__name__)
            finally:
                await self._disconnect()
            for source in (SOURCE_CAMERA, SOURCE_SCREEN, SOURCE_MICROPHONE):
                if source in self.allowed():
                    self._unavailable(source, reason)
            await _wait(stop, reconnect_delay(self.failures, cap=self.cap_s, rng=self.rng))

    async def _session(self, stop: asyncio.Event) -> None:
        rtc = self.rtc
        grant = await asyncio.to_thread(self.token)
        self.revoked = False
        granted = set(grant.get("sources") or [])
        room = rtc.Room()
        self.room = room
        await room.connect(grant["url"], grant["token"], rtc.RoomOptions(auto_subscribe=False))
        connected_at = asyncio.get_running_loop().time()
        # name -> (capture source, publication). Reconciled against allowed() on every pass, so a
        # consent withdrawal or policy change while connected unpublishes that source at once.
        sources: dict[str, Any] = {}
        publications: dict[str, Any] = {}
        loop = asyncio.get_running_loop()
        due: dict[str, float] = {}
        missed: dict[str, int] = {}
        first_media_at: float | None = None

        def media_flowed() -> None:
            """Media was sent: once it has flowed for HEALTHY_MEDIA_S this session counts as healthy (#143, #149)."""
            nonlocal first_media_at
            now = loop.time()
            if first_media_at is None:
                first_media_at = now
            if now - first_media_at >= HEALTHY_MEDIA_S:
                self.failures = 0

        def live(name: str) -> bool:
            """Still allowed to send this source right now (rechecked after every await)."""
            return not stop.is_set() and self.should_publish() and name in sources and name in self.allowed()

        while not stop.is_set() and self.should_publish():
            if loop.time() - connected_at >= HEALTHY_SESSION_S:
                self.failures = 0  # a healthy session: a drop now starts the backoff over (#143)
            if not room.isconnected():
                raise ConnectionError("media room disconnected")
            wanted = granted & set(self.allowed())
            for name in [name for name in sources if name not in wanted]:
                await self._unpublish(room, name, sources, publications)
            if not self.should_publish():
                break
            for name in sorted(wanted - set(sources), key=(SOURCE_CAMERA, SOURCE_SCREEN, SOURCE_MICROPHONE).index):
                published = await self._publish(room, name)
                if published is None:
                    continue
                sources[name], publications[name] = published
                due[name], missed[name] = loop.time(), 0
                if not live(name):
                    break
            for name in list(sources):
                if not live(name):
                    continue
                source = sources[name]
                if name == SOURCE_MICROPHONE:
                    chunk = await asyncio.to_thread(self.microphone)
                    if chunk and live(name):
                        due[name] = loop.time()
                        self._reported.discard(name)
                        samples = len(chunk) // 2
                        await source.capture_frame(rtc.AudioFrame(chunk[:samples * 2], 48_000, 1, samples))
                        media_flowed()
                    elif not chunk and live(name) and loop.time() - due[name] >= MIC_SILENCE_S:
                        # due[] holds the time of the last audio for the microphone.
                        self._unavailable(name, "no_audio")
                    continue
                if loop.time() < due[name]:
                    continue
                due[name] = loop.time() + (self.camera_interval if name == SOURCE_CAMERA else self.screen_interval)
                try:
                    raw = await asyncio.to_thread(self.camera_frame if name == SOURCE_CAMERA else self.screen_frame)
                    rgba = None if raw is None else bgr_to_rgba(raw) if name == SOURCE_CAMERA else jpeg_to_rgba(raw)
                except Exception:
                    rgba = None
                if not live(name):
                    continue
                if rgba is None:
                    missed[name] += 1
                    if missed[name] >= MISSED_FRAMES:
                        self._unavailable(name, "no_frames")
                    continue
                missed[name] = 0
                self._reported.discard(name)
                height, width = rgba.shape[:2]
                source.capture_frame(rtc.VideoFrame(width, height, rtc.VideoBufferType.RGBA, rgba.tobytes()))
                self.frames_sent[name] = self.frames_sent.get(name, 0) + 1
                media_flowed()
            await asyncio.sleep(0.02 if SOURCE_MICROPHONE in sources else 0.05)

    async def _publish(self, room, name: str):
        rtc = self.rtc
        if name == SOURCE_CAMERA and self.camera_frame is not None:
            return await self._publish_video(room, "camera", rtc.TrackSource.SOURCE_CAMERA, 640, 480, False)
        if name == SOURCE_SCREEN and self.screen_frame is not None:
            return await self._publish_video(room, "screen", rtc.TrackSource.SOURCE_SCREENSHARE, 768, 432, True)
        if name == SOURCE_MICROPHONE and self.microphone is not None:
            audio = rtc.AudioSource(48_000, 1)
            track = rtc.LocalAudioTrack.create_audio_track("microphone", audio)
            publication = await room.local_participant.publish_track(track, rtc.TrackPublishOptions(source=rtc.TrackSource.SOURCE_MICROPHONE))
            self.published.add(SOURCE_MICROPHONE)
            return audio, publication
        return None

    async def _unpublish(self, room, name: str, sources: dict[str, Any], publications: dict[str, Any]) -> None:
        """Stop sending one source now; if the server cannot be told, drop the whole connection."""
        sources.pop(name, None)
        publication = publications.pop(name, None)
        self.published.discard(name)
        if name == SOURCE_MICROPHONE:
            self._stop_microphone()
        sid = getattr(publication, "sid", None)
        if not sid:
            raise ConnectionError(f"cannot unpublish {name}")
        await room.local_participant.unpublish_track(sid)

    def _stop_microphone(self) -> None:
        if self.microphone_stop is None:
            return
        try:
            self.microphone_stop()
        except Exception:
            log.warning("Microphone capture did not stop cleanly")

    async def _publish_video(self, room, name: str, kind, width: int, height: int, screencast: bool):
        rtc = self.rtc
        source = rtc.VideoSource(width, height, is_screencast=screencast) if screencast else rtc.VideoSource(width, height)
        track = rtc.LocalVideoTrack.create_video_track(name, source)
        publication = await room.local_participant.publish_track(track, publish_options(rtc, kind, SOURCE_SCREEN if screencast else SOURCE_CAMERA))
        self.published.add(SOURCE_SCREEN if screencast else SOURCE_CAMERA)
        return source, publication

    async def _disconnect(self) -> None:
        room, self.room = self.room, None
        if SOURCE_MICROPHONE in self.published:
            self._stop_microphone()
        self.published.clear()
        if room is not None:
            try:
                await asyncio.wait_for(room.disconnect(), 5)
            except Exception:
                log.warning("Media room did not close cleanly")


async def _wait(stop: asyncio.Event, seconds: float) -> None:
    try:
        await asyncio.wait_for(stop.wait(), max(0.0, seconds))
    except asyncio.TimeoutError:
        pass
