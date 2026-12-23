"""Flag stills (#107): the worker keeps the triggering frame of each raised finding and sends it
once the control plane accepted the finding."""
import asyncio
import base64
import hashlib

import cv2
import numpy as np
import pytest

from ai_worker.control import ControlError, ExamClosed, WorkerConfig
from ai_worker.findings import Finding
from ai_worker.service import AiWorker
from ai_worker.stills import STILL_MAX_BYTES, StillSink, encode_still

SESSION = "11111111-1111-4111-8111-111111111111"
OTHER = "22222222-2222-4222-8222-222222222222"


def frame(width=1280, height=720, seed=0):
    rng = np.random.default_rng(seed)
    return rng.integers(0, 255, (height, width, 3), dtype=np.uint8)


def finding(session=SESSION, phase="start", kind="MULTIPLE_FACES"):
    return Finding(session, kind, phase, 0.9, 1_000, f"ep-{kind.lower()}-0123456789abcdef", "face_count")


def test_encode_still_downscales_and_stays_under_the_limit():
    jpeg = encode_still(frame())
    assert jpeg is not None and len(jpeg) <= STILL_MAX_BYTES
    decoded = cv2.imdecode(np.frombuffer(jpeg, np.uint8), cv2.IMREAD_COLOR)
    assert max(decoded.shape[:2]) == 640, "longest side downscaled to 640"
    # Noise is the worst case for JPEG: a tight byte budget still yields a smaller, valid still.
    small = encode_still(frame(), max_bytes=20_000)
    assert small is not None and len(small) <= 20_000
    assert cv2.imdecode(np.frombuffer(small, np.uint8), cv2.IMREAD_COLOR) is not None
    # Already small frames are not upscaled.
    tiny = cv2.imdecode(np.frombuffer(encode_still(frame(320, 240)), np.uint8), cv2.IMREAD_COLOR)
    assert tiny.shape[:2] == (240, 320)
    assert encode_still(np.zeros((0, 0, 3), np.uint8)) is None


def test_capture_keeps_raised_findings_only_and_rate_limits_per_session():
    now = [100.0]
    sink = StillSink(lambda body: {}, min_gap_s=5.0, clock=lambda: now[0])
    image = frame(640, 480)
    assert sink.capture([finding(phase="end")], image, "laptop:camera", "TR_cam") == 0, "an end report shows the condition gone"
    assert sink.capture([finding()], image, "laptop:microphone", "TR_mic") == 0, "audio has no frame"
    assert sink.capture([finding()], image, "laptop:camera", "TR_cam") == 1
    assert sink.capture([finding(kind="FACE_ABSENT")], image, "laptop:camera", "TR_cam") == 0, "same session within 5 s"
    assert sink.capture([finding(session=OTHER)], image, "phone:camera", "TR_phone") == 1, "other sessions are independent"
    now[0] += 5.1
    assert sink.capture([finding(phase="instant", kind="SECOND_PERSON")], image, "laptop:camera", "TR_cam") == 1
    assert sink.counters["stills.rate_limited"] == 1
    assert StillSink(None).capture([finding()], image, "laptop:camera", "TR_cam") == 0, "disabled without a control plane"


def test_only_accepted_findings_send_their_still_with_a_valid_body():
    sent = []

    async def scenario():
        sink = StillSink(lambda body: sent.append(body) or {"asset_id": "a"}, min_gap_s=0)
        stop = asyncio.Event()
        task = asyncio.create_task(sink.run(stop))
        await asyncio.sleep(0)
        accepted, refused, duplicate = finding(), finding(kind="FACE_ABSENT"), finding(kind="SECOND_PERSON")
        for f in (accepted, refused, duplicate):
            sink.capture([f], frame(640, 480), "laptop:camera", "TR_cam")
        sink.accepted({"finding_id": refused.finding_id, "status": "rejected"})
        sink.accepted({"finding_id": duplicate.finding_id, "status": "duplicate", "duplicate": True})
        sink.accepted({"finding_id": accepted.finding_id, "status": "accepted"})
        sink.accepted({"finding_id": "f-unknown", "status": "accepted"})
        await asyncio.sleep(0.2)
        stop.set()
        await asyncio.wait_for(task, 2)
        return accepted, sink

    accepted, sink = asyncio.run(scenario())
    assert len(sent) == 1
    body = sent[0]
    assert body["finding_id"] == accepted.finding_id and body["episode_id"] == accepted.episode_id and body["session_id"] == SESSION
    assert body["stream"] == "laptop:camera" and body["track_sid"] == "TR_cam" and body["content_type"] == "image/jpeg"
    blob = base64.b64decode(body["data_base64"])
    assert hashlib.sha256(blob).hexdigest() == body["sha256"] and len(blob) <= STILL_MAX_BYTES
    assert sink.counters["stills.dropped_finding_not_accepted"] == 2
    assert len(sink._pending) == 0


@pytest.mark.parametrize("error, attempts, counter", [
    (ControlError(429, "QUOTA"), 1, "stills.refused.429"),
    (ControlError(404, "NOT_FOUND"), 1, "stills.refused.404"),
    (ControlError(503, "UNAVAILABLE"), 3, "stills.refused.503"),
    (ConnectionError("down"), 3, "stills.failed"),
])
def test_uploads_retry_only_transient_failures(error, attempts, counter):
    calls = []

    def send(body):
        calls.append(body)
        raise error

    async def scenario():
        sink = StillSink(send, min_gap_s=0, max_tries=3)
        stop = asyncio.Event()
        task = asyncio.create_task(sink.run(stop))
        await asyncio.sleep(0)
        f = finding()
        sink.capture([f], frame(320, 240), "laptop:camera", "TR_cam")
        sink.accepted({"finding_id": f.finding_id, "status": "accepted"})
        await asyncio.sleep(3.5)
        stop.set()
        await asyncio.wait_for(task, 5)
        return sink

    sink = asyncio.run(scenario())
    assert len(calls) == attempts
    assert sink.counters[counter] == 1


def test_a_closed_exam_stops_uploads_and_forgets_frames():
    async def scenario():
        sink = StillSink(lambda body: (_ for _ in ()).throw(ExamClosed()), min_gap_s=0)
        stop = asyncio.Event()
        task = asyncio.create_task(sink.run(stop))
        await asyncio.sleep(0)
        for kind in ("MULTIPLE_FACES", "FACE_ABSENT"):
            f = finding(kind=kind)
            sink.capture([f], frame(320, 240), "laptop:camera", "TR_cam")
            sink.accepted({"finding_id": f.finding_id, "status": "accepted"})
        await asyncio.wait_for(task, 2)
        return sink

    sink = asyncio.run(scenario())
    assert sink.closed and len(sink) == 0 and not sink._pending
    assert sink.capture([finding()], frame(320, 240), "laptop:camera", "TR_cam") == 0


class StillControl:
    def __init__(self):
        self.stills = []
        self.findings = []

    def post_findings(self, batch):
        self.findings += batch
        return {"results": [{"finding_id": f.finding_id, "status": "accepted"} for f in batch]}

    def post_still(self, body):
        self.stills.append(body)
        return {"asset_id": "x"}


def test_worker_sends_the_frame_that_raised_a_finding_after_the_finding_was_accepted():
    control = StillControl()
    worker = AiWorker(WorkerConfig(api="http://cp", token="boot", exam_id="e", tier1=False), control=control)
    image = frame(800, 600, seed=3)

    async def scenario():
        stop = asyncio.Event()
        outbox = asyncio.create_task(worker.outbox.run(stop))
        stills = asyncio.create_task(worker.stills.run(stop))
        await asyncio.sleep(0)
        work = worker._start("TR_cam", SESSION, "laptop:camera", lambda w: asyncio.sleep(3600), lambda at: [])
        raised = finding()
        await worker._process(work, lambda f, at, tier0: [raised], image, 1_000, True)
        await worker._process(work, lambda f, at, tier0: [], image, 2_000, True)
        for _ in range(50):
            if control.stills:
                break
            await asyncio.sleep(0.05)
        stop.set()
        work.task.cancel()
        await asyncio.wait_for(asyncio.gather(outbox, stills), 3)
        return raised

    raised = asyncio.run(scenario())
    assert [f.finding_id for f in control.findings] == [raised.finding_id]
    assert len(control.stills) == 1
    body = control.stills[0]
    assert body["episode_id"] == raised.episode_id and body["track_sid"] == "TR_cam" and body["stream"] == "laptop:camera"
    decoded = cv2.imdecode(np.frombuffer(base64.b64decode(body["data_base64"]), np.uint8), cv2.IMREAD_COLOR)
    assert decoded.shape[:2] == (480, 640), "the triggering 800x600 frame, downscaled"
    assert worker.counters["stills.sent"] == 1


def test_a_still_failure_never_costs_the_finding(monkeypatch):
    control = StillControl()
    worker = AiWorker(WorkerConfig(api="http://cp", token="boot", exam_id="e", tier1=False), control=control)
    monkeypatch.setattr(worker.stills, "capture", lambda *a, **k: (_ for _ in ()).throw(RuntimeError("encoder broke")))

    class Work:
        kind, key = "laptop:camera", "TR_cam"

    raised = finding()
    assert worker._frame(Work(), lambda f, at, tier0: [raised], frame(64, 48), 1, True) == [raised]
    assert worker.counters["stills.capture_failures"] == 1
