"""#124: the phone's desk view (back camera) expected but missing from the worker's room.

A phone that stops publishing its desk view, never publishes it, or publishes only its (muted)
front camera used to raise nothing. The worker now raises STREAM_STALLED with reason ``missing``
after 20 s, unless the server already reports the loss itself (worker state ``desk_view_lost``).
"""
from __future__ import annotations

import asyncio
import types

from ai_worker import service
from ai_worker.control import WorkerConfig
from ai_worker.desk_view import MISSING_MS, DeskViewWatch
from ai_worker.findings import STREAM_STALLED
from ai_worker.service import AiWorker

S = "11111111-1111-1111-1111-111111111111"
DEVICE = "22222222-2222-2222-2222-222222222222"
T0 = 1_700_000_000_000


def _state(phone_camera=True, in_exam=True, lost=False):
    return {"status": "OPEN", "phone_camera": phone_camera,
            "sessions": [{"session_id": S, "in_exam": in_exam, "desk_view_lost": lost}]}


class _Idle:
    """A track that never delivers a frame (the test only needs it registered)."""

    def __init__(self, track, **_):
        pass

    def __aiter__(self):
        return self

    async def __anext__(self):
        await asyncio.Event().wait()

    async def aclose(self):
        pass


def _worker(state):
    source = types.SimpleNamespace(SOURCE_CAMERA="CAM", SOURCE_MICROPHONE="MIC", SOURCE_SCREENSHARE="SCREEN")
    rtc = types.SimpleNamespace(TrackSource=source, VideoStream=_Idle, AudioStream=_Idle, VideoBufferType=types.SimpleNamespace(RGB24="RGB24"))
    control = types.SimpleNamespace(post_findings=lambda f: {}, state=lambda: state, check_code=lambda *a: {"valid": False})
    worker = AiWorker(WorkerConfig(api="http://x", token="t", exam_id="e", tier1=False), control=control, rtc_module=rtc)
    found = []
    worker.emit = found.extend
    worker.apply_state(state)
    return worker, found


def _publish(worker, sid, name):
    publication = types.SimpleNamespace(sid=sid, source="CAM", muted=name == "phone-front", name=name)
    worker._track_subscribed(object(), publication, types.SimpleNamespace(identity=f"{S}:{DEVICE}:phone"))


def _run(worker, ticks, before=None):
    async def scenario():
        if before:
            before()
        for at in ticks:
            await worker.watch_tick(at)
        for key in list(worker.tasks):
            worker._stop_track(key)
        if worker.cleanups:
            await asyncio.wait(set(worker.cleanups), timeout=2)
    asyncio.run(scenario())


def _missing(found):
    return [f for f in found if f.type == STREAM_STALLED and (f.details or {}).get("reason") == "missing"]


def test_no_desk_view_track_at_all_raises_missing_after_20_s():
    worker, found = _worker(_state())
    _run(worker, [T0, T0 + MISSING_MS - 1])
    assert _missing(found) == [], "not before 20 s"
    worker, found = _worker(_state())
    _run(worker, [T0, T0 + 10_000, T0 + MISSING_MS])
    start = _missing(found)
    assert len(start) == 1 and start[0].phase == "start" and start[0].started_at == T0
    assert start[0].session_id == S and start[0].details == {"reason": "missing", "view": "desk"}
    assert start[0].to_json()["type"] == "STREAM_STALLED"


def test_publishing_only_the_front_camera_is_missing_the_desk_view():
    worker, found = _worker(_state())
    _run(worker, [T0, T0 + MISSING_MS + 1], before=lambda: _publish(worker, "TR_front", "phone-front"))
    assert len(_missing(found)) == 1


def test_a_subscribed_desk_view_is_not_missing_and_its_return_ends_the_episode():
    worker, found = _worker(_state())
    _run(worker, [T0, T0 + MISSING_MS + 1], before=lambda: _publish(worker, "TR_back", "phone-back"))
    assert _missing(found) == []

    worker, found = _worker(_state())

    async def scenario():
        await worker.watch_tick(T0)
        await worker.watch_tick(T0 + MISSING_MS)
        _publish(worker, "TR_back", "phone-back")
        await worker.watch_tick(T0 + MISSING_MS + 5_000)
        # Unsubscribed again (the phone stopped its desk view): a new episode after another 20 s.
        worker._stop_track("TR_back")
        await asyncio.wait(set(worker.cleanups), timeout=2)
        await worker.watch_tick(T0 + MISSING_MS + 6_000)
        await worker.watch_tick(T0 + 2 * MISSING_MS + 6_000)
    asyncio.run(scenario())
    mine = [f for f in found if f.detector == "desk_view_watch"]
    assert [(f.phase, f.started_at, f.ended_at) for f in mine] == [
        ("start", T0, None), ("end", T0, T0 + MISSING_MS + 5_000), ("start", T0 + MISSING_MS + 6_000, None)]


def test_quiet_when_the_server_reports_the_loss_itself():
    worker, found = _worker(_state(lost=True))
    _run(worker, [T0, T0 + 5 * MISSING_MS])
    assert _missing(found) == [], "the server's STREAM_LOST is the source of truth"


def test_quiet_when_phone_evidence_is_not_required_or_the_session_is_not_in_the_exam():
    for state in (_state(phone_camera=False), _state(in_exam=False), {"status": "OPEN", "sessions": [{"session_id": S, "in_exam": True}]}):
        worker, found = _worker(state)
        _run(worker, [T0, T0 + 5 * MISSING_MS])
        assert _missing(found) == [], state


def test_leaving_the_exam_closes_the_missing_episode():
    worker, found = _worker(_state())

    async def scenario():
        await worker.watch_tick(T0)
        await worker.watch_tick(T0 + MISSING_MS)
        worker.apply_state(_state(in_exam=False))
        await worker.watch_tick(T0 + MISSING_MS + 1_000)
    asyncio.run(scenario())
    assert [f.phase for f in found if f.type == STREAM_STALLED] == ["start", "end"]


def test_watch_unit():
    watch = DeskViewWatch(S)
    assert watch.tick(T0, True, False, False) == []
    assert watch.tick(T0 + MISSING_MS, True, False, False)[0].phase == "start"
    assert watch.tick(T0 + MISSING_MS + 1, True, False, False) == [], "one episode"
    assert watch.tick(T0 + MISSING_MS + 2, True, False, True)[0].phase == "end", "the server took over"
    assert watch.tick(T0 + 2 * MISSING_MS, True, False, False) == [], "the clock restarts"
    assert service.DeskViewWatch is DeskViewWatch
