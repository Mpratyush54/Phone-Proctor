"""#154 (AWS campaign 2): the worker side.

Item 1: a camera that delivers no frames is a stream problem (STREAM_STALLED, the server's STREAM_LOST
and its media-outage alarm), never FACE_ABSENT or SCREEN_CODE_MISSING. In cf60 a LiveKit restart
flagged FACE_ABSENT on 53 of 60 candidates and opened 60 SCREEN_CODE_MISSING episodes; in c250 every
candidate got FACE_ABSENT when the publishers stopped, and in c500 three did while their streams were
starting. Face absence needs frames that were seen without a face; a missing screen code needs time
that was seen without one.

Item 4: above about 7 candidates per process Tier 1 starved the light checks. Tier 1 now yields to
Tier 0 (its cost no longer backs off the Tier 0 pacer, and a load governor lowers its rate, down to
off, when Tier 0 falls behind), and the worker reports a per-shard "behind" health signal on its
state poll.
"""
from __future__ import annotations

import asyncio
import types
from urllib.parse import parse_qs, urlparse

import numpy as np
import pytest

from ai_worker import health, service
from ai_worker.control import ControlPlane, WorkerConfig
from ai_worker.faces import ABSENT_MIN, FACE_GAP_RESET_MS, FacePresenceMonitor
from ai_worker.findings import FACE_ABSENT, SCREEN_CODE_MISSING, STREAM_STALLED
from ai_worker.health import LoadHealth
from ai_worker.screen_code import CODE_GAP_MS, MISSING_AFTER_MS, Check, ScreenCodeMonitor
from ai_worker.service import AiWorker
from ai_worker.tier1 import POOL_OBJECTS, POOL_POSE, Tier1Config, Tier1Scheduler

S = "11111111-1111-1111-1111-111111111111"
DEVICE = "22222222-2222-2222-2222-222222222222"
T0 = 1_700_000_000_000
FRAME = np.random.default_rng(5).integers(0, 255, (240, 320, 3), dtype=np.uint8)


class _Idle:
    def __init__(self, track, **_):
        pass

    def __aiter__(self):
        return self

    async def __anext__(self):
        await asyncio.Event().wait()

    async def aclose(self):
        pass


def _state():
    return {"status": "OPEN", "phone_camera": False, "laptop_camera": True, "screen": False, "microphone": False,
            "sessions": [{"session_id": S, "in_exam": True, "desk_view_lost": False, "streams_lost": []}]}


class _Faces:
    """Stand-in for the Tier 0 face counter: the count the scenario says the camera shows."""
    now = 1

    def __init__(self, *_a, **_k):
        self.backend = "fake"

    def count(self, frame):
        return _Faces.now, 0.9


class _Reader:
    """Stand-in for the QR reader: the code the scenario says the desk view shows."""
    now: str | None = "GOOD23"
    badge = None

    def read(self, frame):
        return _Reader.now


def _drive(monkeypatch, kind, seconds, frames_at, faces=lambda ms: 1, code=lambda ms: "GOOD23", muted_at=lambda ms: False,
           stop_at=None, publish_at=0, frames_while_muted=False):
    """Drive one laptop camera or phone desk view the way service.py does: frame arrivals feed the watchdog,
    Tier 0 samples at most once a second while frames arrive, a watch_tick every second, all on a fake clock.
    Returns every finding the worker emitted (watchdog, detectors and the closers at teardown)."""
    clock = [T0]
    monkeypatch.setattr(service, "now_ms", lambda: clock[0])
    monkeypatch.setattr(service, "FaceCounter", _Faces)
    views = []
    for name in ("LaptopView", "PhoneView"):
        base = getattr(service, name)

        def make(base=base):
            class View(base):
                def __init__(self, *args, **kwargs):
                    super().__init__(*args, **kwargs)
                    if hasattr(self, "reader"):
                        self.reader = _Reader()
                    views.append(self)
            return View
        monkeypatch.setattr(service, name, make())
    source = types.SimpleNamespace(SOURCE_CAMERA="CAM", SOURCE_MICROPHONE="MIC", SOURCE_SCREENSHARE="SCREEN")
    rtc = types.SimpleNamespace(TrackSource=source, VideoStream=_Idle, AudioStream=_Idle, VideoBufferType=types.SimpleNamespace(RGB24="RGB24"))
    control = types.SimpleNamespace(post_findings=lambda f: {}, state=lambda: _state(),
                                    check_code=lambda session, value, at: {"valid": value == "GOOD23", "stale": False})
    worker = AiWorker(WorkerConfig(api="http://x", token="t", exam_id="e", tier1=False), control=control, rtc_module=rtc)
    found = []
    worker.emit = found.extend
    worker.apply_state(_state())
    publication = types.SimpleNamespace(sid="TR_a", source="CAM", muted=False, name="phone-back" if kind == "phone" else None)

    async def scenario():
        last = -10 ** 9
        published = False
        for ms in range(0, seconds * 1000, 100):
            at = clock[0] = T0 + ms
            if not published and ms >= publish_at:
                worker._track_subscribed(object(), publication, types.SimpleNamespace(identity=f"{S}:{DEVICE}:{kind}"))
                published = True
            if stop_at is not None and ms == stop_at:
                worker._stop_track("TR_a")
                if worker.cleanups:
                    await asyncio.wait(set(worker.cleanups), timeout=2)
            work = worker.tasks.get("TR_a")
            publication.muted = muted_at(ms)
            if work is not None and frames_at(ms) and (frames_while_muted or not publication.muted):
                work.stall.frame(at)
                if ms - last >= 1000:
                    last = ms
                    _Faces.now, _Reader.now = faces(ms), code(ms)
                    view = views[-1]
                    found.extend(worker.laptop_frame(view, FRAME, at) if kind == "laptop" else worker.phone_frame(view, FRAME, at))
            if ms % 1000 == 0:
                await worker.watch_tick(at)
        for key in list(worker.tasks):
            worker._stop_track(key)
        if worker.cleanups:
            await asyncio.wait(set(worker.cleanups), timeout=2)

    asyncio.run(scenario())
    return found


def started(found, kind):
    """Episode starts of one type; for STREAM_STALLED only the frame watchdog's (not a required track's absence)."""
    return [f for f in found if f.type == kind and f.phase == "start" and (kind != STREAM_STALLED or f.detector == "stream_watchdog")]


# ---------------------------------------------------------------- item 1: the laptop camera


def test_a_laptop_camera_whose_frames_stop_for_a_media_outage_is_not_face_absent(monkeypatch):
    """cf60: the LiveKit restart froze video for 5-30 s; 53 of 60 candidates got FACE_ABSENT."""
    found = _drive(monkeypatch, "laptop", 150, lambda ms: not 60_000 <= ms < 95_000)
    assert started(found, FACE_ABSENT) == []
    assert [f.details["reason"] for f in started(found, STREAM_STALLED)] == ["no_frames"], "the stall is the stream's report"


def test_a_laptop_camera_that_stops_at_teardown_is_not_face_absent(monkeypatch):
    """c250: when the publishers stopped, all 41 watched candidates got FACE_ABSENT within 598-603 s."""
    found = _drive(monkeypatch, "laptop", 90, lambda ms: ms < 60_000, stop_at=75_000)
    assert started(found, FACE_ABSENT) == []


def test_a_laptop_camera_that_takes_a_while_to_start_is_not_face_absent(monkeypatch):
    """c500: three candidates got FACE_ABSENT for 5-14 s while their streams were starting."""
    found = _drive(monkeypatch, "laptop", 60, lambda ms: ms >= 12_000)
    assert started(found, FACE_ABSENT) == []


def test_a_muted_laptop_camera_is_a_stall_not_face_absence(monkeypatch):
    found = _drive(monkeypatch, "laptop", 120, lambda ms: True, muted_at=lambda ms: 40_000 <= ms < 80_000)
    assert started(found, FACE_ABSENT) == []
    assert [f.details["reason"] for f in started(found, STREAM_STALLED)] == ["muted"]


def test_frames_that_still_arrive_while_the_camera_is_muted_are_not_face_absence(monkeypatch):
    """A muted publication's frames (black, or the last picture) are not the camera's view."""
    found = _drive(monkeypatch, "laptop", 120, lambda ms: True, faces=lambda ms: 0 if 40_000 <= ms < 80_000 else 1,
                   muted_at=lambda ms: 40_000 <= ms < 80_000, frames_while_muted=True)
    assert started(found, FACE_ABSENT) == []


def test_a_face_every_14_s_is_a_low_frame_rate_not_face_absence(monkeypatch):
    found = _drive(monkeypatch, "laptop", 120, lambda ms: ms % 14_000 == 0)
    assert started(found, FACE_ABSENT) == []
    assert started(found, STREAM_STALLED), "the trickle is a stall (low_rate or no_frames)"


def test_frames_seen_without_a_face_are_still_face_absent(monkeypatch):
    found = _drive(monkeypatch, "laptop", 120, lambda ms: True, faces=lambda ms: 0 if 50_000 <= ms < 70_000 else 1)
    [start] = started(found, FACE_ABSENT)
    assert start.started_at == T0 + 50_000
    assert [f for f in found if f.type == FACE_ABSENT and f.phase == "end"][0].ended_at == T0 + 70_000


def test_face_absence_needs_its_samples_on_one_side_of_a_gap():
    """Samples before a stretch without frames and after it are not one run: no episode spans time nobody saw."""
    monitor = FacePresenceMonitor(S, "TR")
    out = []
    for i in range(3):
        out += monitor.observe(T0 + i * 1000, 0)
    gap = T0 + 2000 + FACE_GAP_RESET_MS + 1
    for i in range(ABSENT_MIN - 3 + 1):
        out += monitor.observe(gap + i * 1000, 0)
    assert out == [], "3 before the gap and 3 after it are not 5 of 8"
    for i in range(ABSENT_MIN - 3 + 1, ABSENT_MIN):
        out += monitor.observe(gap + i * 1000, 0)
    [start] = out
    assert start.type == FACE_ABSENT and start.started_at == gap


def test_a_short_gap_between_samples_keeps_the_run():
    monitor = FacePresenceMonitor(S, "TR")
    out = []
    for i, at in enumerate([0, 1000, 2000, 2000 + FACE_GAP_RESET_MS - 1000, 3000 + FACE_GAP_RESET_MS - 1000]):
        out += monitor.observe(T0 + at, 0)
    assert [f.type for f in out] == [FACE_ABSENT]


# ---------------------------------------------------------------- item 1: the phone's screen code


def test_a_phone_whose_frames_stop_for_a_media_outage_is_not_screen_code_missing(monkeypatch):
    """cf60: 60 new SCREEN_CODE_MISSING episodes at +530-540 s from the missing frames."""
    found = _drive(monkeypatch, "phone", 150, lambda ms: not 30_000 <= ms < 100_000)
    assert started(found, SCREEN_CODE_MISSING) == []
    assert [f.details["reason"] for f in started(found, STREAM_STALLED)] == ["no_frames"]


def test_a_phone_that_takes_a_while_to_start_is_not_screen_code_missing(monkeypatch):
    found = _drive(monkeypatch, "phone", 120, lambda ms: ms >= 75_000)
    assert started(found, SCREEN_CODE_MISSING) == []


def test_a_phone_that_stops_at_teardown_is_not_screen_code_missing(monkeypatch):
    found = _drive(monkeypatch, "phone", 120, lambda ms: ms < 40_000, stop_at=100_000)
    assert started(found, SCREEN_CODE_MISSING) == []


def test_after_an_outage_only_the_time_seen_without_a_code_counts(monkeypatch):
    """Frames back without the code: missing after 45 s of seen time, dated from when the frames came back."""
    found = _drive(monkeypatch, "phone", 200, lambda ms: not 30_000 <= ms < 100_000, code=lambda ms: "GOOD23" if ms < 30_000 else None)
    [start] = started(found, SCREEN_CODE_MISSING)
    assert start.started_at == T0 + 100_000
    assert start.evidence[0].end - start.started_at >= MISSING_AFTER_MS


def test_a_code_hidden_with_short_glances_still_counts_every_second(monkeypatch):
    """Gaps up to CODE_GAP_MS (a front-camera glance, a backed-off sampler) are still seen time."""
    found = _drive(monkeypatch, "phone", 80, lambda ms: ms % 10_000 < 5_000, code=lambda ms: None)
    [start] = started(found, SCREEN_CODE_MISSING)
    assert start.started_at == T0 and start.evidence[0].end <= T0 + MISSING_AFTER_MS + 6_000


def test_screen_code_clock_pauses_over_a_gap_without_samples():
    monitor = ScreenCodeMonitor(S, "TR")
    assert monitor.observe(T0, "ABC234", Check(True)) == []
    assert monitor.observe(T0 + 1_000, None, None) == []
    later = T0 + 1_000 + CODE_GAP_MS + 1
    for t in range(0, MISSING_AFTER_MS - 1_000, 1_000):
        assert monitor.observe(later + t, None, None) == [], t
    out = monitor.observe(later + MISSING_AFTER_MS - 1_000, None, None)
    assert [(f.type, f.phase) for f in out] == [(SCREEN_CODE_MISSING, "start")]
    assert out[0].started_at == later - 1_000, "the 1 s seen before the gap counts, the gap does not"


def test_the_gap_limits_cover_a_glance_and_the_slowest_sampling():
    assert service.MAX_INTERVAL_S * 1000 < CODE_GAP_MS <= 10_000
    assert service.MAX_INTERVAL_S * 1000 < FACE_GAP_RESET_MS <= 10_000


def test_the_worker_no_longer_feeds_missing_frames_to_the_face_or_code_detectors(monkeypatch):
    worker = AiWorker(WorkerConfig(api="http://x", token="t", exam_id="e", tier1=False),
                      control=types.SimpleNamespace(post_findings=lambda f: {}),
                      rtc_module=types.SimpleNamespace(TrackSource=types.SimpleNamespace(SOURCE_CAMERA="CAM", SOURCE_MICROPHONE="MIC",
                                                                                         SOURCE_SCREENSHARE="SCREEN"),
                                                       VideoStream=_Idle, AudioStream=_Idle))
    worker.apply_state(_state())

    async def scenario():
        for kind, sid, name in (("laptop", "TR_l", None), ("phone", "TR_p", "phone-back")):
            worker._track_subscribed(object(), types.SimpleNamespace(sid=sid, source="CAM", muted=False, name=name),
                                     types.SimpleNamespace(identity=f"{S}:{DEVICE}:{kind}"))
        hooks = {work.kind: getattr(work, "on_stall", None) for work in worker.tasks.values()}
        for key in list(worker.tasks):
            worker._stop_track(key)
        await asyncio.wait(set(worker.cleanups), timeout=2)
        return hooks

    assert asyncio.run(scenario()) == {"laptop:camera": None, "phone:camera": None}


# ---------------------------------------------------------------- item 4: the Tier 0 ledger and the governor


def test_every_due_frame_sampled_is_a_ratio_of_one():
    load = LoadHealth()
    for i in range(30):
        load.frame("a", 100.0 + i, 1.0, sampled=True, busy=0.05)
        for j in range(1, 15):  # frames between samples are not due
            load.frame("a", 100.0 + i + j / 15, 1.0, sampled=False, busy=0.0)
    assert load.ratio(130.0) == pytest.approx(1.0)


def test_a_backed_off_sampler_is_a_low_ratio():
    """The pacer at 4 s instead of 1 s: three due frames out of four go unsampled."""
    load = LoadHealth()
    for i in range(40):
        for j in range(15):
            at = 100.0 + i + j / 15
            load.frame("a", at, 1.0, sampled=(j == 0 and i % 4 == 0), busy=0.0)
    assert load.ratio(140.0) == pytest.approx(0.25, abs=0.05)


def test_time_the_loop_spent_busy_counts_as_missed_samples():
    """Each 3 s Tier 1 call blocks the track's loop: 3 samples were due, one was taken."""
    load = LoadHealth()
    for i in range(10):
        load.frame("a", 100.0 + 3 * i, 1.0, sampled=True, busy=3.0 if i else 0.0)
    assert load.ratio(130.0) == pytest.approx(1 / 3, abs=0.05)


def test_a_stream_gap_is_not_the_workers_fault():
    load = LoadHealth()
    for at in [100.0, 101.0, 102.0, 103.0, 115.0, 116.0, 117.0]:  # no frames for 12 s: the stream's problem
        load.frame("a", at, 1.0, sampled=True, busy=0.05)
    assert load.ratio(117.0, window=20.0) == pytest.approx(1.0)


def _govern(load, seconds, ratio, start=1000.0, lag=0.0):
    """Feed `seconds` of one track sampled at `ratio` and tick the governor every second."""
    reports = []
    for i in range(seconds):
        now = start + i
        load.frame("a", now, 1.0, sampled=(i * ratio) % 1.0 < ratio - 1e-9 or ratio >= 1.0, busy=0.0)
        load.tick(now, lag)
        reports.append(load.report())
    return reports


def test_the_governor_sheds_tier1_when_tier0_falls_behind_and_restores_it_when_it_keeps_up():
    load = LoadHealth()
    assert load.scale == 1.0
    _govern(load, 20, 0.5)
    assert load.scale == 0.0, "Tier 1 is switched off while Tier 0 cannot keep its rate"
    _govern(load, 40, 1.0, start=1020.0)
    assert load.scale == 1.0, "and restored step by step once Tier 0 keeps up"


def test_behind_is_raised_after_a_sustained_shortfall_and_cleared_after_a_sustained_recovery():
    load = LoadHealth()
    reports = _govern(load, health.BEHIND_AFTER_S + 8, 0.5)
    first = next(i for i, r in enumerate(reports) if r["behind"])
    assert health.BEHIND_AFTER_S - 1 <= first <= health.BEHIND_AFTER_S + 6
    assert reports[-1]["tier0_ratio"] is not None and reports[-1]["tier0_ratio"] < health.BEHIND_RATIO
    reports = _govern(load, health.CAUGHT_UP_AFTER_S + 20, 1.0, start=2000.0)
    assert reports[health.CAUGHT_UP_AFTER_S // 2]["behind"], "a recovery must last before the warning clears"
    assert not reports[-1]["behind"]


def test_a_shed_tier1_is_behind_even_when_tier0_keeps_up():
    """The light checks keep their rate because Tier 1 was shed: staff still need to know checks are reduced."""
    load = LoadHealth()
    load.scale = 0.0
    reports = []
    for i in range(health.BEHIND_AFTER_S + 3):
        load.frame("a", 1000.0 + i, 1.0, sampled=True, busy=0.0)
        load.scale = 0.0  # the governor would raise it while Tier 0 keeps up; hold it as an overload does
        load.tick(1000.0 + i, 0.0)
        load.scale = 0.0
        reports.append(load.report())
    assert reports[-1]["behind"] and reports[-1]["tier0_ratio"] == pytest.approx(1.0)


def test_a_lagging_event_loop_is_behind():
    load = LoadHealth()
    reports = _govern(load, health.BEHIND_AFTER_S + 3, 1.0, lag=health.LAG_BEHIND_S + 1)
    assert reports[-1]["behind"] and reports[-1]["loop_lag_ms"] >= 1000 * health.LAG_BEHIND_S


def test_an_idle_worker_is_not_behind():
    load = LoadHealth()
    for i in range(60):
        load.tick(1000.0 + i, 0.0)
    assert load.report() == {"behind": False, "tier0_ratio": None, "loop_lag_ms": 0, "tier1_scale": 1.0}


def test_a_scaled_scheduler_admits_less_and_nothing_at_zero_but_a_precheck():
    def admitted(scale, priority=False, pool=POOL_OBJECTS):
        scheduler = Tier1Scheduler(Tier1Config(fps_budget=4.0, track_fps=10.0))
        scheduler.scale = scale
        return sum(scheduler.admit(f"s{i % 4}:phone:camera", 100 + i * 0.05, pool, priority=priority) for i in range(200))

    full, half = admitted(1.0), admitted(0.5)
    assert full >= 35 and half <= full * 0.6
    assert admitted(0.0) == 0
    assert admitted(0.0, priority=True, pool=POOL_POSE) > 0, "an open pre-exam window is never shed"
    scheduler = Tier1Scheduler(Tier1Config(fps_budget=4.0))
    scheduler.scale = 0.0
    assert scheduler.interval("s0:phone:camera") == float("inf")


def test_tier1_time_inside_a_tier0_sample_does_not_back_off_the_tier0_pacer():
    pacer = service.Pacer(1.0, 250.0)
    for i in range(10):
        started = 100.0 + i
        pacer.done(started, service.tier0_cost(0.6, 0.55))  # 600 ms in all, 550 ms of it Tier 1
    assert pacer.interval == pytest.approx(pacer.base)
    pacer.done(200.0, service.tier0_cost(0.6, 0.0))
    assert pacer.interval > pacer.base, "Tier 0's own cost still backs it off"


# ---------------------------------------------------------------- item 4: the report to the control plane


class _Http:
    def __init__(self):
        self.urls = []
        self.headers = {}

    def request(self, method, url, **kwargs):
        self.urls.append(url)
        return types.SimpleNamespace(status_code=200, json=lambda: {"status": "OPEN", "sessions": []}, headers={}, text="")


@pytest.mark.parametrize("shards", [1, 4])
def test_the_state_poll_carries_the_health_signal(shards):
    http = _Http()
    control = ControlPlane(WorkerConfig(api="http://cp", token="", exam_id="e", credential="c", shard_index=shards - 1, shard_count=shards),
                           session=http)
    control._expires_at = 1e18
    control.state()
    assert parse_qs(urlparse(http.urls[-1]).query).get("behind") is None, "no report yet: nothing claimed"
    control.health = {"behind": True, "tier0_ratio": 0.4213, "loop_lag_ms": 10, "tier1_scale": 0.0}
    control.state()
    query = parse_qs(urlparse(http.urls[-1]).query)
    assert query["behind"] == ["1"] and query["tier0"] == ["0.42"] and query["tier1"] == ["0.00"]
    if shards > 1:
        assert query["shard"] == [str(shards - 1)] and query["shards"] == [str(shards)]
    control.health = {"behind": False, "tier0_ratio": None, "loop_lag_ms": 0, "tier1_scale": 1.0}
    control.state()
    query = parse_qs(urlparse(http.urls[-1]).query)
    assert query["behind"] == ["0"] and "tier0" not in query and query["tier1"] == ["1.00"]


def test_the_worker_hands_its_health_to_the_state_poll():
    seen = []

    class Control:
        health = None
        post_findings = staticmethod(lambda findings: {})

        def state(self):
            seen.append(self.health)
            return {"status": "OPEN", "sessions": []}

    worker = AiWorker(WorkerConfig(api="http://x", token="t", exam_id="e", tier1=False), control=Control())
    worker.load.behind = True
    asyncio.run(worker.refresh_state())
    assert seen and seen[-1]["behind"] is True
    assert worker.stats()["health_behind"] is True


def test_the_governor_drives_the_tier1_scheduler():
    worker = AiWorker(WorkerConfig(api="http://x", token="t", exam_id="e", tier1=True), control=types.SimpleNamespace(post_findings=lambda f: {}))
    worker.load.scale = 0.25
    worker.load_tick(0.0)
    assert worker.tier1.scheduler.scale == worker.load.scale
