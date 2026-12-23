"""#117: the AI worker's finding outbox survives a crash, and dropped reports are counted and logged."""

from __future__ import annotations

import asyncio
import logging

from ai_worker.__main__ import config_from
from ai_worker.control import Outbox
from ai_worker.findings import Finding

SESSION = "11111111-1111-4111-8111-111111111111"
T0 = 1_700_000_000_000


def finding(i: int) -> Finding:
    return Finding(SESSION, "FACE_ABSENT", "instant", 0.9, T0 + i, f"ep-{i}", "face_count", finding_id=f"f-{i:04d}")


def drain(outbox: Outbox, send_log: list) -> None:
    async def scenario():
        stop = asyncio.Event()
        task = asyncio.create_task(outbox.run(stop, max_backoff=0.05))
        for _ in range(200):
            if not len(outbox):
                break
            await asyncio.sleep(0.01)
        stop.set()
        await asyncio.wait_for(task, 2)

    asyncio.run(scenario())


def test_undelivered_findings_survive_a_crash_and_are_sent_by_the_next_worker(tmp_path):
    path = tmp_path / "outbox.sqlite"
    # The first worker detects findings and dies before delivering any of them (no shutdown).
    first = Outbox(lambda batch: (_ for _ in ()).throw(ConnectionError("down")), path=path)
    first.put([finding(i) for i in range(3)])
    assert first.wait_stored(), "committed by the writer thread"
    del first

    sent: list[dict] = []

    def send(batch):
        sent.extend(f.to_json() for f in batch)
        return {}

    second = Outbox(send, path=path)
    assert len(second) == 3
    drain(second, sent)
    assert [row["finding_id"] for row in sent] == ["f-0000", "f-0001", "f-0002"], "order kept, nothing lost"
    assert sent[0] == finding(0).to_json(), "the stored report is exactly what would have been sent"
    second.shutdown()
    third = Outbox(send, path=path)
    assert len(third) == 0, "delivered findings are removed from disk"
    third.shutdown()


def test_dropped_reports_are_counted_across_restarts_and_logged(tmp_path, caplog):
    path = tmp_path / "outbox.sqlite"
    caplog.set_level(logging.WARNING, logger="ai_worker.control")
    outbox = Outbox(lambda batch: {}, limit=2, path=path)
    outbox.put([finding(i) for i in range(5)])
    assert outbox.dropped == 3
    assert any("dropped" in record.getMessage() for record in caplog.records)
    outbox.shutdown()
    caplog.clear()
    reopened = Outbox(lambda batch: {}, limit=2, path=path)
    assert reopened.dropped == 3, "the drop counter is durable"
    assert [f.finding_id for f in reopened._queue] == ["f-0003", "f-0004"], "only the newest reports remain"
    assert any("dropped" in record.getMessage() for record in caplog.records), "a restart still warns about earlier drops"
    reopened.shutdown()


def test_a_closed_exam_clears_the_persistent_outbox(tmp_path):
    path = tmp_path / "outbox.sqlite"
    outbox = Outbox(lambda batch: {}, path=path)
    outbox.put([finding(1)])
    outbox.close()
    outbox.shutdown()
    assert len(Outbox(lambda batch: {}, path=path)) == 0


def test_the_outbox_is_persistent_by_default_and_can_be_switched_off():
    env = {"WORKER_SERVICE_TOKEN": "t"}
    assert config_from(["--exam", "exam-1"], env).outbox_path.endswith("outbox-exam-1.sqlite")
    assert config_from(["--exam", "../../etc"], env).outbox_path.endswith("outbox-etc.sqlite"), "the exam id cannot escape the directory"
    assert config_from(["--exam", "e"], {**env, "AI_WORKER_OUTBOX": "off"}).outbox_path is None
    assert config_from(["--exam", "e"], {**env, "AI_WORKER_OUTBOX": "/var/lib/pp/o.sqlite"}).outbox_path == "/var/lib/pp/o.sqlite"
