"""#134 (round-4 judge): one report the control plane refuses (a 400 for the whole request) must not cost
the other reports of its batch, which may belong to other candidates. The outbox sends a refused batch
again one report at a time, drops only the reports refused for good (and logs them), honours per-item
results, and keeps what it could not send for later."""
from __future__ import annotations

import asyncio

from ai_worker.control import ControlError, ExamClosed, Outbox
from ai_worker.findings import Finding

S = "11111111-1111-1111-1111-111111111111"
T0 = 1_700_000_000_000


def _finding(i, type_="FACE_ABSENT"):
    return Finding(S, type_, "instant", 0.9, T0 + i, f"ep{i}", "face_count", finding_id=f"f-{i:04d}")


def _deliver(send, findings, wait=0.3):
    async def scenario():
        outbox = Outbox(send)
        outbox.put(findings)
        stop = asyncio.Event()
        task = asyncio.create_task(outbox.run(stop))
        for _ in range(int(wait / 0.01)):
            if not len(outbox):
                break
            await asyncio.sleep(0.01)
        stop.set()
        await asyncio.wait_for(task, 5)
        return outbox
    return asyncio.run(scenario())


def test_a_batch_refused_for_one_bad_report_is_retried_one_by_one():
    delivered = []

    def send(batch):
        if any(f.type == "BAD" for f in batch):
            raise ControlError(400, "VALIDATION")
        delivered.extend(f.finding_id for f in batch)
        return {}

    findings = [_finding(i) for i in range(5)] + [_finding(5, "BAD")] + [_finding(i) for i in range(6, 9)]
    outbox = _deliver(send, findings)
    assert delivered == [f"f-{i:04d}" for i in range(9) if i != 5]
    assert outbox.rejected == 1 and outbox.sent == 8 and len(outbox) == 0


def test_per_item_results_after_a_split_are_honoured():
    calls = []

    def send(batch):
        calls.append([f.finding_id for f in batch])
        if len(batch) > 1:
            raise ControlError(400, "VALIDATION")
        finding = batch[0]
        status = "rejected" if finding.finding_id == "f-0001" else "accepted"
        return {"results": [{"finding_id": finding.finding_id, "status": status}]}

    outbox = _deliver(send, [_finding(i) for i in range(3)])
    assert calls[0] == ["f-0000", "f-0001", "f-0002"] and calls[1:] == [["f-0000"], ["f-0001"], ["f-0002"]]
    assert outbox.rejected == 1 and outbox.sent == 2 and len(outbox) == 0


def test_a_network_failure_while_splitting_keeps_the_rest():
    calls = []

    def send(batch):
        calls.append(len(batch))
        if len(batch) > 1:
            raise ControlError(400, "VALIDATION")
        if len(calls) == 3:
            raise OSError("network")
        return {}

    findings = [_finding(i) for i in range(3)]
    outbox = _deliver(send, findings, wait=3.0)
    assert outbox.rejected == 0 and outbox.sent == 3 and len(outbox) == 0, "nothing was dropped"


def test_a_server_error_while_splitting_keeps_the_report():
    calls = []

    def send(batch):
        calls.append(len(batch))
        if len(batch) > 1:
            raise ControlError(400, "VALIDATION")
        if len(calls) == 2:
            raise ControlError(503, "UNAVAILABLE")
        return {}

    outbox = _deliver(send, [_finding(i) for i in range(2)], wait=3.0)
    assert outbox.rejected == 0 and outbox.sent == 2 and len(outbox) == 0, "a 503 is not a refusal"


def test_an_exam_closed_while_splitting_stops_delivery():
    def send(batch):
        if len(batch) > 1:
            raise ControlError(400, "VALIDATION")
        raise ExamClosed()

    outbox = _deliver(send, [_finding(i) for i in range(3)])
    assert outbox.closed and outbox.rejected == 0


def test_a_result_row_without_a_finding_id_is_matched_by_its_index():
    # The server answers a malformed finding in its own row: status rejected, code VALIDATION, its request
    # index, and a finding_id only when it could read one. Such a finding is refused, not counted as sent.
    def send(batch):
        rows = [{"finding_id": f.finding_id, "status": "accepted", "index": i} for i, f in enumerate(batch)]
        rows[1] = {"status": "rejected", "code": "VALIDATION", "retryable": False, "index": 1}
        return {"results": rows}

    outbox = _deliver(send, [_finding(i) for i in range(3)])
    assert outbox.rejected == 1 and outbox.sent == 2 and len(outbox) == 0


def test_a_retryable_row_matched_by_index_is_sent_again():
    calls = []

    def send(batch):
        calls.append([f.finding_id for f in batch])
        if len(calls) == 1:
            return {"results": [{"status": "rejected", "retryable": True, "index": 0},
                                {"finding_id": batch[1].finding_id, "status": "accepted", "index": 1}]}
        return {"results": [{"finding_id": f.finding_id, "status": "accepted", "index": i} for i, f in enumerate(batch)]}

    outbox = _deliver(send, [_finding(i) for i in range(2)], wait=3.0)
    assert calls[1] == ["f-0000"] and outbox.sent == 2 and outbox.rejected == 0
