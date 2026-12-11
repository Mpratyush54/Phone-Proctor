"""#115: the phone's two cameras are two views, named by role.

Since 2026-12-11 the phone publishes `phone-main` (its FRONT camera, facing the candidate: the desk
view) and `phone-room` (its BACK camera: the room view). Older apps published `phone-back` (desk view)
and `phone-front` (room view); those names keep their roles.

`phone-back` (and an unnamed camera track from older apps) is the desk view: screen code and
placement, as before. `phone-front` is the room view: a Tier 0 face count that raises
SECOND_PERSON with `phone:front` evidence, its own placement reference, no screen-code checks,
and no false placement flags across mutes and the short glances most phones make.
"""

from __future__ import annotations

import asyncio
from types import SimpleNamespace

import numpy as np
import pytest

cv2 = pytest.importorskip("cv2")

from ai_worker.control import WorkerConfig
from ai_worker.faces import RoomPeopleMonitor
from ai_worker.findings import PHONE_VIEW_CHANGED, SCREEN_CODE_MISSING, SCREEN_CODE_MISMATCH, SECOND_PERSON
from ai_worker.placement import GAP_MS, SUSTAIN_MS, PlacementMonitor
from ai_worker.service import AiWorker, camera_for, view_for
from tests.synthetic_face import face_frame
from tests.test_ai_worker_baselines import FakeControlPlane, textured

SESSION = "11111111-2222-4333-8444-555555555555"
DEVICE = "99999999-2222-4333-8444-555555555555"
T0 = 1_700_000_000_000
RTC = SimpleNamespace(TrackSource=SimpleNamespace(SOURCE_CAMERA=1, SOURCE_MICROPHONE=2))


class Publication(SimpleNamespace):
    pass


def make_worker(control=None, **config):
    worker = AiWorker(WorkerConfig(api="http://cp", token="t", exam_id="e", tier1=False, **config), control=control or FakeControlPlane(), rtc_module=RTC)
    worker.in_exam = {SESSION}
    started = {}

    def start(key, session_id, kind, run, closer, tier1=None):
        started[key] = SimpleNamespace(kind=kind, process=run(None), closer=closer)

    worker._start = start
    worker._video = lambda work, track, process: process  # run(work) hands back the frame processor
    return worker, started


def subscribe(worker, started, sid, name, muted=False):
    publication = Publication(sid=sid, name=name, source=RTC.TrackSource.SOURCE_CAMERA, muted=muted)
    worker._track_subscribed(object(), publication, SimpleNamespace(identity=f"{SESSION}:{DEVICE}:phone"))
    return started[sid], publication


def feed(track, frames, start, step=1000):
    out = []
    for i, frame in enumerate(frames):
        out += track.process(frame, start + i * step, tier0=True)
    return out


def kinds(findings):
    return [(f.type, f.phase) for f in findings]


BLACK = np.zeros((240, 320, 3), np.uint8)


def test_track_names_pick_the_camera():
    assert camera_for("phone-front") == "front"
    for name in ("phone-back", "", None, "camera"):
        assert camera_for(name) == "back", name


def test_role_named_tracks_pick_the_view_and_keep_the_reference_slots():
    """The 2026-12-11 app names tracks by role: the front camera is `phone-main`, the back camera `phone-room`."""
    for name in ("phone-main", "phone-back", "", None, "camera"):
        assert view_for(name) == "main", name
        assert camera_for(name) == "back", f"{name}: the main view keeps the default reference slot"
    for name in ("phone-room", "phone-front"):
        assert view_for(name) == "room", name
        assert camera_for(name) == "front", f"{name}: the room view keeps its own reference slot"


def test_new_app_main_track_is_the_desk_view_and_room_track_the_room_view():
    worker, started = make_worker()
    main, _ = subscribe(worker, started, "TR_main", "phone-main")
    room, _ = subscribe(worker, started, "TR_room", "phone-room")
    assert main.kind == "phone:camera", "the front camera's main view: screen code, placement, checks"
    assert room.kind == "phone:front", "the back camera's room view"
    out = feed(main, [textured(1)] * 47, T0)
    assert (SCREEN_CODE_MISSING, "start") in kinds(out)
    face = cv2.resize(face_frame(), (320, 240))
    people = feed(room, [face] * 60, T0)
    assert (SECOND_PERSON, "start") in kinds(people), "a face on the room view is someone else"
    assert next(f for f in people if f.type == SECOND_PERSON).evidence[0].stream == "phone:front"
    assert not {SCREEN_CODE_MISSING, SCREEN_CODE_MISMATCH} & {f.type for f in people}


def test_front_camera_is_a_room_view_people_without_screen_code():
    worker, started = make_worker()
    front, _ = subscribe(worker, started, "TR_front", "phone-front")
    assert front.kind == "phone:front"
    face = cv2.resize(face_frame(), (320, 240))
    out = feed(front, [face] * 60, T0)
    assert (SECOND_PERSON, "start") in kinds(out), kinds(out)
    start = next(f for f in out if f.type == SECOND_PERSON)
    assert start.evidence[0].stream == "phone:front" and start.evidence[0].track_sid == "TR_front"
    assert start.details and start.details.get("faces") == 1
    assert not {SCREEN_CODE_MISSING, SCREEN_CODE_MISMATCH} & {f.type for f in out}, "the room view never sees the screen code"
    out = feed(front, [textured(1)] * 4, T0 + 61_000)
    assert (SECOND_PERSON, "end") in kinds(out)
    assert not worker.prechecks.watching(SESSION, "phone:front")


def test_back_camera_and_legacy_unnamed_track_keep_screen_code_and_placement():
    for sid, name in (("TR_back", "phone-back"), ("TR_old", "camera")):
        worker, started = make_worker()
        back, _ = subscribe(worker, started, sid, name)
        assert back.kind == "phone:camera"
        out = feed(back, [textured(1)] * 47, T0)
        assert (SCREEN_CODE_MISSING, "start") in kinds(out), name
        missing = next(f for f in out if f.type == SCREEN_CODE_MISSING)
        assert missing.evidence[0].stream == "phone:camera"
        assert (PHONE_VIEW_CHANGED, "start") in kinds(feed(back, [textured(2)] * (SUSTAIN_MS // 1000 + 3), T0 + 50_000))


def test_each_camera_has_its_own_placement_reference_and_both_are_stored():
    control = FakeControlPlane()
    control.in_exam = True
    worker, started = make_worker(control)
    back, _ = subscribe(worker, started, "TR_back", "phone-back")
    front, _ = subscribe(worker, started, "TR_front", "phone-front")
    out = []
    for i in range(30):  # both cameras streaming at once (dual mode), each with a different scene
        out += back.process(textured(1), T0 + i * 1000, tier0=True)
        out += front.process(textured(2), T0 + i * 1000 + 500, tier0=True)
    assert PHONE_VIEW_CHANGED not in {f.type for f in out}, kinds(out)
    assert set(worker.placement_refs) == {(SESSION, "back"), (SESSION, "front")}
    asyncio.run(worker.flush_baselines())
    stored = control.stored[SESSION]
    assert {key: body.get("camera") for key, body in stored.items()} == {"placement_reference": None, "placement_reference:front": "front"}
    # The front camera moving is flagged on the front view, with front evidence.
    moved = feed(front, [textured(3)] * (SUSTAIN_MS // 1000 + 3), T0 + 40_000)
    flagged = [f for f in moved if f.type == PHONE_VIEW_CHANGED]
    assert flagged and flagged[0].evidence[0].stream == "phone:front"


def test_muted_front_and_glance_gaps_raise_no_placement_flag():
    worker, started = make_worker()
    front, publication = subscribe(worker, started, "TR_front", "phone-front")
    room = textured(2)
    out = feed(front, [room] * 4, T0)  # the first glance: the reference
    at = T0 + 4_000
    for glance in range(4):
        publication.muted = True  # between glances: black, stale or no frames while muted
        out += feed(front, [BLACK] * 10 + [textured(7)] * 10, at)
        at += 60_000
        publication.muted = False
        # Each glance opens on a frame that is still adjusting (exposure), then the room.
        out += feed(front, [textured(9)] + [room] * 3, at)
        at += 5_000
    assert PHONE_VIEW_CHANGED not in {f.type for f in out}, kinds(out)
    # A covered (unmuted) room camera is a changed view.
    covered = feed(front, [BLACK] * (SUSTAIN_MS // 1000 + 3), at)
    assert (PHONE_VIEW_CHANGED, "start") in kinds(covered)


def test_one_odd_frame_per_glance_never_adds_up_across_gaps():
    """Without mute signals (frames simply stop), single changed frames a minute apart are not a sustained change."""
    worker, started = make_worker()
    front, _ = subscribe(worker, started, "TR_front", "phone-front")
    out = feed(front, [textured(2)] * 4, T0)
    at = T0 + 4_000
    for glance in range(6):
        at += 60_000
        out += feed(front, [textured(2), textured(5), textured(2)], at)
    assert PHONE_VIEW_CHANGED not in {f.type for f in out}, kinds(out)


def test_a_muted_back_camera_is_not_compared_but_its_screen_code_timer_still_runs():
    worker, started = make_worker()
    back, publication = subscribe(worker, started, "TR_back", "phone-back")
    out = feed(back, [textured(1)] * 3, T0)
    publication.muted = True  # the phone shows its front camera for a moment
    out += feed(back, [BLACK] * 15, T0 + 3_000)
    assert PHONE_VIEW_CHANGED not in {f.type for f in out}, kinds(out)
    publication.muted = False
    out += feed(back, [textured(1)] * 3, T0 + 18_000)
    assert PHONE_VIEW_CHANGED not in {f.type for f in out}
    out += feed(back, [BLACK] * 30, T0 + 21_000)
    assert (SCREEN_CODE_MISSING, "start") in kinds(out), "a covered (not muted) back camera is still a missing code"
    assert (PHONE_VIEW_CHANGED, "start") in kinds(out), "and a changed view"


def test_a_restarted_worker_restores_each_cameras_reference():
    control = FakeControlPlane()
    control.in_exam = True
    a, started = make_worker(control)
    asyncio.run(a.refresh_state())
    feed(subscribe(a, started, "TR_back", "phone-back")[0], [textured(1)] * 3, T0)
    feed(subscribe(a, started, "TR_front", "phone-front")[0], [textured(2)] * 3, T0 + 500)
    asyncio.run(a.refresh_state())
    assert set(control.stored[SESSION]) == {"placement_reference", "placement_reference:front"}
    assert control.state()["sessions"][0]["baselines"] == ["placement_reference", "placement_reference:front"]
    # Worker B, after a restart: the phone did not move, and each view is compared with its own reference.
    b, started_b = make_worker(control)
    asyncio.run(b.refresh_state())
    assert set(b.placement_refs) == {(SESSION, "back"), (SESSION, "front")}
    assert b.counters["baseline.restored.placement_reference"] == 1 and b.counters["baseline.restored.placement_reference:front"] == 1
    out = feed(subscribe(b, started_b, "TR_back2", "phone-back")[0], [textured(1)] * 15, T0 + 60_000)
    out += feed(subscribe(b, started_b, "TR_front2", "phone-front")[0], [textured(2)] * 15, T0 + 60_500)
    assert PHONE_VIEW_CHANGED not in {f.type for f in out}, kinds(out)
    assert b.counters["placement.reference_reused"] == 2
    asyncio.run(b.refresh_state())
    assert b.baselines.pending == 0 and control.fetches == 1
    # Worker C: the front camera was turned while no worker watched; it is flagged against the stored front view.
    c, started_c = make_worker(control)
    asyncio.run(c.refresh_state())
    moved = feed(subscribe(c, started_c, "TR_front3", "phone-front")[0], [textured(3)] * (SUSTAIN_MS // 1000 + 3), T0 + 90_000)
    assert (PHONE_VIEW_CHANGED, "start") in kinds(moved)


def test_a_worker_that_derived_one_cameras_reference_still_fetches_the_other():
    from collections import Counter
    from ai_worker.baselines import BaselineSync

    class Listing:
        def get_baselines(self, session_id):
            return {"baselines": [{"kind": "placement_reference", "camera": "front", "data": {}, "accepted_at": 0}], "unreadable": []}

    sync = BaselineSync(Listing(), Counter())
    sync.queue(SESSION, "placement_reference", {}, accepted_at=0)
    rows = [{"session_id": SESSION, "baselines": ["placement_reference", "placement_reference:front"]}]
    assert sync.missing(rows) == [SESSION], "the back reference is held, the front one is not"
    sync.fetch(SESSION)
    assert sync.missing(rows) == [] and sync.held(SESSION, "placement_reference:front")
    sync.queue(SESSION, "placement_reference", {"x": 1}, accepted_at=0, camera="front")
    assert sync.pending == 2, "each camera's upload has its own queue slot"


# ---------------------------------------------------------------- monitors


def test_placement_sustain_counts_observed_time_only():
    monitor = PlacementMonitor(SESSION, "TR")
    out = []
    # Three runs of 3 s of change, each after a gap longer than GAP_MS: 25 s in wall time, 7 s observed
    # (the first frame after each gap only restarts the clock, the second is within the settle time).
    at = T0
    for run in range(3):
        for i in range(4):
            out += monitor.observe(at + i * 1000, True)
        at += 3_000 + GAP_MS + 1
    assert out == []
    # Continuous change still flags after SUSTAIN_MS.
    continuous = PlacementMonitor(SESSION, "TR")
    flagged = []
    for i in range(SUSTAIN_MS // 1000 + 1):
        flagged += continuous.observe(T0 + i * 1000, True)
    assert kinds(flagged) == [(PHONE_VIEW_CHANGED, "start")]
    # A pause (mute) stops the clock too, and the first frames after it are not judged.
    paused = PlacementMonitor(SESSION, "TR")
    found = []
    for i in range(8):
        found += paused.observe(T0 + i * 1000, True)
    paused.pause()
    for i in range(3):
        found += paused.observe(T0 + 8_000 + i * 1000, True)
    assert found == []


def test_room_people_monitor_needs_two_of_four_samples_in_one_run_and_ends_on_mute():
    monitor = RoomPeopleMonitor(SESSION, "TR_front")
    assert monitor.observe(T0, 1, 0.9) == []
    assert monitor.observe(T0 + 1000, 0, 1.0) == []
    out = monitor.observe(T0 + 2000, 2, 0.8)
    assert kinds(out) == [(SECOND_PERSON, "start")]
    assert out[0].started_at == T0 and out[0].details == {"faces": 2, "view": "room"}
    assert out[0].evidence[0].stream == "phone:front"
    ended = monitor.pause(T0 + 2500)
    assert kinds(ended) == [(SECOND_PERSON, "end")] and ended[0].ended_at == T0 + 2000, "ends at the last observation, not across the gap"
    # A face in one glance and another in the next glance are not two of one run.
    assert monitor.observe(T0 + 60_000, 1, 0.9) == []
    monitor.pause(T0 + 61_000)
    assert monitor.observe(T0 + 120_000, 1, 0.9) == []
