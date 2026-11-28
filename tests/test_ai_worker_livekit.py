"""AI worker end to end against a real livekit-server (skipped unless PROCTOR_TEST_LIVEKIT=1).

A fake laptop publishes camera frames with no face for about 10 s and then leaves; a fake
phone publishes its back-camera view of the screen-code QR, first with the session's current
code and then with a wrong one. The worker (subscribe-only, hidden, worker credential) must
report FACE_ABSENT with a start and an end, and SCREEN_CODE_MISMATCH, and the control plane
must put them in the invigilator queue.

    PROCTOR_TEST_LIVEKIT=1 [LIVEKIT_SERVER_BIN=...] pytest tests/test_ai_worker_livekit.py
"""
import asyncio
import json
import os
import shutil
import subprocess
import time
from pathlib import Path

import numpy as np
import pytest

from tests.test_livekit_integration import _binary, _wait_port

pytestmark = pytest.mark.skipif(os.environ.get("PROCTOR_TEST_LIVEKIT") != "1", reason="set PROCTOR_TEST_LIVEKIT=1 to run against livekit-server")

ROOT = Path(__file__).resolve().parents[1]
# PROCTOR_TEST_LIVEKIT_PORT moves the three ports (base, +1, +2) so parallel runs do not collide.
_LK_BASE = int(os.environ.get("PROCTOR_TEST_LIVEKIT_PORT", "17890"))
LK_PORT, LK_TCP, LK_UDP = _LK_BASE, _LK_BASE + 1, _LK_BASE + 2
#: Frame rate of the in-process phone publisher in the room-scan test.
SCAN_FPS = 8
KEY, SECRET = "devkey", "secret"


@pytest.fixture
def stack(tmp_path):
    node = shutil.which("node")
    if not node:
        pytest.skip("node is required for the control-plane harness")
    # Flag stills (#107) are stored encrypted in a private evidence directory.
    evidence = tmp_path / "evidence"
    env = {**os.environ, "LIVEKIT_URL": f"ws://127.0.0.1:{LK_PORT}", "LIVEKIT_API_KEY": KEY, "LIVEKIT_API_SECRET": SECRET, "LOG_LEVEL": "warn",
           "EVIDENCE_DIR": str(evidence)}
    harness = subprocess.Popen([node, "--import", "tsx", "tools/ai-worker-harness.ts"], cwd=ROOT / "server", env=env,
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


def qr_frame(code: str) -> np.ndarray:
    """The phone's view: a desk-grey frame with the badge QR at about 6 px per module."""
    import cv2
    qr = cv2.QRCodeEncoder.create().encode("PPSC1:" + code)
    qr = cv2.resize(qr, None, fx=6, fy=6, interpolation=cv2.INTER_NEAREST)
    qr = cv2.copyMakeBorder(qr, 24, 24, 24, 24, cv2.BORDER_CONSTANT, value=255)
    frame = np.full((480, 640), 90, np.uint8)
    y, x = (480 - qr.shape[0]) // 2, (640 - qr.shape[1]) // 2
    frame[y:y + qr.shape[0], x:x + qr.shape[1]] = qr
    return cv2.cvtColor(frame, cv2.COLOR_GRAY2RGBA)


def test_worker_flags_absent_face_and_wrong_screen_code_into_the_queue(stack):
    import requests
    from livekit import rtc
    from agent.live_publisher import fetch_media_token
    from ai_worker.control import WorkerConfig
    from ai_worker.service import AiWorker
    info, log_path = stack
    api = info["api"]
    staff = {"cookie": info["staff"]["cookie"]}

    async def publisher(credentials, frame, seconds, fps=5, kind="laptop"):
        grant = await asyncio.to_thread(lambda: fetch_media_token(api, credentials, kind=kind))
        room = rtc.Room()
        await room.connect(grant["url"], grant["token"], rtc.RoomOptions(auto_subscribe=False))
        source = rtc.VideoSource(640, 480)
        track = rtc.LocalVideoTrack.create_video_track("camera", source)
        await room.local_participant.publish_track(track, rtc.TrackPublishOptions(source=rtc.TrackSource.SOURCE_CAMERA))
        deadline = time.monotonic() + seconds
        while time.monotonic() < deadline:
            rgba = await frame(time.monotonic() - (deadline - seconds))
            source.capture_frame(rtc.VideoFrame(640, 480, rtc.VideoBufferType.RGBA, rgba.tobytes()))
            await asyncio.sleep(1 / fps)
        await room.disconnect()

    async def empty_desk(_elapsed):
        # A lit, faceless webcam view with some texture.
        frame = np.full((480, 640, 4), 255, np.uint8)
        frame[:, :, :3] = 140
        frame[300:, :, :3] = 80
        return frame

    current = {"code": None, "at": 0.0}

    async def phone_view(elapsed):
        if elapsed >= 12:
            return qr_frame("WXYZ23" if current["code"] != "WXYZ23" else "WXYZ24")
        if time.monotonic() - current["at"] > 1:
            current["code"] = (await asyncio.to_thread(lambda: requests.get(f"{api}/harness/screen-code", timeout=5).json()))["code"]
            current["at"] = time.monotonic()
        return qr_frame(current["code"])

    async def scenario():
        stop = asyncio.Event()
        worker = AiWorker(WorkerConfig(api=api, token=info["worker_token"], exam_id=info["exam_id"], sample_fps=1.0, state_poll_s=2.0))
        worker_task = asyncio.create_task(worker.run(stop))
        await asyncio.sleep(2)
        await asyncio.gather(publisher(info["laptop"], empty_desk, 10), publisher(info["phone"], phone_view, 20, kind="phone"))
        # Let the worker see the tracks go and flush its reports.
        deadline = time.monotonic() + 20
        while time.monotonic() < deadline:
            flags = [e for e in _server_events(api, info, staff) if e["event_type"] == "AI_FLAG"]
            have = {(e["details"]["type"], e["details"]["phase"]) for e in flags}
            if {("FACE_ABSENT", "start"), ("FACE_ABSENT", "end"), ("SCREEN_CODE_MISMATCH", "start")} <= have:
                break
            await asyncio.sleep(0.5)
        stop.set()
        await asyncio.wait_for(worker_task, 15)
        return worker

    try:
        worker = asyncio.run(scenario())
    finally:
        print("--- livekit-server log tail ---")
        print("\n".join(log_path.read_text(errors="replace").splitlines()[-10:]))
    flags = [e for e in _server_events(api, info, staff) if e["event_type"] == "AI_FLAG"]
    print("worker counters:", worker.counters, "outbox sent:", worker.outbox.sent, "dropped:", worker.outbox.dropped)
    print("AI flags:", json.dumps([{k: e["details"].get(k) for k in ("type", "phase", "confidence", "duration_ms")} for e in flags]))
    have = {(e["details"]["type"], e["details"]["phase"]) for e in flags}
    assert ("FACE_ABSENT", "start") in have and ("FACE_ABSENT", "end") in have
    ended = [e for e in flags if e["details"]["type"] == "FACE_ABSENT" and e["details"]["phase"] == "end"]
    assert ended[0]["details"]["duration_ms"] >= 3000, "real duration from the first faceless sample to the laptop leaving"
    assert ("SCREEN_CODE_MISMATCH", "start") in have
    # The valid code was recognised first: no mismatch before the wrong code appeared, and no missing-code flag.
    assert ("SCREEN_CODE_MISSING", "start") not in have
    # The phone did not move; the badge's rotating code is ignored by the placement check.
    assert ("PHONE_VIEW_CHANGED", "start") not in have

    queue = requests.get(f"{api}/api/v1/exams/{info['exam_id']}/queue", headers=staff, timeout=5).json()
    print("queue:", json.dumps([{k: i[k] for k in ("severity", "reason", "types")} for i in queue["items"]]))
    assert queue["items"], "the mismatch opens a queue item"
    item = queue["items"][0]
    assert item["severity"] == "high"
    assert "SCREEN_CODE_MISMATCH" in item["types"]
    assert "FACE_ABSENT" in item["types"], "the overlapping absence folds into the same item"
    assert any(ev["stream"] == "phone:camera" and ev["track_sid"].startswith("TR_") for ev in item["evidence"])

    # #107: the frames that raised the flags are on the item, stored encrypted, shown through the audited thumbnail route.
    print("stills:", json.dumps(item["stills"]), "worker still counters:", {k: v for k, v in worker.counters.items() if k.startswith("stills")})
    assert item["stills"], "the triggering frames are attached to the queue item"
    streams = {still["stream"] for still in item["stills"]}
    assert "phone:camera" in streams, "the wrong screen code's frame"
    still = next(s for s in item["stills"] if s["stream"] == "phone:camera")
    assert still["type"] == "SCREEN_CODE_MISMATCH"
    image = requests.get(api + still["url"], headers=staff, timeout=5)
    assert image.status_code == 200 and image.headers["content-type"] == "image/jpeg"
    import cv2
    decoded = cv2.imdecode(np.frombuffer(image.content, np.uint8), cv2.IMREAD_GRAYSCALE)
    assert decoded is not None and max(decoded.shape) <= 640
    sealed = list((stack_dir := log_path.parent / "evidence").glob("*.bin"))
    assert sealed and all(b"JFIF" not in path.read_bytes()[:64] for path in sealed), f"encrypted at rest in {stack_dir}"


def _server_events(api, info, staff):
    import requests
    response = requests.get(f"{api}/api/v1/sessions/{info['session_id']}", headers=staff, timeout=5)
    response.raise_for_status()
    return response.json()["server_events"]



def placement_frame(code: str) -> np.ndarray:
    """The phone's placement view: the screen-code badge on the left, the candidate's face on the right."""
    import cv2
    from tests.synthetic_face import draw_face
    qr = cv2.QRCodeEncoder.create().encode("PPSC1:" + code)
    qr = cv2.resize(qr, None, fx=6, fy=6, interpolation=cv2.INTER_NEAREST)
    qr = cv2.copyMakeBorder(qr, 24, 24, 24, 24, cv2.BORDER_CONSTANT, value=255)
    frame = draw_face(np.full((480, 640, 3), 110, np.uint8), 480, 240, 80)  # first: drawing blurs the frame
    y = (480 - qr.shape[0]) // 2
    frame[y:y + qr.shape[0], 20:20 + qr.shape[1]] = cv2.cvtColor(qr, cv2.COLOR_GRAY2BGR)
    return cv2.cvtColor(frame, cv2.COLOR_BGR2RGBA)


def scan_frames(degrees: float, step_deg: float) -> list[np.ndarray]:
    """A phone turning across a textured 360-degree scene, as 640x480 RGBA frames."""
    import cv2
    from tests.test_ai_worker_prechecks import pan_frames
    out = []
    for view in pan_frames(degrees, step_deg=step_deg):
        scaled = cv2.resize(view, (640, int(view.shape[0] * 640 / view.shape[1])), interpolation=cv2.INTER_LINEAR)
        frame = np.full((480, 640, 3), 60, np.uint8)
        top = (480 - scaled.shape[0]) // 2
        frame[top:top + scaled.shape[0]] = scaled
        out.append(cv2.cvtColor(frame, cv2.COLOR_BGR2RGBA))
    return out


def test_worker_verifies_pre_exam_placement_and_flags_a_short_room_scan(stack):
    """#101: one placement pass (code and face in the same frame) and one room scan with too little
    coverage (half a turn) that comes back failed, both through a real LiveKit room."""
    import requests
    from livekit import rtc
    from agent.live_publisher import fetch_media_token
    from ai_worker.control import WorkerConfig
    from ai_worker.findings import now_ms
    from ai_worker.service import AiWorker
    info, log_path = stack
    api, pre = info["api"], info["pre"]
    session_id = pre["session_id"]
    phone_headers = {"authorization": f"Bearer {pre['phone']['refresh_token']}", "x-device-credential-id": pre["phone"]["device_credential_id"]}
    phase = {"name": "idle", "started": 0.0}
    scan = scan_frames(180, 3.0)
    current = {"code": None, "at": 0.0}

    def check(step):
        rows = requests.get(f"{api}/api/v1/sessions/{session_id}/checks", headers=phone_headers, timeout=5).json()["steps"]
        return next(r for r in rows if r["step"] == step)

    def post(step, action):
        response = requests.post(f"{api}/api/v1/sessions/{session_id}/checks/{step}/{action}", headers=phone_headers, json={}, timeout=5)
        assert response.status_code == 200, response.text
        return response.json()

    async def phone_view(_elapsed):
        if phase["name"] == "placement":
            if time.monotonic() - current["at"] > 1:
                current["code"] = (await asyncio.to_thread(lambda: requests.get(f"{api}/harness/screen-code?session=pre", timeout=5).json()))["code"]
                current["at"] = time.monotonic()
            return placement_frame(current["code"])
        if phase["name"] == "scan":
            index = int((time.monotonic() - phase["started"]) * SCAN_FPS)
            return scan[min(index, len(scan) - 1)]
        frame = np.full((480, 640, 4), 255, np.uint8)
        frame[:, :, :3] = 110
        return frame

    async def publish(stop):
        grant = await asyncio.to_thread(lambda: fetch_media_token(api, pre["phone"], kind="phone"))
        room = rtc.Room()
        await room.connect(grant["url"], grant["token"], rtc.RoomOptions(auto_subscribe=False))
        source = rtc.VideoSource(640, 480)
        track = rtc.LocalVideoTrack.create_video_track("camera", source)
        # One fixed layer at a fixed rate (#131): with simulcast the subscriber's layer can flip mid-scan,
        # and under the default degradation preference the encoder drops frames to keep resolution, so
        # frames reached the worker too sparsely to measure the pan.
        options = rtc.TrackPublishOptions(source=rtc.TrackSource.SOURCE_CAMERA, simulcast=False,
                                          video_encoding=rtc.VideoEncoding(max_framerate=SCAN_FPS, max_bitrate=1_500_000))
        options.degradation_preference = rtc.DegradationPreference.MAINTAIN_FRAMERATE
        await room.local_participant.publish_track(track, options)
        next_at = time.monotonic()
        while not stop.is_set():
            rgba = await phone_view(0)
            source.capture_frame(rtc.VideoFrame(640, 480, rtc.VideoBufferType.RGBA, rgba.tobytes()))
            # A steady frame clock (sleep to the next tick, not a fixed pause after the work).
            next_at += 1 / SCAN_FPS
            await asyncio.sleep(max(0.0, next_at - time.monotonic()))
        await room.disconnect()

    def samples_since(worker, since_ms):
        """Phone-camera observations the worker recorded for this session since `since_ms` (worker clock)."""
        with worker.prechecks._lock:
            return [o for o in worker.prechecks.observations.get((session_id, "phone:camera"), ()) if o.at >= since_ms]

    async def wait_for(predicate, seconds, what):
        deadline = time.monotonic() + seconds
        while time.monotonic() < deadline:
            if await asyncio.to_thread(predicate):
                return
            await asyncio.sleep(0.25)
        raise AssertionError(f"timed out waiting for {what}")

    async def run_step(worker, step, name, seconds):
        await asyncio.to_thread(post, step, "start")
        # The worker learns of the open window from its state poll before the evidence is shown.
        await wait_for(lambda: worker.prechecks.watching(session_id, "phone:camera"), 10, f"{step} window")
        # ... and samples the phone at the check rate (check_fps 4) before the evidence starts, so a
        # stream still settling (first keyframes, bandwidth estimate) does not thin out the scan (#131).
        await wait_for(lambda: len(samples_since(worker, now_ms() - 2000)) >= 6, 15, f"{step} samples at the check rate")
        phase.update(name=name, started=time.monotonic())
        await asyncio.sleep(seconds)
        await asyncio.to_thread(post, step, "complete")
        phase.update(name="idle")
        await wait_for(lambda: check(step)["state"] not in ("in_progress", "submitted"), 20, f"{step} verdict")
        return check(step)

    async def scenario():
        stop, published = asyncio.Event(), asyncio.Event()
        worker = AiWorker(WorkerConfig(api=api, token=info["worker_token"], exam_id=info["exam_id"], sample_fps=1.0,
                                       state_poll_s=2.0, check_poll_s=1.0))
        worker_task = asyncio.create_task(worker.run(stop))
        publisher = asyncio.create_task(publish(published))
        await asyncio.sleep(3)
        placement = await run_step(worker, "placement", "placement", 4)
        room_scan = await run_step(worker, "room_scan", "scan", len(scan) / SCAN_FPS + 0.5)
        published.set()
        await publisher
        stop.set()
        await asyncio.wait_for(worker_task, 15)
        return worker, placement, room_scan

    try:
        worker, placement, room_scan = asyncio.run(scenario())
    finally:
        print("--- livekit-server log tail ---")
        print("\n".join(log_path.read_text(errors="replace").splitlines()[-10:]))
    staff = {"cookie": info["staff"]["cookie"]}
    timeline = _server_events(api, {"session_id": session_id}, staff)
    events = [e for e in timeline if e["event_type"].startswith("CHECK_")]
    print("worker counters:", {k: v for k, v in worker.counters.items() if k.startswith("check")})
    print("check events:", json.dumps([{"type": e["event_type"], **{k: e["details"].get(k) for k in ("step", "attempt", "via", "reasons")}} for e in events]))
    assert placement["state"] == "passed", placement
    assert room_scan["state"] in ("failed", "needs_review"), room_scan
    verdict = next(e for e in events if e["details"].get("step") == "room_scan" and e["details"].get("via") == "worker")
    assert "coverage_low" in verdict["details"]["reasons"]
    covered = next(int(r.split(":")[1]) for r in verdict["details"]["reasons"] if r.startswith("coverage_deg:"))
    assert 60 <= covered < 300, covered
    assert not any(e["event_type"] == "AI_FLAG" for e in timeline), "no findings before the exam"


def test_worker_runs_tier1_on_a_randomly_audited_session(stack):
    """Tier 1 end to end (#100): the random audit (rate 1 for the test) picks the in-exam session
    and the object detector, YuNet and head pose run on its webcam frames within the budget.
    The synthetic face is one person with no phone or book: no Tier 1 finding is expected."""
    import cv2
    from livekit import rtc
    from agent.live_publisher import fetch_media_token
    from ai_worker.control import WorkerConfig
    from ai_worker.models import find
    from ai_worker.service import AiWorker
    from tests.synthetic_face import face_frame
    if find("nanodet") is None or find("yunet") is None:
        pytest.skip("Tier 1 models not present under .local/models")
    info, log_path = stack
    api = info["api"]
    frame = cv2.cvtColor(face_frame(), cv2.COLOR_BGR2RGBA)

    async def scenario():
        stop = asyncio.Event()
        worker = AiWorker(WorkerConfig(api=api, token=info["worker_token"], exam_id=info["exam_id"], sample_fps=1.0, state_poll_s=1.0,
                                       audit_rate=1.0, audit_duration_s=120.0, tier1_fps=4.0, tier1_risk=1000.0))
        worker_task = asyncio.create_task(worker.run(stop))
        await asyncio.sleep(2)
        grant = await asyncio.to_thread(lambda: fetch_media_token(api, info["laptop"], kind="laptop"))
        room = rtc.Room()
        await room.connect(grant["url"], grant["token"], rtc.RoomOptions(auto_subscribe=False))
        source = rtc.VideoSource(640, 480)
        track = rtc.LocalVideoTrack.create_video_track("camera", source)
        await room.local_participant.publish_track(track, rtc.TrackPublishOptions(source=rtc.TrackSource.SOURCE_CAMERA))
        deadline = time.monotonic() + 15
        while time.monotonic() < deadline and worker.counters["tier1.runs.objects"] < 8:
            source.capture_frame(rtc.VideoFrame(640, 480, rtc.VideoBufferType.RGBA, frame.tobytes()))
            await asyncio.sleep(0.1)
        await room.disconnect()
        await asyncio.sleep(1)
        stop.set()
        await asyncio.wait_for(worker_task, 15)
        return worker

    try:
        worker = asyncio.run(scenario())
    finally:
        print("--- livekit-server log tail ---")
        print("\n".join(log_path.read_text(errors="replace").splitlines()[-10:]))
    tier1 = {k: v for k, v in worker.counters.items() if k.startswith("tier1")}
    print("tier1 counters:", tier1, "admitted:", worker.tier1.scheduler.admitted, "skipped:", worker.tier1.scheduler.skipped)
    assert worker.counters["tier1.trigger.audit"] >= 1, "the random audit picked the session"
    assert worker.counters["tier1.runs.objects"] >= 3 and worker.counters["tier1.runs.faces"] >= 3
    assert worker.counters["tier1_samples"] >= 1, "triggered tracks sample between Tier 0 frames"
    staff = {"cookie": info["staff"]["cookie"]}
    flags = [e["details"]["type"] for e in _server_events(api, info, staff) if e["event_type"] == "AI_FLAG"]
    assert not {"SECOND_PERSON", "PHONE_ON_DESK", "BOOK_OR_PAPER", "IDENTITY_MISMATCH", "LOOKING_AWAY_PATTERN"} & set(flags), flags
    assert len(worker.tier1.templates) == 0, "templates dropped when the worker stops"


def _desk_with_badge(seed: int, code: str) -> np.ndarray:
    """A textured phone view (desk and screen) with the screen-code badge in the top-left corner."""
    import cv2
    rng = np.random.default_rng(seed)
    scene = cv2.resize(rng.integers(0, 255, (60, 80), dtype=np.uint8), (640, 480), interpolation=cv2.INTER_NEAREST)
    for _ in range(25):
        cv2.circle(scene, (int(rng.integers(40, 600)), int(rng.integers(40, 440))), int(rng.integers(10, 50)), int(rng.integers(0, 255)), -1)
    qr = cv2.QRCodeEncoder.create().encode("PPSC1:" + code)
    qr = cv2.resize(qr, None, fx=5, fy=5, interpolation=cv2.INTER_NEAREST)
    qr = cv2.copyMakeBorder(qr, 20, 20, 20, 20, cv2.BORDER_CONSTANT, value=255)
    scene[10:10 + qr.shape[0], 10:10 + qr.shape[1]] = qr
    return cv2.cvtColor(scene, cv2.COLOR_GRAY2RGBA)


def test_restarted_worker_keeps_the_stored_placement_reference_and_flags_a_phone_moved_meanwhile(stack):
    """#113: worker A takes the phone's reference view in the exam and stores it on the control
    plane, then stops. The phone is moved while no worker runs. Worker B, with fresh state,
    fetches the stored reference before joining and flags PHONE_VIEW_CHANGED; without it, B would
    have taken the moved view as its reference and never flagged."""
    import requests
    from livekit import rtc
    from agent.live_publisher import fetch_media_token
    from ai_worker.control import WorkerConfig
    from ai_worker.service import AiWorker
    info, log_path = stack
    api = info["api"]
    staff = {"cookie": info["staff"]["cookie"]}
    view = {"seed": 1}
    current = {"code": None, "at": 0.0}

    async def phone_frame():
        if time.monotonic() - current["at"] > 1:
            current["code"] = (await asyncio.to_thread(lambda: requests.get(f"{api}/harness/screen-code", timeout=5).json()))["code"]
            current["at"] = time.monotonic()
        return _desk_with_badge(view["seed"], current["code"])

    async def publish(stop):
        grant = await asyncio.to_thread(lambda: fetch_media_token(api, info["phone"], kind="phone"))
        room = rtc.Room()
        await room.connect(grant["url"], grant["token"], rtc.RoomOptions(auto_subscribe=False))
        source = rtc.VideoSource(640, 480)
        track = rtc.LocalVideoTrack.create_video_track("camera", source)
        await room.local_participant.publish_track(track, rtc.TrackPublishOptions(source=rtc.TrackSource.SOURCE_CAMERA))
        while not stop.is_set():
            source.capture_frame(rtc.VideoFrame(640, 480, rtc.VideoBufferType.RGBA, (await phone_frame()).tobytes()))
            await asyncio.sleep(1 / 5)
        await room.disconnect()

    def config():
        return WorkerConfig(api=api, token=info["worker_token"], exam_id=info["exam_id"], sample_fps=1.0, state_poll_s=1.0, tier1=False)

    def moved_flags():
        return [e for e in _server_events(api, info, staff)
                if e["event_type"] == "AI_FLAG" and e["details"]["type"] == "PHONE_VIEW_CHANGED" and e["details"]["phase"] == "start"]

    async def scenario():
        published = asyncio.Event()
        publisher = asyncio.create_task(publish(published))
        stop_a = asyncio.Event()
        a = AiWorker(config())
        task_a = asyncio.create_task(a.run(stop_a))
        deadline = time.monotonic() + 30
        while time.monotonic() < deadline and not a.counters["baseline.stored.placement_reference"]:
            await asyncio.sleep(0.25)
        stop_a.set()
        await asyncio.wait_for(task_a, 15)
        view["seed"] = 2  # the phone is moved while no worker watches
        await asyncio.sleep(2)
        stop_b = asyncio.Event()
        b = AiWorker(config())
        task_b = asyncio.create_task(b.run(stop_b))
        deadline = time.monotonic() + 40
        while time.monotonic() < deadline and not await asyncio.to_thread(moved_flags):
            await asyncio.sleep(0.5)
        stop_b.set()
        await asyncio.wait_for(task_b, 15)
        published.set()
        await publisher
        return a, b

    try:
        a, b = asyncio.run(scenario())
    finally:
        print("--- livekit-server log tail ---")
        print("\n".join(log_path.read_text(errors="replace").splitlines()[-10:]))
    print("worker A:", {k: v for k, v in a.counters.items() if "baseline" in k or "placement" in k})
    print("worker B:", {k: v for k, v in b.counters.items() if "baseline" in k or "placement" in k})
    assert a.counters["baseline.stored.placement_reference"] == 1, dict(a.counters)
    assert b.counters["baseline.restored.placement_reference"] == 1
    assert b.counters["placement.reference_reused"] >= 1, "B compared with the stored view, not its first frame"
    assert moved_flags(), "the phone moved during the restart is flagged"
    assert len(b.placement_refs) == 0, "references dropped when the worker stops"


def test_phone_back_and_front_are_two_views_end_to_end(stack):
    """#115: the phone publishes `phone-back` (desk view with the screen code) and `phone-front`
    (room view, with a second person in it). The front camera is muted for a while, as between
    glances, then shows the same room again. The worker must flag SECOND_PERSON on the room view
    only, never a missing screen code or a moved phone, and store one placement reference per
    camera. Then the back track is unpublished while the front one stays: the control plane must
    report the phone camera stream lost (LiveKit webhook with the track name); the front track
    going away later is not a lost stream."""
    import cv2
    import requests
    from livekit import rtc
    from agent.live_publisher import fetch_media_token
    from ai_worker.control import WorkerConfig
    from ai_worker.service import AiWorker
    from tests.synthetic_face import face_frame
    info, log_path = stack
    api = info["api"]
    staff = {"cookie": info["staff"]["cookie"]}
    room_view = cv2.cvtColor(face_frame(), cv2.COLOR_BGR2RGBA)
    other_scene = _desk_with_badge(7, "ABCDEF")
    current = {"code": None, "at": 0.0}
    phase = {"front_muted": False}

    async def desk_frame():
        if time.monotonic() - current["at"] > 1:
            current["code"] = (await asyncio.to_thread(lambda: requests.get(f"{api}/harness/screen-code", timeout=5).json()))["code"]
            current["at"] = time.monotonic()
        return _desk_with_badge(1, current["code"])

    def events():
        return _server_events(api, info, staff)

    def flags():
        return [e for e in events() if e["event_type"] == "AI_FLAG"]

    async def wait_for(check, seconds):
        deadline = time.monotonic() + seconds
        while time.monotonic() < deadline:
            if await asyncio.to_thread(check):
                return True
            await asyncio.sleep(0.5)
        return False

    async def scenario():
        stop = asyncio.Event()
        worker = AiWorker(WorkerConfig(api=api, token=info["worker_token"], exam_id=info["exam_id"], sample_fps=1.0, state_poll_s=1.0, tier1=False))
        worker_task = asyncio.create_task(worker.run(stop))
        await asyncio.sleep(2)
        grant = await asyncio.to_thread(lambda: fetch_media_token(api, info["phone"], kind="phone"))
        room = rtc.Room()
        await room.connect(grant["url"], grant["token"], rtc.RoomOptions(auto_subscribe=False))
        back_source, front_source = rtc.VideoSource(640, 480), rtc.VideoSource(640, 480)
        back = rtc.LocalVideoTrack.create_video_track("phone-back", back_source)
        front = rtc.LocalVideoTrack.create_video_track("phone-front", front_source)
        back_pub = await room.local_participant.publish_track(back, rtc.TrackPublishOptions(source=rtc.TrackSource.SOURCE_CAMERA))
        front_pub = await room.local_participant.publish_track(front, rtc.TrackPublishOptions(source=rtc.TrackSource.SOURCE_CAMERA))
        publishing = {"back": True, "front": True}

        async def pump():
            while publishing["back"] or publishing["front"]:
                if publishing["back"]:
                    back_source.capture_frame(rtc.VideoFrame(640, 480, rtc.VideoBufferType.RGBA, (await desk_frame()).tobytes()))
                if publishing["front"]:
                    # While muted the phone's camera shows something else; none of it may reach a verdict.
                    frame = other_scene if phase["front_muted"] else room_view
                    front_source.capture_frame(rtc.VideoFrame(640, 480, rtc.VideoBufferType.RGBA, frame.tobytes()))
                await asyncio.sleep(1 / 5)

        pumping = asyncio.create_task(pump())
        second = lambda: any(e["details"]["type"] == "SECOND_PERSON" and e["details"]["phase"] == "start" for e in flags())
        assert await wait_for(second, 25), "a face in the room view is a second person"
        stored = lambda: worker.counters["baseline.stored.placement_reference"] and worker.counters["baseline.stored.placement_reference:front"]
        assert await wait_for(stored, 15), dict(worker.counters)
        # Between glances: muted for longer than the placement sustain time, then the same room again.
        phase["front_muted"] = True
        front.mute()
        await asyncio.sleep(14)
        phase["front_muted"] = False
        front.unmute()
        await asyncio.sleep(6)
        # The back camera goes away while the front one stays published.
        publishing["back"] = False
        await room.local_participant.unpublish_track(back_pub.sid)
        lost = lambda: [e for e in events() if e["event_type"] == "STREAM_LOST"]
        assert await wait_for(lost, 15), "the lost desk view is reported"
        publishing["front"] = False
        await room.local_participant.unpublish_track(front_pub.sid)
        await asyncio.sleep(3)
        await pumping
        await room.disconnect()
        await asyncio.sleep(2)
        stop.set()
        await asyncio.wait_for(worker_task, 15)
        return worker

    try:
        worker = asyncio.run(scenario())
    finally:
        print("--- livekit-server log tail ---")
        print("\n".join(log_path.read_text(errors="replace").splitlines()[-10:]))
    print("worker counters:", {k: v for k, v in worker.counters.items() if "baseline" in k or "placement" in k or "tracks" in k})
    timeline = events()
    found = [e for e in timeline if e["event_type"] == "AI_FLAG"]
    print("AI flags:", json.dumps([{k: e["details"].get(k) for k in ("type", "phase", "confidence")} for e in found]))
    have = {(e["details"]["type"], e["details"]["phase"]) for e in found}
    assert ("SECOND_PERSON", "start") in have
    assert not {"SCREEN_CODE_MISSING", "SCREEN_CODE_MISMATCH", "PHONE_VIEW_CHANGED"} & {t for t, _ in have}, have
    assert worker.counters["tracks.phone"] == 2
    streams = [e["details"]["stream"] for e in timeline if e["event_type"] == "STREAM_LOST"]
    assert streams == ["phone:camera"], streams
    queue = requests.get(f"{api}/api/v1/exams/{info['exam_id']}/queue", headers=staff, timeout=5).json()
    item = next(i for i in queue["items"] if "SECOND_PERSON" in i["types"])
    assert any(ev["stream"] == "phone:front" for ev in item["evidence"]), item["evidence"]
    assert not any(ev["stream"] == "phone:camera" for ev in item["evidence"]), "the desk view raised nothing"
