"""#121.3: flag stills survive a worker restart with the SQLite outbox.

Findings restored from the outbox after a restart must still deliver the frame that raised them.
Pending stills are stored next to the findings (bounded in count and bytes, with an expiry) and
deleted once delivered, refused for good, dropped or expired.
"""

from __future__ import annotations

import asyncio
import sqlite3

import numpy as np

from ai_worker.control import ControlError, Outbox, WorkerConfig
from ai_worker.findings import Finding
from ai_worker.service import AiWorker
from ai_worker.stills import StillSink

SESSION = "44444444-4444-4444-8444-444444444444"


def frame(seed=0, width=320, height=240):
    return np.random.default_rng(seed).integers(0, 255, (height, width, 3), dtype=np.uint8)


def finding(kind="MULTIPLE_FACES", n=0):
    return Finding(SESSION, kind, "start", 0.9, 1_000 + n, f"ep-{kind.lower()}-{n:016d}", "face_count")


def still_rows(path):
    conn = sqlite3.connect(str(path))
    try:
        return conn.execute("SELECT finding_id, state FROM outbox_still ORDER BY finding_id").fetchall()
    finally:
        conn.close()


async def drain(outbox: Outbox, sink: StillSink, until, timeout=3.0):
    stop = asyncio.Event()
    tasks = [asyncio.create_task(outbox.run(stop)), asyncio.create_task(sink.run(stop))]
    for _ in range(int(timeout / 0.05)):
        if until():
            break
        await asyncio.sleep(0.05)
    stop.set()
    await asyncio.wait_for(asyncio.gather(*tasks), timeout)


class Down:
    def post_findings(self, batch):
        raise ConnectionError("control plane down")

    def post_still(self, body):
        raise ConnectionError("control plane down")


class Up:
    def __init__(self):
        self.findings, self.stills = [], []

    def post_findings(self, batch):
        self.findings += batch
        return {"results": [{"finding_id": f.finding_id, "status": "accepted"} for f in batch]}

    def post_still(self, body):
        self.stills.append(body)
        return {"asset_id": "a"}


def test_a_finding_restored_after_a_restart_still_delivers_its_still(tmp_path):
    path = tmp_path / "outbox.sqlite"
    first = AiWorker(WorkerConfig(api="http://cp", token="t", exam_id="e", tier1=False, outbox_path=str(path)), control=Down())
    raised = finding()
    first.stills.capture([raised], frame(), "laptop:camera", "TR_cam")
    first.outbox.put([raised])
    # The worker dies before the finding is delivered (no shutdown, no upload).
    assert still_rows(path) == [(raised.finding_id, "pending")], "the still is stored with its finding"

    control = Up()
    second = AiWorker(WorkerConfig(api="http://cp", token="t", exam_id="e", tier1=False, outbox_path=str(path)), control=control)
    asyncio.run(drain(second.outbox, second.stills, lambda: control.stills))
    assert [f.finding_id for f in control.findings] == [raised.finding_id]
    assert len(control.stills) == 1 and control.stills[0]["finding_id"] == raised.finding_id
    assert control.stills[0]["track_sid"] == "TR_cam" and control.stills[0]["stream"] == "laptop:camera"
    assert still_rows(path) == [], "a delivered still is deleted"
    second.outbox.shutdown()


def test_a_still_accepted_but_not_uploaded_before_a_stop_is_uploaded_by_the_next_worker(tmp_path):
    path = tmp_path / "outbox.sqlite"
    outbox = Outbox(Up().post_findings, path=path)
    sink = StillSink(Down().post_still, min_gap_s=0, max_tries=1)
    sink.attach(outbox.store)
    raised = finding()
    sink.capture([raised], frame(), "phone:camera", "TR_phone")
    sink.accepted({"finding_id": raised.finding_id, "status": "accepted"})
    assert still_rows(path) == [(raised.finding_id, "queued")]
    sink.release()  # shutdown: memory forgotten, disk kept
    outbox.shutdown()

    control = Up()
    outbox = Outbox(control.post_findings, path=path)
    sink = StillSink(control.post_still, min_gap_s=0)
    sink.attach(outbox.store)
    asyncio.run(drain(outbox, sink, lambda: control.stills))
    assert [body["finding_id"] for body in control.stills] == [raised.finding_id]
    assert still_rows(path) == []
    outbox.shutdown()


def test_stored_stills_expire(tmp_path):
    path = tmp_path / "outbox.sqlite"
    wall = [1_000_000.0]
    outbox = Outbox(Up().post_findings, path=path)
    sink = StillSink(lambda body: {}, min_gap_s=0, ttl_s=600, wall=lambda: wall[0])
    sink.attach(outbox.store)
    sink.capture([finding()], frame(), "laptop:camera", "TR_cam")
    sink.release()
    outbox.shutdown()
    wall[0] += 601
    outbox = Outbox(Up().post_findings, path=path)
    sink = StillSink(lambda body: {}, min_gap_s=0, ttl_s=600, wall=lambda: wall[0])
    sink.attach(outbox.store)
    assert not sink._pending and len(sink) == 0, "an expired still is not restored"
    assert still_rows(path) == [], "and is deleted"
    outbox.shutdown()


def test_stored_stills_are_bounded_in_count_and_bytes(tmp_path):
    path = tmp_path / "outbox.sqlite"
    outbox = Outbox(Up().post_findings, path=path)
    sink = StillSink(lambda body: {}, min_gap_s=0, pending_limit=3)
    sink.attach(outbox.store)
    raised = [finding(n=n) for n in range(5)]
    for n, f in enumerate(raised):
        sink.capture([f], frame(seed=n), "laptop:camera", "TR_cam")
    assert [row[0] for row in still_rows(path)] == sorted(f.finding_id for f in raised[2:]), "oldest evicted from disk too"
    outbox.shutdown()

    path = tmp_path / "bytes.sqlite"
    outbox = Outbox(Up().post_findings, path=path)
    one = len(StillSink.encode(frame()))
    sink = StillSink(lambda body: {}, min_gap_s=0, store_max_bytes=one * 2 + one // 2)
    sink.attach(outbox.store)
    for n, f in enumerate(raised):
        sink.capture([f], frame(seed=n), "laptop:camera", "TR_cam")
    assert len(still_rows(path)) == 2, "total stored bytes stay under the bound"
    outbox.shutdown()


def test_stored_stills_are_deleted_when_refused_dropped_or_the_exam_closes(tmp_path):
    path = tmp_path / "outbox.sqlite"
    outbox = Outbox(Up().post_findings, path=path)

    def refuse(body):
        raise ControlError(404, "NOT_FOUND")

    sink = StillSink(refuse, min_gap_s=0)
    sink.attach(outbox.store)
    refused, rejected, kept = finding(n=1), finding(n=2), finding(n=3)
    for f in (refused, rejected, kept):
        sink.capture([f], frame(), "laptop:camera", "TR_cam")
    sink.accepted({"finding_id": rejected.finding_id, "status": "rejected"})
    sink.accepted({"finding_id": refused.finding_id, "status": "accepted"})

    async def upload():
        stop = asyncio.Event()
        task = asyncio.create_task(sink.run(stop))
        for _ in range(40):
            if sink.counters.get("stills.refused.404"):
                break
            await asyncio.sleep(0.05)
        stop.set()
        await asyncio.wait_for(task, 2)

    asyncio.run(upload())
    assert still_rows(path) == [(kept.finding_id, "pending")], "refused and not-accepted stills are deleted"
    sink.close()  # the exam closed
    assert still_rows(path) == []
    outbox.shutdown()
