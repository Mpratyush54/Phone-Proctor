"""Master-parity detectors in the AI worker (docs/master-parity.md): lips against speech
(SPEECH_NOT_CANDIDATE), eye-region gaze on top of head pose and looking away on every Tier 0 sample,
repeated glances at one spot (GLANCE_TARGET_PATTERN), extra screens (EXTRA_SCREEN) and the routine
object pass on the phone's desk view.

State machines are driven with injected measurements (true and false positive cases). The face-mesh
model (pinned in ai_worker/models.py) runs on drawn faces (tests/synthetic_face.py) when it is present
under .local/models, and is skipped otherwise; no image of a real person is used.
"""
from __future__ import annotations

import math
import types

import cv2
import numpy as np
import pytest

from ai_worker.baselines import decode_pose, encode_pose
from ai_worker.control import WorkerConfig
from ai_worker.facemesh import EyeGaze, FaceMesh, eye_gaze, gaze_angles, mouth_opening
from ai_worker.faces import FaceCounter, FacePresenceMonitor
from ai_worker.findings import EXTRA_SCREEN, GLANCE_TARGET_PATTERN, LOOKING_AWAY_PATTERN, PHONE_ON_DESK, SPEECH_NOT_CANDIDATE
from ai_worker.headpose import (FACE_3D, TARGET_MIN, TARGET_MIN_SPAN_MS, Baseline, GlanceTargetMonitor, LookingAwayMonitor, Pose,
                                camera_matrix)
from ai_worker.lips import (END_SILENCE_MS, MIN_SAMPLES, LipSyncMonitor, SpeechTimeline)
from ai_worker.models import MODELS, download_url, find
from ai_worker.objects import CELL_PHONE, LAPTOP, TV, Detection, ObjectMonitor, summarize
from ai_worker.service import AiWorker, LaptopView
from ai_worker.tier1 import Tier1Config, Tier1Runtime, TrackTier1
from ai_worker.vad import SpeechMonitor
from tests.synthetic_face import draw_face, face_frame

S = "11111111-2222-4333-8444-555555555555"
T0 = 1_700_000_000_000
HAVE_MESH = find("facemesh") is not None and find("yunet") is not None
needs_mesh = pytest.mark.skipif(not HAVE_MESH, reason="face mesh / YuNet model not under .local/models")


class Clock:
    def __init__(self, t: float = 1000.0) -> None:
        self.t = t

    def __call__(self) -> float:
        return self.t


# ---------------------------------------------------------------- model pin


def test_the_face_mesh_is_pinned_to_a_commit_and_a_digest():
    model = MODELS["facemesh"]
    assert len(model.sha256) == 64 and model.file.endswith(".tflite")
    url = download_url("facemesh")
    assert "/e6c19885c6d3c6f410c730952aeed2852790d306/" in url and url.endswith("/face_landmark.tflite")


# ---------------------------------------------------------------- face mesh on drawn faces


def _mesh_of(frame):
    counter = FaceCounter()
    count, _score, rows = counter.detect(frame)
    assert count == 1 and rows, "the drawn face is found"
    mesh = FaceMesh().landmarks(frame, rows[0])
    assert mesh is not None
    return mesh


def _open_mouth(frame, gap):
    s = 90
    cv2.ellipse(frame, (320, 240 + int(s * 0.48)), (int(s * 0.22), gap // 2 + 2), 0, 0, 360, (20, 20, 60), -1)
    return frame


def _irises(frame, shift):
    s = 90
    for side in (-1, 1):
        ex, ey = 320 + int(side * s * 0.33), 240 - int(s * 0.2)
        cv2.ellipse(frame, (ex, ey), (int(s * 0.16), int(s * 0.08)), 0, 0, 360, (245, 245, 245), -1)
        cv2.circle(frame, (ex + shift, ey), int(s * 0.07), (60, 40, 30), -1)
        cv2.circle(frame, (ex + shift, ey), int(s * 0.03), (10, 10, 10), -1)
    return frame


@needs_mesh
def test_the_face_mesh_measures_an_open_mouth_against_a_closed_one():
    closed = mouth_opening(_mesh_of(face_frame()).points)
    opened = mouth_opening(_mesh_of(_open_mouth(face_frame(), 20)).points)
    assert closed is not None and opened is not None
    assert opened - closed > 0.1, (closed, opened)


@needs_mesh
def test_the_eye_reading_follows_the_iris():
    left = eye_gaze(_irises(face_frame(), -6), _mesh_of(_irises(face_frame(), -6)).points)
    centre = eye_gaze(face_frame(), _mesh_of(face_frame()).points)
    right = eye_gaze(_irises(face_frame(), 6), _mesh_of(_irises(face_frame(), 6)).points)
    assert left and centre and right
    assert left.h < centre.h - 0.05 and right.h > centre.h + 0.05, (left, centre, right)


@needs_mesh
def test_the_face_mesh_sees_no_face_in_a_blank_or_noisy_crop():
    mesh = FaceMesh()
    row = np.array([270, 150, 100, 130, 290, 190, 350, 190, 320, 230, 295, 260, 345, 260, 0.9])
    assert mesh.landmarks(np.full((480, 640, 3), 110, np.uint8), row) is None
    noise = np.random.default_rng(0).integers(0, 255, (480, 640, 3), dtype=np.uint8)
    assert mesh.landmarks(noise, row) is None


@needs_mesh
def test_the_face_mesh_follows_a_rotated_face():
    frame = face_frame()
    matrix = cv2.getRotationMatrix2D((320, 240), 20, 1.0)
    rotated = cv2.warpAffine(frame, matrix, (640, 480), borderValue=(110, 110, 110))
    upright = _mesh_of(frame).points
    turned = _mesh_of(rotated).points
    expected = upright @ matrix[:, :2].T + matrix[:, 2]
    assert float(np.median(np.hypot(*(turned - expected).T))) < 6.0


# ---------------------------------------------------------------- gaze angles and baseline


def test_gaze_angles_add_the_eyes_to_the_head():
    straight = gaze_angles(0.0, 0.0, EyeGaze(0.5, 0.5, 0.3))
    assert straight == (0.0, 0.0)
    # The iris towards the image's left: the candidate looks to their right (yaw > 0).
    assert gaze_angles(0.0, 0.0, EyeGaze(0.35, 0.5, 0.3)).yaw > 10
    assert gaze_angles(0.0, 0.0, EyeGaze(0.5, 0.65, 0.3)).pitch > 10, "iris towards the lower lid: down"
    # Head turned right while the eyes counter-rotate to the screen: the gaze stays put.
    assert abs(gaze_angles(15.0, 0.0, EyeGaze(0.5 + 15 / 90, 0.5, 0.3)).yaw) < 1e-6


def _baseline_with_gaze():
    poses = [Pose(0.5 * (i % 3), 0.3 * (i % 2)) for i in range(12)]
    gazes = [(0.5 * (i % 4), 0.4 * (i % 3)) for i in range(12)]
    return Baseline.from_poses(poses, gazes)


def test_a_baseline_keeps_gaze_angles_when_the_eyes_were_read_and_judges_them():
    baseline = _baseline_with_gaze()
    assert baseline.has_gaze and baseline.gaze_samples == 12
    assert not Baseline.from_poses([Pose(0, 0)] * 6).has_gaze
    # Eyes-only glance: head within its baseline, gaze 20 degrees to the right.
    assert baseline.direction(Pose(0, 0), gaze=(20.0, 0.0)) == "right"
    assert baseline.head_direction(Pose(0, 0)) is None
    # Head turned 25 degrees while the eyes keep the gaze on the screen: not away.
    assert baseline.direction(Pose(25, 0), gaze=(0.5, 0.0)) is None
    # No eye reading: the head decides.
    assert baseline.direction(Pose(25, 0)) == "right"


def test_a_head_pose_baseline_round_trips_its_gaze_angles_and_old_ones_still_load():
    baseline = _baseline_with_gaze()
    data = encode_pose(baseline)
    assert {"gaze_yaw", "gaze_pitch", "gaze_yaw_std", "gaze_pitch_std", "gaze_samples"} <= set(data)
    assert decode_pose(data) == baseline
    old = {"yaw": 1.0, "pitch": 2.0, "yaw_std": 4.0, "pitch_std": 4.0, "samples": 9}
    assert encode_pose(decode_pose(old)) == old and not decode_pose(old).has_gaze
    assert decode_pose({**old, "gaze_yaw": "x", "gaze_pitch": 0, "gaze_yaw_std": 5, "gaze_pitch_std": 5}) == decode_pose(old)


def _excursions(monitor, n, pose_away, gaze_away=None, start=T0, every=20_000, length=2_000):
    out = []
    for k in range(n):
        at = start + k * every
        out += monitor.observe(at, Pose(0, 0), (0.0, 0.0))
        for ms in range(500, length + 1, 500):
            out += monitor.observe(at + ms, pose_away, gaze_away)
        out += monitor.observe(at + length + 500, Pose(0, 0), (0.0, 0.0))
    return out


def test_eyes_only_glances_make_a_looking_away_pattern_marked_eyes():
    monitor = LookingAwayMonitor(S, "TR_cam")
    monitor.baseline = _baseline_with_gaze()
    out = _excursions(monitor, 4, Pose(0, 0), (-25.0, 0.0))
    assert [(f.type, f.phase) for f in out] == [(LOOKING_AWAY_PATTERN, "instant")]
    assert out[0].details["direction"] == "left" and out[0].details["cue"] == "eyes"


def test_a_head_turned_while_the_eyes_stay_on_the_screen_is_not_looking_away():
    monitor = LookingAwayMonitor(S, "TR_cam")
    monitor.baseline = _baseline_with_gaze()
    assert _excursions(monitor, 6, Pose(-30, 0), (0.5, 0.0)) == []


def test_without_an_eye_reading_the_head_pose_still_makes_the_pattern():
    monitor = LookingAwayMonitor(S, "TR_cam")
    monitor.baseline = _baseline_with_gaze()
    out = _excursions(monitor, 4, Pose(-30, 0), None)
    assert [f.type for f in out] == [LOOKING_AWAY_PATTERN] and "cue" not in out[0].details


# ---------------------------------------------------------------- glance target (item 4)


def _glances(monitor, offsets, every_ms):
    out = []
    for k, (yaw, pitch) in enumerate(offsets):
        at = T0 + k * every_ms
        out += monitor.observe(at, Pose(0, 0))
        out += monitor.observe(at + 1000, Pose(yaw, pitch))  # a single sample beyond: a glance
        out += monitor.observe(at + 2000, Pose(0, 0))
    return out


def test_repeated_single_glances_at_one_spot_over_minutes_are_a_glance_target_pattern():
    monitor = GlanceTargetMonitor(S, "TR_cam")
    monitor.baseline = Baseline(0, 0, 4, 4, 20)
    offsets = [(-2 + k % 3, 22 + (k % 2) * 3) for k in range(TARGET_MIN)]  # down, slightly left: the phone
    out = _glances(monitor, offsets, every_ms=45_000)
    assert [(f.type, f.phase) for f in out] == [(GLANCE_TARGET_PATTERN, "instant")]
    details = out[0].details
    assert details["direction"] == "down" and details["glances"] == TARGET_MIN
    assert 20 <= details["pitch_deg"] <= 26 and details["span_s"] * 1000 >= TARGET_MIN_SPAN_MS
    assert out[0].evidence[0].track_sid == "TR_cam"


def test_glances_all_over_the_place_or_in_one_short_burst_are_not_a_target():
    scattered = GlanceTargetMonitor(S)
    scattered.baseline = Baseline(0, 0, 4, 4, 20)
    spots = [(-30, 0), (30, 0), (0, 25), (-20, 20), (25, 18), (-35, 5), (15, 30), (40, 0)]
    assert _glances(scattered, spots, every_ms=45_000) == []
    burst = GlanceTargetMonitor(S)
    burst.baseline = Baseline(0, 0, 4, 4, 20)
    assert _glances(burst, [(0, 22)] * TARGET_MIN, every_ms=10_000) == [], "one minute: LOOKING_AWAY_PATTERN's case"
    blind = GlanceTargetMonitor(S)
    assert _glances(blind, [(0, 22)] * 10, every_ms=45_000) == [], "no baseline: never"


# ---------------------------------------------------------------- lips against speech (item 1)


def _speaking(timeline, start, end):
    for at in range(start, end, 30):
        timeline.speech(at, 30)


def _lips(monitor, timeline, start, seconds, opening, every_ms=500):
    out = []
    for k in range(int(seconds * 1000 / every_ms)):
        at = start + k * every_ms
        value = opening(k) if callable(opening) else opening
        out += monitor.observe(at, value, timeline)
    return out


def test_speech_while_the_lips_stay_still_opens_speech_not_candidate_and_moving_lips_end_it():
    timeline = SpeechTimeline("TR_mic")
    _speaking(timeline, T0, T0 + 12_000)
    monitor = LipSyncMonitor(S, "TR_cam")
    out = _lips(monitor, timeline, T0, 8, 0.02)
    assert [(f.type, f.phase) for f in out] == [(SPEECH_NOT_CANDIDATE, "start")]
    start = out[0]
    assert start.details["samples"] >= MIN_SAMPLES and start.details["speech_ms"] >= 3_000
    assert {e.stream for e in start.evidence} == {"laptop:camera", "laptop:microphone"}
    assert start.started_at == T0
    # The candidate starts talking: their lips move with the speech.
    out = _lips(monitor, timeline, T0 + 8_000, 3, lambda k: 0.02 if k % 2 else 0.3)
    assert [(f.type, f.phase) for f in out] == [(SPEECH_NOT_CANDIDATE, "end")]


def test_the_candidate_talking_with_moving_lips_is_not_flagged():
    timeline = SpeechTimeline("TR_mic")
    _speaking(timeline, T0, T0 + 20_000)
    monitor = LipSyncMonitor(S, "TR_cam")
    rng = np.random.default_rng(3)
    assert _lips(monitor, timeline, T0, 20, lambda k: float(rng.uniform(0.0, 0.4))) == []


def test_still_lips_without_speech_or_without_a_microphone_are_not_flagged():
    quiet = SpeechTimeline("TR_mic")
    assert _lips(LipSyncMonitor(S), quiet, T0, 20, 0.02) == []
    assert _lips(LipSyncMonitor(S), None, T0, 20, 0.02) == []
    # A word or two (under SPEECH_MIN_MS) is not enough.
    short = SpeechTimeline("TR_mic")
    _speaking(short, T0 + 2_000, T0 + 3_500)
    assert _lips(LipSyncMonitor(S), short, T0, 10, 0.02) == []


def test_no_face_means_no_lip_check():
    timeline = SpeechTimeline("TR_mic")
    _speaking(timeline, T0, T0 + 20_000)
    assert _lips(LipSyncMonitor(S), timeline, T0, 20, None) == []


def test_speech_not_candidate_ends_at_the_last_speech_when_the_voice_stops():
    timeline = SpeechTimeline("TR_mic")
    _speaking(timeline, T0, T0 + 9_000)
    monitor = LipSyncMonitor(S, "TR_cam")
    out = _lips(monitor, timeline, T0, 9, 0.02)
    assert [f.phase for f in out] == ["start"]
    out = _lips(monitor, timeline, T0 + 9_000, (END_SILENCE_MS + 1_000) / 1000, 0.02)
    assert [f.phase for f in out] == ["end"]
    assert abs(out[0].ended_at - (T0 + 9_000)) <= 60


def test_the_microphone_monitor_writes_the_speech_timeline():
    from tests.test_ai_worker import feed, speechlike
    rate = 16_000
    quiet = np.zeros(int(1.0 * rate), np.float32)
    monitor = SpeechMonitor(S, rate, "TR_mic")
    monitor.timeline = SpeechTimeline("TR_mic")
    feed(monitor, np.concatenate([quiet, speechlike(3.0), quiet]), T0)
    heard = monitor.timeline.speech_ms(T0, T0 + 5_000)
    assert 2_000 <= heard <= 3_200, heard
    assert monitor.timeline.speech_ms(T0, T0 + 900) == 0


# ---------------------------------------------------------------- extra screens and the desk view (item 3)


def det(cls, score, box):
    return Detection(cls, score, box)


BIG = (100, 100, 400, 350)
OTHER = (420, 80, 630, 260)


def test_the_desk_view_allows_the_candidates_own_laptop_and_flags_a_second_screen():
    assert summarize(T0, [det(LAPTOP, 0.8, BIG)], "phone:camera", (480, 640)).extra_screens == 0
    two = summarize(T0, [det(LAPTOP, 0.8, BIG), det(TV, 0.7, OTHER)], "phone:camera", (480, 640))
    assert two.extra_screens == 1 and two.screen == pytest.approx(0.7)
    # The webcam sits on the candidate's laptop: any screen in its view is another one.
    assert summarize(T0, [det(TV, 0.6, OTHER)], "laptop:camera", (480, 640)).extra_screens == 1
    # Tiny (far away) or doubtful screens do not count.
    assert summarize(T0, [det(TV, 0.9, (0, 0, 20, 20))], "laptop:camera", (480, 640)).extra_screens == 0
    assert summarize(T0, [det(TV, 0.4, OTHER)], "laptop:camera", (480, 640)).extra_screens == 0


def test_extra_screen_needs_three_of_five_samples_and_ends_after_three_clean_ones():
    monitor = ObjectMonitor(S, "TR_desk", "phone:camera")
    frames = [[det(LAPTOP, 0.8, BIG), det(LAPTOP, 0.7, OTHER)]] * 3 + [[det(LAPTOP, 0.8, BIG)]] * 3
    out = []
    for i, detections in enumerate(frames):
        out += monitor.observe(summarize(T0 + i * 1000, detections, "phone:camera", (480, 640)))
    assert [(f.type, f.phase) for f in out] == [(EXTRA_SCREEN, "start"), (EXTRA_SCREEN, "end")]
    assert out[0].details == {"samples": 3, "screens": 1}
    lone = ObjectMonitor(S, "TR_desk", "phone:camera")
    assert sum((lone.observe(summarize(T0 + i, [det(LAPTOP, 0.9, BIG)], "phone:camera", (480, 640))) for i in range(6)), []) == []


class FakeDetector:
    version = "0.1.0+fake"

    def __init__(self, detections=()):
        self.detections = list(detections)
        self.calls = 0

    def detect(self, frame):
        self.calls += 1
        return self.detections


def _desk(runtime, detections=()):
    track = TrackTier1(runtime, S, "TR_desk", "phone:camera")
    track._loaded = {"objects", "faces"}
    track._detector = FakeDetector(detections)
    track.objects = ObjectMonitor(S, "TR_desk", "phone:camera", track._detector.version)
    return track


FRAME = np.zeros((480, 640, 3), np.uint8)


def _run_desk(track, clock, seconds, muted=False, step_ms=500, offset_ms=0):
    out = []
    for ms in range(offset_ms, offset_ms + int(seconds * 1000), step_ms):
        clock.t += step_ms / 1000
        if track.wanted(True, set(), T0 + ms, muted):
            out += track.frame(FRAME, T0 + ms, authorized=True, steps=set(), muted=muted)[0]
    return out


def test_the_desk_view_gets_a_routine_object_pass_without_any_trigger():
    clock = Clock()
    runtime = Tier1Runtime(Tier1Config(audit_rate=0.0, desk_objects_s=30), clock=clock)
    runtime.update({}, {S}, {S})
    track = _desk(runtime)
    assert _run_desk(track, clock, 61) == []
    assert track._detector.calls == 3, "at 0, 30 and 60 s"
    assert runtime.counters["tier1.trigger.routine"] == 3


def test_a_routine_pass_that_sees_a_phone_confirms_it_within_seconds():
    clock = Clock()
    runtime = Tier1Runtime(Tier1Config(audit_rate=0.0, desk_objects_s=30), clock=clock)
    runtime.update({}, {S}, {S})
    track = _desk(runtime, [det(CELL_PHONE, 0.8, (50, 50, 120, 160))])
    out = _run_desk(track, clock, 10)
    assert [(f.type, f.phase) for f in out] == [(PHONE_ON_DESK, "start")]
    assert out[0].started_at - T0 <= 5_000, "confirmed within seconds, not three routine passes"
    # Nothing triggers Tier 1, yet the episode is not closed for that: it ends by the 3-of-5 rule once
    # clean samples come in (here the confirmation samples), at the first clean one.
    track._detector.detections = []
    calls = track._detector.calls
    out = _run_desk(track, clock, 60, offset_ms=10_000)
    assert [(f.type, f.phase) for f in out] == [(PHONE_ON_DESK, "end")]
    assert out[0].ended_at >= T0 + 10_000 and track._detector.calls - calls >= 3


def test_a_muted_desk_view_or_routine_off_gets_no_object_pass():
    clock = Clock()
    runtime = Tier1Runtime(Tier1Config(audit_rate=0.0, desk_objects_s=30), clock=clock)
    runtime.update({}, {S}, {S})
    track = _desk(runtime, [det(CELL_PHONE, 0.8, (50, 50, 120, 160))])
    assert _run_desk(track, clock, 30, muted=True) == [] and track._detector.calls == 0
    off = Tier1Runtime(Tier1Config(audit_rate=0.0, desk_objects_s=0), clock=clock)
    off.update({}, {S}, {S})
    quiet = _desk(off, [det(CELL_PHONE, 0.8, (50, 50, 120, 160))])
    assert _run_desk(quiet, clock, 60) == [] and quiet._detector.calls == 0


# ---------------------------------------------------------------- Tier 0: continuous looking away, eyes and lips


def project(yaw_deg, pitch_deg, width=640, height=480, distance=600.0):
    yaw, pitch = math.radians(yaw_deg), math.radians(pitch_deg)
    ry = np.array([[math.cos(yaw), 0, math.sin(yaw)], [0, 1, 0], [-math.sin(yaw), 0, math.cos(yaw)]])
    rx = np.array([[1, 0, 0], [0, math.cos(pitch), -math.sin(pitch)], [0, math.sin(pitch), math.cos(pitch)]])
    rvec, _ = cv2.Rodrigues(ry @ rx)
    points, _ = cv2.projectPoints(FACE_3D, rvec, np.array([0.0, 0.0, distance]), camera_matrix(width, height), None)
    return points.reshape(5, 2)


def row_for(yaw, pitch):
    """A YuNet-shaped row (box, five landmarks, score) for a head turned by yaw/pitch."""
    points = project(yaw, pitch)
    x0, y0 = points.min(0) - 40
    x1, y1 = points.max(0) + 40
    return np.array([x0, y0, x1 - x0, y1 - y0, *points.reshape(-1), 0.95])


class ScriptedCounter:
    """The Tier 0 face counter: one face whose head pose the scenario sets."""
    backend = "fake"

    def __init__(self):
        self.pose = (0.0, 0.0)

    def count(self, frame):
        return 1, 0.95

    def detect(self, frame):
        return 1, 0.95, [row_for(*self.pose)]


def _worker():
    control = types.SimpleNamespace(post_findings=lambda f: {})
    worker = AiWorker(WorkerConfig(api="http://x", token="t", exam_id="e", tier1_risk=99.0, audit_rate=0.0), control=control,
                      rtc_module=types.SimpleNamespace())
    worker.in_exam = {S}
    worker.tier1.update({}, {S}, {S})
    return worker


def _laptop(worker):
    counter = ScriptedCounter()
    view = LaptopView(S, "TR_cam", FacePresenceMonitor(S, "TR_cam"), counter)
    view.tier1 = TrackTier1(worker.tier1, S, "TR_cam", "laptop:camera")
    view.tier1._loaded = {"objects", "faces"}  # no Tier 1 models: Tier 0 alone
    return view, counter


def test_looking_away_runs_on_every_tier0_sample_without_any_tier1_trigger(monkeypatch):
    worker = _worker()
    worker.tier1.baselines[S] = Baseline(0, 0, 4, 4, 20)
    view, counter = _laptop(worker)
    calls = []
    monkeypatch.setattr(TrackTier1, "mesh_features", lambda self, frame, row, pose: calls.append(1) or (None, None))
    assert worker.tier1.reasons(S) == [], "nothing triggers Tier 1"
    out = []
    for second in range(0, 100):
        at = T0 + second * 1000
        counter.pose = (-35.0, 0.0) if second % 20 in (5, 6, 7) else (0.0, 0.0)  # 3 s to the left every 20 s
        out += worker.laptop_frame(view, FRAME, at, tier0=True)
    assert [(f.type, f.details["direction"]) for f in out] == [(LOOKING_AWAY_PATTERN, "left")]
    assert calls == [], "no eye baseline and no speech: the face mesh is not run"
    assert worker.counters["tier1.runs.head_pose"] >= 99


def test_the_tier0_mesh_runs_for_the_lips_while_speech_is_heard_and_is_shed_first_under_load(monkeypatch):
    worker = _worker()
    view, counter = _laptop(worker)
    timeline = worker.tier1.timeline(S, "TR_mic")
    _speaking(timeline, T0, T0 + 30_000)
    calls = []
    monkeypatch.setattr(TrackTier1, "mesh_features", lambda self, frame, row, pose: calls.append(1) or (None, 0.02))
    out = []
    for second in range(0, 12):
        out += worker.laptop_frame(view, FRAME, T0 + second * 1000, tier0=True)
    assert [(f.type, f.phase) for f in out] == [(SPEECH_NOT_CANDIDATE, "start")]
    assert {e.track_sid for e in out[0].evidence} == {"TR_cam", "TR_mic"}
    assert len(calls) == 12
    # The governor has shed all of Tier 1: the mesh stops, head pose and the face count go on.
    worker.tier1.scheduler.scale = 0.0
    calls.clear()
    for second in range(12, 20):
        worker.laptop_frame(view, FRAME, T0 + second * 1000, tier0=True)
    assert calls == [] and worker.counters["tier0.mesh_shed"] == 8


def test_a_muted_or_absent_camera_feeds_no_looking_away(monkeypatch):
    worker = _worker()
    worker.tier1.baselines[S] = Baseline(0, 0, 4, 4, 20)
    view, counter = _laptop(worker)
    view.muted = lambda: True
    counter.pose = (-35.0, 0.0)
    for second in range(0, 60):
        worker.laptop_frame(view, FRAME, T0 + second * 1000, tier0=True)
    assert worker.counters["tier1.runs.head_pose"] == 0
    worker.in_exam = set()
    view.muted = lambda: False
    for second in range(60, 80):
        worker.laptop_frame(view, FRAME, T0 + second * 1000, tier0=True)
    assert worker.counters["tier1.runs.head_pose"] == 0, "not in the exam: nothing"


@needs_mesh
def test_end_to_end_on_drawn_frames_still_lips_with_speech_flag_and_a_talking_mouth_does_not():
    """Real models: Tier 0 face count rows, then the face mesh, then the lip check."""
    def run(frames):
        runtime = Tier1Runtime(Tier1Config(audit_rate=0.0))
        runtime.update({}, {S}, {S})
        timeline = runtime.timeline(S, "TR_mic")
        _speaking(timeline, T0, T0 + 20_000)
        track = TrackTier1(runtime, S, "TR_cam", "laptop:camera")
        counter = FaceCounter()
        out = []
        for k in range(16):
            frame = frames(k)
            _count, _score, rows = counter.detect(frame)
            out += track.tier0(frame, T0 + k * 1000, rows, authorized=True, interval_s=1.0)
        return out, runtime
    still, runtime = run(lambda k: face_frame())
    assert [(f.type, f.phase) for f in still] == [(SPEECH_NOT_CANDIDATE, "start")]
    assert runtime.counters["tier1.runs.mesh"] == 16
    talking, _ = run(lambda k: _open_mouth(face_frame(), 30) if k % 2 else face_frame())
    assert talking == []


def test_the_new_details_are_in_the_shared_fixture():
    from tests.test_ai_worker_details_contract_134 import _matches
    emitted = []
    monitor = LookingAwayMonitor(S, "TR_cam")
    monitor.baseline = _baseline_with_gaze()
    emitted += _excursions(monitor, 4, Pose(0, 0), (-25.0, 0.0))
    target = GlanceTargetMonitor(S, "TR_cam")
    target.baseline = Baseline(0, 0, 4, 4, 20)
    emitted += _glances(target, [(0, 22)] * TARGET_MIN, every_ms=45_000)
    timeline = SpeechTimeline("TR_mic")
    _speaking(timeline, T0, T0 + 12_000)
    emitted += _lips(LipSyncMonitor(S, "TR_cam"), timeline, T0, 8, 0.02)
    screens = ObjectMonitor(S, "TR_desk", "phone:camera")
    for i in range(3):
        emitted += screens.observe(summarize(T0 + i, [det(LAPTOP, 0.8, BIG), det(TV, 0.7, OTHER)], "phone:camera", (480, 640)))
    assert {f.type for f in emitted} == {LOOKING_AWAY_PATTERN, GLANCE_TARGET_PATTERN, SPEECH_NOT_CANDIDATE, EXTRA_SCREEN}
    for finding in emitted:
        assert _matches(finding.type, finding.details), (finding.type, finding.details)
