"""End-to-end LiveKit media against a real livekit-server (skipped unless PROCTOR_TEST_LIVEKIT=1).

The control plane (server/tools/livekit-harness.ts) issues the laptop's publish-only token and a
staff subscribe-only token; the laptop publisher sends synthetic camera and screen frames; a
server-side subscriber receives them; the media server's signed webhooks reach the control plane,
which records STREAM_LOST when the laptop leaves and STREAM_RESTORED when it returns.

    PROCTOR_TEST_LIVEKIT=1 [LIVEKIT_SERVER_BIN=...] pytest tests/test_livekit_integration.py
"""
import asyncio
import json
import os
import re
import shutil
import socket
import subprocess
import sys
import time
from pathlib import Path

import numpy as np
import pytest

pytestmark = pytest.mark.skipif(os.environ.get("PROCTOR_TEST_LIVEKIT") != "1", reason="set PROCTOR_TEST_LIVEKIT=1 to run against livekit-server")

ROOT = Path(__file__).resolve().parents[1]
# PROCTOR_TEST_LIVEKIT_PORT moves the media server's three ports, so parallel runs do not collide.
LK_PORT = int(os.environ.get("PROCTOR_TEST_LIVEKIT_PORT", "17880"))
LK_TCP, LK_UDP = LK_PORT + 1, LK_PORT + 2
KEY, SECRET = "devkey", "secret"


def _binary() -> Path:
    if os.environ.get("LIVEKIT_SERVER_BIN"):
        return Path(os.environ["LIVEKIT_SERVER_BIN"])
    for parent in [ROOT, *ROOT.parents]:
        candidate = parent / ".local" / "livekit" / "bin" / ("livekit-server.exe" if sys.platform == "win32" else "livekit-server")
        if candidate.is_file():
            return candidate
    pytest.skip("livekit-server binary not found; set LIVEKIT_SERVER_BIN")


def _wait_port(port: int, timeout: float = 20) -> None:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        with socket.socket() as probe:
            if probe.connect_ex(("127.0.0.1", port)) == 0:
                return
        time.sleep(0.1)
    raise TimeoutError(f"port {port} did not open")


@pytest.fixture
def stack(tmp_path):
    node = shutil.which("node")
    if not node:
        pytest.skip("node is required for the control-plane harness")
    env = {**os.environ, "LIVEKIT_URL": f"ws://127.0.0.1:{LK_PORT}", "LIVEKIT_API_KEY": KEY, "LIVEKIT_API_SECRET": SECRET, "LOG_LEVEL": "warn"}
    harness = subprocess.Popen([node, "--import", "tsx", "tools/livekit-harness.ts"], cwd=ROOT / "server", env=env,
                               stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True)
    media = None
    log = open(tmp_path / "livekit.log", "w")
    try:
        info = json.loads(harness.stdout.readline())
        config = f"""
port: {LK_PORT}
bind_addresses: ["127.0.0.1"]
rtc:
  tcp_port: {LK_TCP}
  udp_port: {LK_UDP}
  use_external_ip: false
  node_ip: 127.0.0.1
keys:
  {KEY}: {SECRET}
webhook:
  api_key: {KEY}
  urls: ["{info['api']}/api/v1/media/livekit-webhook"]
"""
        media = subprocess.Popen([str(_binary()), "--dev", "--bind", "127.0.0.1", "--config-body", config], stdout=log, stderr=subprocess.STDOUT)
        _wait_port(LK_PORT)
        info["_harness"] = harness
        yield info, tmp_path / "livekit.log"
    finally:
        for process in (media, harness):
            if process is not None:
                process.terminate()
                try:
                    process.wait(10)
                except subprocess.TimeoutExpired:
                    process.kill()
        log.close()


def _server_events(info) -> list[dict]:
    import requests
    response = requests.get(f"{info['api']}/api/v1/sessions/{info['session_id']}", headers={"cookie": info["staff"]["cookie"]}, timeout=5)
    response.raise_for_status()
    return [event for event in response.json()["server_events"] if event["event_type"].startswith("STREAM_")]


def test_laptop_publishes_staff_subscribes_and_stream_loss_is_alerted(stack):
    import cv2
    import requests
    from livekit import rtc
    from agent.live_publisher import LiveKitPublisher, fetch_media_token
    info, log_path = stack
    t0 = time.monotonic()

    def camera():
        frame = np.zeros((240, 320, 3), dtype=np.uint8)
        frame[:, :, 1] = int((time.monotonic() - t0) * 40) % 255
        return frame

    def screen():
        ok, data = cv2.imencode(".jpg", np.full((216, 384, 3), 200, dtype=np.uint8))
        return data.tobytes() if ok else None

    reports: list[tuple[str, str]] = []

    async def scenario():
        active = {"on": True}
        stop = asyncio.Event()
        tone = (np.sin(np.arange(480) / 48_000 * 2 * np.pi * 440) * 3000).astype("<i2").tobytes()
        publisher = LiveKitPublisher(token=lambda: fetch_media_token(info["api"], info["credentials"]), should_publish=lambda: active["on"],
                                     allowed=lambda: {"camera", "screen_share", "microphone"}, report_unavailable=lambda c, r: reports.append((c, r)),
                                     camera_frame=camera, screen_frame=screen, microphone=lambda: tone, camera_fps=10, screen_fps=2, cap_s=2.0)
        task = asyncio.create_task(publisher.run(stop))

        grant = requests.post(f"{info['api']}/api/v1/exams/{info['exam_id']}/media/token",
                              headers={"cookie": info["viewer"]["cookie"], "x-csrf-token": info["viewer"]["csrf"]}, timeout=5).json()
        room = rtc.Room()
        received: dict[str, int] = {}
        identities: set[str] = set()
        simulcast: dict[str, bool] = {}
        consumers = []

        async def consume(track, name):
            async for _event in rtc.VideoStream(track):
                received[name] = received.get(name, 0) + 1

        @room.on("track_published")
        def _published(publication, participant):
            publication.set_subscribed(True)

        @room.on("track_subscribed")
        def _subscribed(track, publication, participant):
            identities.add(participant.identity)
            if track.kind == rtc.TrackKind.KIND_AUDIO:
                received["microphone"] = received.get("microphone", 0) + 1
            if track.kind == rtc.TrackKind.KIND_VIDEO:
                simulcast["screen" if publication.source == rtc.TrackSource.SOURCE_SCREENSHARE else "camera"] = publication.simulcasted
                name = "screen" if publication.source == rtc.TrackSource.SOURCE_SCREENSHARE else "camera"
                consumers.append(asyncio.create_task(consume(track, name)))

        await room.connect(grant["url"], grant["token"])
        deadline = time.monotonic() + 45
        while time.monotonic() < deadline and not (received.get("camera", 0) >= 10 and received.get("screen", 0) >= 3):
            await asyncio.sleep(0.2)
        print("subscriber received frames:", received, "from", identities)
        assert received.get("camera", 0) >= 10 and received.get("screen", 0) >= 3, received
        assert received.get("microphone") == 1, "the consented microphone is published"
        print("simulcast:", simulcast)
        assert simulcast.get("camera") is True, "camera published with simulcast layers"
        # One identity per token (#129): `session:device:kind:<hex>`.
        assert len(identities) >= 1 and all(re.fullmatch(f"{info['session_id']}:{info['credentials']['device_credential_id']}:laptop:[0-9a-f]{{12}}", i)
                                            for i in identities), identities

        # The laptop leaves (pause, crash or network loss): the media server's signed webhook raises the alert.
        active["on"] = False
        deadline = time.monotonic() + 30
        both = {"laptop:camera", "laptop:screen_share"}
        streams = lambda kind: {e["details"]["stream"] for e in _server_events(info) if e["event_type"] == kind}
        while time.monotonic() < deadline and not streams("STREAM_LOST") >= both:
            await asyncio.sleep(0.5)
        active["on"] = True
        deadline = time.monotonic() + 30
        while time.monotonic() < deadline and not streams("STREAM_RESTORED") >= both:
            await asyncio.sleep(0.5)
        stop.set()
        await asyncio.wait_for(task, 15)
        for consumer in consumers:
            consumer.cancel()

        # #111: ending the viewer's control-plane access removes it from the media room.
        assert room.connection_state == rtc.ConnectionState.CONN_CONNECTED
        harness = info["_harness"]
        harness.stdin.write("revoke-viewer\n")
        harness.stdin.flush()
        revoked = json.loads(await asyncio.to_thread(harness.stdout.readline))
        print("revocation:", revoked)
        assert revoked["queued"] == [{"identity": grant["identity"], "reason": "staff_session_ended"}]
        assert revoked["removed"] == 1 and revoked["failed"] == 0
        deadline = time.monotonic() + 10
        while time.monotonic() < deadline and room.connection_state == rtc.ConnectionState.CONN_CONNECTED:
            await asyncio.sleep(0.2)
        assert room.connection_state != rtc.ConnectionState.CONN_CONNECTED, "the revoked viewer was removed from the room"
        await room.disconnect()
        return received

    try:
        asyncio.run(scenario())
    finally:
        print("--- livekit-server log tail ---")
        print("\n".join(log_path.read_text(errors="replace").splitlines()[-15:]))
    events = _server_events(info)
    print("server events:", json.dumps(events))
    assert reports == []
    lost = [e for e in events if e["event_type"] == "STREAM_LOST"]
    restored = [e for e in events if e["event_type"] == "STREAM_RESTORED"]
    assert {e["details"]["stream"] for e in lost} >= {"laptop:camera", "laptop:screen_share"}
    assert {e["details"]["stream"] for e in restored} >= {"laptop:camera", "laptop:screen_share"}
    # LiveKit webhook times have one-second resolution, so a stream that returns within the same
    # second is reported as 0 ms lost; the duration is never negative or missing.
    assert all(isinstance(e["details"]["lost_ms"], int) and e["details"]["lost_ms"] >= 0 for e in restored)


def _harness(info, command: str) -> dict:
    harness = info["_harness"]
    harness.stdin.write(command + "\n")
    harness.stdin.flush()
    return json.loads(harness.stdout.readline())


def test_evicted_participants_cannot_rejoin_with_their_still_valid_tokens(stack):
    """#129: a staff viewer and an AI worker removed from the room rejoin with the token they still
    hold; LiveKit lets them in, its signed participant_joined webhook reaches the control plane, and
    the eviction loop removes them again (judge3's rejoin.py, against a real livekit-server)."""
    import requests
    from livekit import rtc
    info, log_path = stack
    viewer = requests.post(f"{info['api']}/api/v1/exams/{info['exam_id']}/media/token",
                           headers={"cookie": info["viewer"]["cookie"], "x-csrf-token": info["viewer"]["csrf"]}, timeout=5).json()
    worker = requests.post(f"{info['api']}/api/v1/exams/{info['exam_id']}/media/worker-token",
                           headers={"authorization": f"Bearer {info['worker']['credential']}"}, timeout=5).json()
    assert viewer["identity"] != worker["identity"]

    async def connected(grant):
        room = rtc.Room()
        await room.connect(grant["url"], grant["token"])
        assert room.connection_state == rtc.ConnectionState.CONN_CONNECTED
        return room

    async def gone(room, seconds: float) -> bool:
        deadline = time.monotonic() + seconds
        while time.monotonic() < deadline and room.connection_state == rtc.ConnectionState.CONN_CONNECTED:
            await asyncio.sleep(0.2)
        return room.connection_state != rtc.ConnectionState.CONN_CONNECTED

    async def evict_again(grant) -> dict:
        # The worker's eviction loop, run until the rejoin's webhook has queued a removal and it ran.
        deadline = time.monotonic() + 20
        while time.monotonic() < deadline:
            result = await asyncio.to_thread(_harness, info, "process")
            if result["removed"]:
                return result
            await asyncio.sleep(0.3)
        raise AssertionError(f"no removal queued for the rejoined {grant['identity']}")

    async def scenario():
        for grant, command, reason in [(viewer, "revoke-viewer", "staff_session_ended"), (worker, "revoke-worker", "worker_credential_revoked")]:
            first = await connected(grant)
            revoked = await asyncio.to_thread(_harness, info, command)
            print(command, revoked)
            assert {"identity": grant["identity"], "reason": reason} in revoked["queued"]
            assert revoked["removed"] >= 1
            assert await gone(first, 10), f"{grant['identity']} removed"
            await first.disconnect()
            # Rejoin with the same, still valid token: admitted by LiveKit, then evicted again.
            again = await connected(grant)
            print("rejoined:", grant["identity"])
            result = await evict_again(grant)
            print("evicted again:", result)
            assert {"identity": grant["identity"], "reason": "rejoined_after_revocation"} in result["queued"]
            assert await gone(again, 10), f"the rejoined {grant['identity']} was evicted again"
            await again.disconnect()

    try:
        asyncio.run(scenario())
    finally:
        print("--- livekit-server log tail ---")
        print("\n".join(log_path.read_text(errors="replace").splitlines()[-15:]))
