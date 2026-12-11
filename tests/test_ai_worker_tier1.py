"""Tier 1 AI worker detectors (#100): triggers and budget, objects, identity, head pose.

State machines are driven with injected detections; the real ONNX models (opencv_zoo, pinned
hashes) are only loaded and run when present under .local/models (skipped otherwise). The object
decoders are checked against a recorded fixture of raw network outputs (tests/fixtures/
objects_raw.npz: sparse NanoDet and YOLOX outputs for OpenCV's basketball2.png sample).
"""

from __future__ import annotations

import asyncio
import json
import math
import random
import re
from pathlib import Path

import cv2
import numpy as np
import pytest

from ai_worker.control import WorkerConfig
from ai_worker.findings import (BOOK_OR_PAPER, IDENTITY_MISMATCH, LOOKING_AWAY_PATTERN, PHONE_ON_DESK, SECOND_PERSON)
from ai_worker.headpose import (EXCURSION_MIN_MS, FACE_3D, PATTERN_MIN, Baseline, LookingAwayMonitor, Pose, camera_matrix,
                                head_pose)
from ai_worker.identity import (COSINE_THRESHOLD, IdentityMonitor, TemplateStore, cosine, embedding_hash, id_face_verdict,
                                normalise, split_id_faces, template)
from ai_worker.models import MODELS, find
from ai_worker.objects import (BOOK, CELL_PHONE, COCO_CLASSES, LAPTOP, PERSON, Counts, Detection, Letterbox, ObjectMonitor,
                               decode_nanodet, decode_yolox, letterbox, nms, select, summarize, unletterbox)
from ai_worker.service import AiWorker, LaptopView
from ai_worker.tier1 import Tier1Config, Tier1Runtime, Tier1Scheduler, TrackTier1

SESSION = "11111111-2222-4333-8444-555555555555"
OTHER = "22222222-2222-4333-8444-555555555555"
T0 = 1_700_000_000_000
FIXTURE = Path(__file__).parent / "fixtures" / "objects_raw.npz"
REASON = re.compile(r"^[a-z0-9_.:-]{1,64}$")


class Clock:
    def __init__(self, t: float = 1000.0) -> None:
        self.t = t

    def __call__(self) -> float:
        return self.t


# ---------------------------------------------------------------- triggers and budget


def test_triggers_episode_risk_audit_and_precheck():
    clock = Clock()
    scheduler = Tier1Scheduler(Tier1Config(risk_threshold=4.0, audit_rate=0.0))
    scheduler.update({SESSION: 3.9, OTHER: 4.0}, {SESSION, OTHER}, clock())
    assert scheduler.reasons(SESSION, clock()) == []
    assert scheduler.reasons(OTHER, clock()) == ["risk"]
    assert scheduler.reasons(SESSION, clock(), episode_open=True) == ["episode"]
    assert scheduler.reasons(SESSION, clock(), precheck=True) == ["precheck"]


def test_random_audit_picks_about_one_in_twenty_sessions_per_period_for_a_minute():
    sessions = {f"s{i}" for i in range(2000)}
    scheduler = Tier1Scheduler(Tier1Config(audit_rate=0.05, audit_period_s=300, audit_duration_s=60), random.Random(7))
    scheduler.update({}, sessions, 600.0)
    picked = set(scheduler.audits)
    assert 60 <= len(picked) <= 140, len(picked)
    some = next(iter(picked))
    assert scheduler.reasons(some, 659.0) == ["audit"]
    assert scheduler.reasons(some, 661.0) == [], "an audit lasts audit_duration_s"
    # The same period draws once; the next period draws again.
    scheduler.update({}, sessions, 700.0)
    assert set(scheduler.audits) <= picked
    scheduler.update({}, sessions, 905.0)
    assert set(scheduler.audits) and set(scheduler.audits) != picked
    # Sessions that left the exam are not audited.
    scheduler.update({}, set(), 906.0)
    assert scheduler.audits == {}


def test_budget_caps_frames_per_second_across_sessions_and_skips_instead_of_queueing():
    scheduler = Tier1Scheduler(Tier1Config(fps_budget=4.0, track_fps=10.0))
    admitted = 0
    for step in range(200):  # 10 s, 20 tracks asking 1 frame each every 50 ms
        now = step * 0.05
        for i in range(20):
            admitted += scheduler.admit(f"track{i}", now)
    assert 36 <= admitted <= 44, admitted  # ~4 fps for 10 s
    assert scheduler.skipped == 200 * 20 - admitted


def test_budget_is_shared_fairly_between_tracks():
    scheduler = Tier1Scheduler(Tier1Config(fps_budget=3.0, track_fps=10.0))
    served = {f"t{i}": 0 for i in range(3)}
    for step in range(600):  # 30 s; t0 asks 10x as often as the others
        now = step * 0.05
        for key in served:
            if key == "t0" or step % 10 == 0:
                served[key] += scheduler.admit(key, now)
    assert sum(served.values()) <= 92
    assert max(served.values()) - min(served.values()) <= 3, served


def test_a_lone_track_is_capped_at_its_own_rate():
    scheduler = Tier1Scheduler(Tier1Config(fps_budget=50.0, track_fps=2.0))
    admitted = sum(scheduler.admit("only", step * 0.01) for step in range(1000))  # 10 s
    assert 19 <= admitted <= 21


# ---------------------------------------------------------------- objects


def test_coco_class_mapping():
    assert len(COCO_CLASSES) == 80
    assert (PERSON, LAPTOP, CELL_PHONE, BOOK) == (0, 63, 67, 73)
    assert Detection(CELL_PHONE, 0.9, (0, 0, 1, 1)).label == "cell phone"


@pytest.mark.parametrize("shape,center", [((480, 640), True), ((720, 1280), False), ((640, 360), True), ((100, 100), False)])
def test_letterbox_keeps_aspect_and_maps_boxes_back(shape, center):
    frame = np.zeros((*shape, 3), np.uint8)
    canvas, lb = letterbox(frame, 416, center=center, pad=114)
    assert canvas.shape == (416, 416, 3)
    h, w = shape
    assert abs(lb.scale - min(416 / h, 416 / w)) < 1e-9
    box = np.array([[w * 0.1, h * 0.2, w * 0.6, h * 0.9]], np.float32)
    inside = box.copy()
    inside[:, [0, 2]] = inside[:, [0, 2]] * lb.scale + lb.left
    inside[:, [1, 3]] = inside[:, [1, 3]] * lb.scale + lb.top
    assert np.allclose(unletterbox(inside, lb, shape), box, atol=1e-3)
    if center:
        assert (lb.left == 0) or (lb.top == 0)
    else:
        assert lb.left == lb.top == 0


def test_unletterbox_clips_to_the_frame():
    out = unletterbox(np.array([[-10, -10, 1000, 1000]], np.float32), Letterbox(0.5, 8, 0), (100, 200))
    assert out.tolist() == [[0, 0, 200, 100]]


def test_nms_is_per_class_and_sorted_by_score():
    boxes = np.array([[0, 0, 100, 100], [5, 5, 100, 100], [0, 0, 100, 100], [300, 300, 350, 350]], np.float32)
    scores = np.array([0.6, 0.9, 0.8, 0.7], np.float32)
    classes = np.array([PERSON, PERSON, CELL_PHONE, PERSON])
    keep = nms(boxes, scores, classes)
    assert keep == [1, 2, 3], "the weaker overlapping person is suppressed; the phone in the same box is kept"
    assert nms(np.zeros((0, 4)), np.zeros(0), np.zeros(0)) == []


def _fixture():
    if not FIXTURE.exists():
        pytest.skip("fixture missing")
    return np.load(FIXTURE)


def test_nanodet_decoder_reproduces_the_recorded_detections():
    data = _fixture()
    outputs = []
    for level in range(3):
        n = int(data[f"nanodet_n{level}"][0])
        cls_map = np.zeros((1, n, 80), np.float32)
        reg_map = np.zeros((1, n, 32), np.float32)
        cls_map[0, data[f"nanodet_rows{level}"]] = data[f"nanodet_cls{level}"]
        reg_map[0, data[f"nanodet_rows{level}"]] = data[f"nanodet_reg{level}"]
        outputs += [cls_map, reg_map]
    random.Random(3).shuffle(outputs)  # OpenCV versions order the outputs differently
    scale, left, top = data["nanodet_lb"]
    shape = tuple(int(v) for v in data["shape"])
    boxes, scores, classes = decode_nanodet(outputs, 416)
    found = select(boxes, scores, classes, Letterbox(float(scale), int(left), int(top)), shape)
    expected = data["nanodet_expected"]
    assert [d.cls for d in found] == [int(c) for c in expected[:, 0]] == [PERSON, PERSON]
    assert np.allclose([d.score for d in found], expected[:, 1], atol=1e-4)
    assert np.allclose([d.box for d in found], expected[:, 2:], atol=0.5)


def test_yolox_decoder_reproduces_the_recorded_detections():
    data = _fixture()
    raw = np.zeros((1, int(data["yolox_n"][0]), 85), np.float32)
    raw[0, data["yolox_rows"]] = data["yolox_data"]
    scale, left, top = data["yolox_lb"]
    shape = tuple(int(v) for v in data["shape"])
    found = select(*decode_yolox(raw, 640), Letterbox(float(scale), int(left), int(top)), shape)
    expected = data["yolox_expected"]
    assert [d.cls for d in found] == [PERSON, PERSON]
    assert np.allclose([d.score for d in found], expected[:, 1], atol=1e-4)
    assert np.allclose([d.box for d in found], expected[:, 2:], atol=0.5)
    # Both models agree on where the two players are (letterbox handled the same way).
    assert np.allclose(data["nanodet_expected"][:, 2:], expected[:, 2:], atol=20)


def test_decoders_reject_unexpected_shapes():
    with pytest.raises(ValueError):
        decode_yolox(np.zeros((1, 100, 85), np.float32))
    with pytest.raises(ValueError):
        decode_nanodet([np.zeros((1, 100, 80), np.float32)])


def det(cls, score, box):
    return Detection(cls, score, box)


def test_summarize_counts_people_and_filters_webcam_phones():
    person = det(PERSON, 0.8, (200, 100, 440, 480))
    far_phone = det(CELL_PHONE, 0.9, (600, 20, 615, 40))  # tiny, behind the candidate: the companion phone
    held_phone = det(CELL_PHONE, 0.7, (380, 150, 460, 300))
    weak_phone = det(CELL_PHONE, 0.3, (380, 150, 460, 300))
    book = det(BOOK, 0.6, (50, 380, 200, 470))
    shape = (480, 640)
    webcam = summarize(T0, [person, far_phone, held_phone, book], "laptop:camera", shape)
    assert (webcam.persons, webcam.phone, webcam.book) == (1, 0.7, 0.6)
    assert summarize(T0, [person, far_phone], "laptop:camera", shape).phone == 0.0
    assert summarize(T0, [person, weak_phone], "phone:camera", shape).phone == 0.0
    # The phone camera does not see itself: any phone in its view counts.
    assert summarize(T0, [far_phone], "phone:camera", shape).phone == 0.9
    assert summarize(T0, [person, det(PERSON, 0.6, (0, 0, 100, 300)), det(PERSON, 0.4, (500, 0, 600, 300))], "phone:camera", shape).persons == 2


def counts(i, persons=1, phone=0.0, book=0.0):
    return Counts(T0 + i * 1000, persons, phone, book)


def test_second_person_needs_three_of_five_samples_and_closes_after_three_clean():
    monitor = ObjectMonitor(SESSION, "TR_cam", "phone:camera", version="0.1.0+nanodet-int8")
    out = []
    for i, persons in enumerate([2, 1, 2, 1, 1, 2, 1]):  # never 3 of the last 5
        out += monitor.observe(counts(i, persons))
    assert out == []
    out = []
    for i, persons in enumerate([2, 2, 1, 2], start=10):
        out += monitor.observe(counts(i, persons))
    [start] = out
    # The first hit still inside the 5-sample window (i=5) starts the episode.
    assert (start.type, start.phase, start.started_at) == (SECOND_PERSON, "start", T0 + 5_000)
    body = start.to_json()
    assert body["detector"] == {"name": "objects", "version": "0.1.0+nanodet-int8"}
    assert body["details"] == {"persons": 2}
    assert body["evidence"][0]["stream"] == "phone:camera"
    out = []
    for i, persons in enumerate([1, 1, 2, 1, 1, 1], start=14):
        out += monitor.observe(counts(i, persons))
    [end] = out
    assert end.phase == "end" and end.ended_at == T0 + 17_000 and end.episode_id == start.episode_id


def test_phone_and_book_episodes_are_independent_and_close_on_track_end():
    monitor = ObjectMonitor(SESSION, "TR_cam", "laptop:camera")
    out = []
    for i in range(3):
        out += monitor.observe(counts(i, phone=0.8, book=0.6 if i else 0.0))
    assert [f.type for f in out] == [PHONE_ON_DESK]
    assert 0 < out[0].confidence <= 0.8 + 1e-9
    out = monitor.observe(counts(3, book=0.6))
    assert [f.type for f in out] == [BOOK_OR_PAPER]
    closed = monitor.close(T0 + 10_000)
    assert sorted((f.type, f.phase) for f in closed) == [(BOOK_OR_PAPER, "end"), (PHONE_ON_DESK, "end")]
    assert not monitor.open


# ---------------------------------------------------------------- identity


def emb(seed):
    return normalise(np.random.default_rng(seed).normal(size=128))


def near(base, noise, seed):
    return normalise(base + noise * np.random.default_rng(seed).normal(size=128) / math.sqrt(128))


def test_id_face_verdict_passes_a_clear_match_and_never_fails():
    person = emb(1)
    live = [near(person, 0.3, s) for s in range(5)]
    ok = id_face_verdict(near(person, 0.3, 99), live)
    assert ok.verdict == "pass" and ok.similarity > COSINE_THRESHOLD + 0.05
    stranger = id_face_verdict(emb(2), live)
    assert stranger.verdict == "review" and "id_match_low" in stranger.reasons
    assert id_face_verdict(None, live).reasons == ["id_photo_not_found"]
    assert id_face_verdict(person, live[:1]).verdict == "review"
    for verdict in (ok, stranger):
        assert all(REASON.match(r) for r in verdict.reasons)
        assert len(verdict.reasons) <= 10
        # Only the similarity and a short hash: no embedding values.
        assert not any(len(r) > 40 for r in verdict.reasons)


def test_id_face_verdict_marginal_match_goes_to_review():
    a = emb(5)
    other = emb(6)
    other = normalise(other - (other @ a) * a)  # orthogonal to a
    b = normalise(a * 0.38 + other * math.sqrt(1 - 0.38 ** 2))  # cosine 0.38: above 0.363 but within the margin
    verdict = id_face_verdict(a, [b, b, b])
    assert abs(verdict.similarity - 0.38) < 1e-4
    assert verdict.verdict == "review" and verdict.reasons[0] == "id_match_marginal"


def test_embedding_hash_is_short_and_stable():
    e = emb(3)
    assert embedding_hash(e) == embedding_hash(e.copy()) and len(embedding_hash(e)) == 12
    assert embedding_hash(e) != embedding_hash(emb(4))


def row(x, y, w, h, score=0.9):
    return np.array([x, y, w, h] + [0.0] * 10 + [score], np.float32)


def test_split_id_faces_tells_the_card_photo_from_the_candidate():
    candidate, card = row(200, 100, 200, 240), row(450, 300, 50, 60)
    photos, live = split_id_faces([candidate, card], 480)
    assert [p[2] for p in photos] == [50] and [f[2] for f in live] == [200]
    assert split_id_faces([card], 480) == ([card], [])
    photos, live = split_id_faces([candidate], 480)
    assert photos == [] and len(live) == 1
    assert split_id_faces([], 480) == ([], [])


def test_identity_recheck_flags_on_the_first_miss_confirms_on_a_repeat_and_ends_on_a_match():
    # #118: one miss opens a review item (confirmed by a repeat), not three misses 10-20 min apart.
    monitor = IdentityMonitor(SESSION, "TR_cam", rng=random.Random(1), version="0.1.0+sface-2021dec")
    assert not monitor.due(T0)
    assert 30_000 <= monitor.next_at - T0 <= 90_000, "the first re-check comes soon after the exam starts (#119)"
    assert monitor.observe(T0 + 1, 0.9) == []
    assert monitor.observe(T0 + 5, None) == [] and monitor.next_at == T0 + 5 + 60_000, "no face: retried in a minute"
    [start] = monitor.observe(T0 + 6, 0.05)
    assert (start.type, start.phase, start.started_at) == (IDENTITY_MISMATCH, "start", T0 + 6)
    assert start.details == {"rechecks": 1, "confirmed": 0, "similarity": 0.05}
    [confirm] = monitor.observe(T0 + 7, 0.1)
    assert confirm.episode_id == start.episode_id and confirm.details["confirmed"] == 1
    assert monitor.observe(T0 + 8, 0.1) == []
    [end] = monitor.observe(T0 + 9, 0.7)
    assert end.phase == "end" and end.episode_id == start.episode_id


def test_templates_live_in_memory_and_are_dropped_when_the_session_ends():
    runtime = Tier1Runtime(Tier1Config(audit_rate=0.0))
    runtime.templates.enroll(SESSION, emb(1))
    runtime.templates.enroll(OTHER, emb(2))
    runtime.baselines[SESSION] = Baseline(0, 0, 5, 5, 9)
    runtime.update({}, {SESSION}, {SESSION})
    assert SESSION in runtime.templates and OTHER not in runtime.templates
    runtime.clear()
    assert len(runtime.templates) == 0 and runtime.baselines == {}
    assert template([]) is None
    t = template([emb(1), emb(1)])
    assert abs(float(np.linalg.norm(t)) - 1) < 1e-5 and cosine(t, emb(1)) > 0.999


# ---------------------------------------------------------------- head pose


def project(yaw_deg, pitch_deg, width=640, height=480, distance=600.0):
    """The generic face rotated by yaw (about y) then pitch (about x), projected by a pinhole camera."""
    yaw, pitch = math.radians(yaw_deg), math.radians(pitch_deg)
    ry = np.array([[math.cos(yaw), 0, math.sin(yaw)], [0, 1, 0], [-math.sin(yaw), 0, math.cos(yaw)]])
    rx = np.array([[1, 0, 0], [0, math.cos(pitch), -math.sin(pitch)], [0, math.sin(pitch), math.cos(pitch)]])
    rvec, _ = cv2.Rodrigues(ry @ rx)
    points, _ = cv2.projectPoints(FACE_3D, rvec, np.array([0.0, 0.0, distance]), camera_matrix(width, height), None)
    return points.reshape(5, 2)


@pytest.mark.parametrize("yaw,pitch", [(0, 0), (20, 0), (-25, 0), (0, 15), (0, -10), (15, 20), (-30, 10)])
def test_head_pose_recovers_known_rotations(yaw, pitch):
    pose = head_pose(project(yaw, pitch), 640, 480)
    assert pose is not None
    assert abs(pose.yaw - yaw) < 2.0 and abs(pose.pitch - pitch) < 2.0, pose


def test_head_pose_signs_turning_right_moves_the_nose_left_in_the_image():
    right = project(25, 0)
    assert right[2, 0] < project(0, 0)[2, 0], "candidate's right = image left"
    assert head_pose(right, 640, 480).yaw > 0
    assert head_pose(project(0, 20), 640, 480).pitch > 0, "looking down"


BASE = Baseline(yaw=2.0, pitch=-3.0, yaw_std=4.0, pitch_std=4.0, samples=30)


def test_baseline_from_calibration_poses_and_directions():
    rng = np.random.default_rng(0)
    poses = [Pose(float(y), float(p)) for y, p in zip(rng.normal(3, 6, 40), rng.normal(-2, 1, 40))]
    baseline = Baseline.from_poses(poses)
    assert abs(baseline.yaw - 3) < 2.5 and baseline.pitch_std == 4.0, "std is floored"
    assert Baseline.from_poses(poses[:3]) is None
    assert BASE.direction(Pose(2, -3)) is None
    assert BASE.direction(Pose(20, -3)) == "right"
    assert BASE.direction(Pose(-15, -3)) == "left"
    assert BASE.direction(Pose(2, 15)) == "down"
    assert BASE.direction(Pose(2, -20)) is None, "looking up is not flagged"


def glance(monitor, start, direction, seconds, step_ms=500):
    """Feed samples: away for `seconds`, then back. Returns findings."""
    away = {"right": Pose(30, -3), "left": Pose(-30, -3), "down": Pose(2, 25)}[direction]
    out = []
    t = start
    while t < start + seconds * 1000:
        out += monitor.observe(t, away)
        t += step_ms
    out += monitor.observe(t, Pose(2, -3))
    return out, t


def test_four_long_glances_the_same_way_within_two_minutes_make_one_pattern():
    monitor = LookingAwayMonitor(SESSION, "TR_cam", version="0.1.0+yunet-2023mar-pnp")
    monitor.baseline = BASE
    out, t = [], T0
    for _ in range(PATTERN_MIN):
        found, t = glance(monitor, t, "down", 2)
        out += found
        for _ in range(10):  # 5 s looking at the screen
            t += 500
            out += monitor.observe(t, Pose(2, -3))
    [flag] = out
    assert (flag.type, flag.phase) == (LOOKING_AWAY_PATTERN, "instant")
    assert flag.details["direction"] == "down" and flag.details["excursions"] == PATTERN_MIN
    assert flag.started_at == T0 and flag.ended_at > flag.started_at
    body = flag.to_json()
    assert body["detector"]["name"] == "head_pose" and body["details"]["direction"] == "down"
    # The excursions were used: three more do not report again.
    more = []
    for _ in range(3):
        found, t = glance(monitor, t + 3000, "down", 2)
        more += found
    assert more == []


def test_single_and_short_glances_or_mixed_directions_never_flag():
    monitor = LookingAwayMonitor(SESSION)
    monitor.baseline = BASE
    out, t = [], T0
    for _ in range(12):  # many short (1 s) glances
        found, t = glance(monitor, t + 2000, "left", 1)
        out += found
    for direction in ("left", "right", "down", "left", "right", "down"):  # long, but never 4 the same way
        found, t = glance(monitor, t + 2000, direction, 2)
        out += found
    assert out == []
    assert EXCURSION_MIN_MS == 1500


def test_glances_spread_over_more_than_two_minutes_do_not_flag_and_no_baseline_means_no_flag():
    monitor = LookingAwayMonitor(SESSION)
    monitor.baseline = BASE
    out, t = [], T0
    for _ in range(6):
        found, t = glance(monitor, t + 45_000, "right", 2)
        out += found
    assert out == []
    blind = LookingAwayMonitor(SESSION)
    out, t = [], T0
    for _ in range(6):
        found, t = glance(blind, t + 2000, "right", 2)
        out += found
    assert out == []


def test_a_sampling_gap_or_lost_face_does_not_count_as_an_excursion():
    monitor = LookingAwayMonitor(SESSION)
    monitor.baseline = BASE
    out = []
    for i in range(6):
        t = T0 + i * 20_000
        out += monitor.observe(t, Pose(30, -3))
        out += monitor.observe(t + 5_000, Pose(30, -3))  # 5 s gap: length unknown
        out += monitor.observe(t + 5_500, Pose(2, -3))
        out += monitor.observe(t + 6_000, Pose(30, -3))
        out += monitor.observe(t + 8_000, None)  # face lost mid-excursion
    assert out == []


# ---------------------------------------------------------------- track wiring (injected detectors)


class FakeDetector:
    version = "0.1.0+fake"

    def __init__(self, detections):
        self.detections = detections
        self.calls = 0

    def detect(self, frame):
        self.calls += 1
        return self.detections


class FakeAnalyzer:
    version = "0.1.0+sface-2021dec"
    pose_version = "0.1.0+yunet-2023mar-pnp"
    can_embed = True

    def __init__(self, faces, embedding):
        self._faces = faces
        self.embedding = embedding

    def faces(self, frame):
        return list(self._faces)

    def embed(self, frame, face_row):
        return self.embedding


def track(runtime, stream="phone:camera", detections=(), analyzer=None):
    t = TrackTier1(runtime, SESSION, "TR_cam", stream)
    t._loaded = {"objects", "faces"}
    t._detector = FakeDetector(list(detections))
    t.objects = ObjectMonitor(SESSION, "TR_cam", stream, t._detector.version)
    t._analyzer = analyzer
    return t


FRAME = np.zeros((480, 640, 3), np.uint8)
TWO = [det(PERSON, 0.9, (0, 0, 200, 400)), det(PERSON, 0.8, (300, 0, 500, 400))]


def test_tier1_runs_only_while_triggered_and_closes_its_episodes_when_the_trigger_ends():
    clock = Clock()
    # No routine desk-view pass here (tested in test_ai_worker_parity_detectors.py): trigger-only behaviour.
    runtime = Tier1Runtime(Tier1Config(audit_rate=0.0, fps_budget=100, track_fps=100, desk_objects_s=0), clock=clock)
    t = track(runtime, detections=TWO)
    out = []
    for i in range(5):
        clock.t += 1
        out += t.frame(FRAME, T0 + i * 1000, authorized=True, steps=set())[0]
    assert out == [] and t._detector.calls == 0, "no trigger: Tier 1 never runs"
    runtime.update({SESSION: 6.0}, {SESSION}, {SESSION})  # risk above the threshold
    for i in range(5, 9):
        clock.t += 1
        out += t.frame(FRAME, T0 + i * 1000, authorized=True, steps=set())[0]
    assert [(f.type, f.phase) for f in out] == [(SECOND_PERSON, "start")]
    assert runtime.counters["tier1.runs.objects"] == 4 and runtime.counters["tier1.trigger.risk"] == 4
    runtime.note(out)
    assert runtime.reasons(SESSION) == ["episode", "risk"]
    runtime.update({SESSION: 0.0}, {SESSION}, {SESSION})
    runtime.open_episodes.clear()
    clock.t += 1
    closed, _ = t.frame(FRAME, T0 + 10_000, authorized=True, steps=set())
    assert [(f.type, f.phase) for f in closed] == [(SECOND_PERSON, "end")]
    # Not in the exam: nothing runs whatever the risk.
    runtime.update({SESSION: 9.0}, set(), {SESSION})
    calls = t._detector.calls
    t.frame(FRAME, T0 + 11_000, authorized=False, steps=set())
    assert t._detector.calls == calls


def test_tier1_skips_frames_over_budget():
    clock = Clock()
    runtime = Tier1Runtime(Tier1Config(audit_rate=0.0, fps_budget=1.0, track_fps=10), clock=clock)
    runtime.update({SESSION: 9.0}, {SESSION}, {SESSION})
    t = track(runtime, detections=[])
    for i in range(10):
        clock.t += 0.1
        t.frame(FRAME, T0 + i * 100, authorized=True, steps=set())
    assert t._detector.calls == 1 and runtime.counters["tier1.skipped"] == 9


def test_id_face_window_collects_selfies_without_counting_the_card_and_enrolls_a_template(monkeypatch):
    clock = Clock()
    runtime = Tier1Runtime(Tier1Config(audit_rate=0.0, fps_budget=100, track_fps=100), clock=clock)
    person = emb(11)
    analyzer = FakeAnalyzer([row(200, 100, 200, 240), row(450, 300, 50, 60)], person)
    t = track(runtime, "laptop:camera", analyzer=analyzer)
    held = FRAME.copy()
    cv2.rectangle(held, (420, 280), (560, 370), (235, 235, 235), -1)  # the ID card around its printed photo
    for i in range(6):
        clock.t += 1
        out, live = t.frame(held, T0 + i * 500, authorized=False, steps={"id_face"})
        assert out == [] and live == 1, "the ID card's photo is not a second face"
    assert t._detector.calls == 0, "no object detection before the exam"
    runtime._still_analyzer = FakeAnalyzer([row(200, 100, 200, 240), row(450, 300, 50, 60)], near(person, 0.3, 5))
    ok, buffer = cv2.imencode(".jpg", np.full((480, 640, 3), 128, np.uint8))
    verdict = runtime.id_face(SESSION, T0, T0 + 3000, buffer.tobytes())
    assert verdict.verdict == "pass", verdict
    assert SESSION in runtime.templates and runtime.selfies == {}
    # During the exam the template drives re-checks; a different face opens a mismatch, a repeat confirms it.
    runtime.update({}, {SESSION}, {SESSION})
    analyzer.embedding = emb(12)
    findings = []
    at = T0 + 10_000
    for _ in range(3):
        t.identity.next_at = at
        clock.t += 1
        findings += t.frame(FRAME, at, authorized=True, steps=set())[0]
        at += 700_000
    assert [(f.type, f.phase) for f in findings] == [(IDENTITY_MISMATCH, "start")] * 2
    assert len({f.episode_id for f in findings}) == 1 and findings[1].details["confirmed"] == 1
    assert runtime.counters["tier1.runs.identity"] >= 3


def test_gaze_calibration_window_gives_the_session_a_baseline():
    clock = Clock()
    runtime = Tier1Runtime(Tier1Config(audit_rate=0.0, fps_budget=100, track_fps=100), clock=clock)
    rows = []
    for yaw, pitch in [(-10, -5), (0, -5), (10, -5), (-10, 0), (0, 0), (10, 0), (-10, 5), (0, 5), (10, 5)]:
        points = project(yaw, pitch)
        rows.append(np.array([200, 100, 200, 240, *points.reshape(-1), 0.95], np.float32))
    analyzer = FakeAnalyzer([], emb(1))
    t = track(runtime, "laptop:camera", analyzer=analyzer)
    for i, r in enumerate(rows):
        analyzer._faces = [r]
        clock.t += 1
        t.frame(FRAME, T0 + i * 1000, authorized=False, steps={"gaze_calibration"})
    baseline = runtime.calibrate(SESSION, T0, T0 + 9000)
    assert baseline is not None and abs(baseline.yaw) < 2 and abs(baseline.pitch) < 2
    assert 5 <= baseline.yaw_std <= 10


# ---------------------------------------------------------------- worker: id_face verdict merge


class FakeControl:
    def __init__(self, still=None):
        self.verdicts = []
        self.still = still

    def post_findings(self, findings):
        return {"results": []}

    def check_still(self, session_id, step):
        return self.still

    def post_check_result(self, session_id, step, verdict, reasons, detector_version, *, attempt, started_at):
        self.verdicts.append((step, verdict, reasons))
        return {"state": "x"}


def _worker_with_id_face(monkeypatch, faces_per_sample, identity):
    control = FakeControl(still=b"jpeg")
    worker = AiWorker(WorkerConfig(api="http://cp", token="t", exam_id="e"), control=control)
    monkeypatch.setattr(worker.tier1, "id_face", lambda *args: identity)
    now = {"t": T0}
    monkeypatch.setattr("ai_worker.service.now_ms", lambda: now["t"])
    state = {"status": "OPEN", "server_time": T0, "sessions": [{"session_id": SESSION, "in_exam": False,
             "checks": [{"step": "id_face", "state": "in_progress", "attempt": 1, "started_at": T0, "ended_at": None}]}]}
    worker.apply_state(state)
    for i, faces in enumerate(faces_per_sample):
        worker.prechecks.record(SESSION, "laptop:camera", __import__("ai_worker.prechecks", fromlist=["Observation"]).Observation(T0 + 100 + i * 250, faces))
    now["t"] = T0 + 10_000
    state["server_time"] = now["t"]
    state["sessions"][0]["checks"][0].update(state="submitted", ended_at=T0 + 5_000)
    worker.apply_state(state)
    asyncio.run(worker.post_checks())
    return control.verdicts


def test_identity_can_turn_a_pass_into_review_but_never_into_fail(monkeypatch):
    from ai_worker.identity import IdVerdict
    low = IdVerdict("review", ["id_match_low", "id_match:0.100", "id_emb:0123456789ab"], 0.1)
    [(step, verdict, reasons)] = _worker_with_id_face(monkeypatch, [1] * 6, low)
    assert (step, verdict) == ("id_face", "review") and reasons[:2] == ["one_face", "id_match_low"]
    ok = IdVerdict("pass", ["id_match_ok", "id_match:0.700"], 0.7)
    assert _worker_with_id_face(monkeypatch, [1] * 6, ok)[0][1] == "pass"
    # Tier 0 failures stay failures; identity only adds reasons.
    assert _worker_with_id_face(monkeypatch, [0] * 6, ok)[0][1] == "fail"
    # Models missing: Tier 0's verdict with a note that the photo was not compared.
    [(_, verdict, reasons)] = _worker_with_id_face(monkeypatch, [1] * 6, None)
    assert verdict == "pass" and reasons[-1] == "identity_unchecked"


def test_findings_carry_model_version_and_details_within_the_server_schema():
    monitor = ObjectMonitor(SESSION, "TR_cam", "phone:camera", version="0.1.0+nanodet-int8")
    [start] = [f for i in range(3) for f in monitor.observe(counts(i, phone=0.9))]
    body = json.loads(json.dumps(start.to_json()))
    assert re.match(r"^[A-Za-z0-9_.+-]{1,40}$", body["detector"]["version"])
    assert all(re.match(r"^[a-z_]{1,32}$", k) for k in body["details"])


def test_tier1_can_be_switched_off():
    worker = AiWorker(WorkerConfig(api="http://cp", token="t", exam_id="e", tier1=False), control=FakeControl())
    assert worker.tier1 is None
    view = LaptopView(SESSION, "TR_cam", __import__("ai_worker.faces", fromlist=["FacePresenceMonitor"]).FacePresenceMonitor(SESSION),
                      type("C", (), {"backend": "fake", "count": lambda self, frame: (1, 0.9)})())
    assert worker.laptop_frame(view, FRAME, T0) == []


# ---------------------------------------------------------------- real models (skipped when absent)


def _need(name):
    if find(name) is None:
        pytest.skip(f"{MODELS[name].file} not present under .local/models")


def test_real_object_detectors_load_and_run_on_a_synthetic_frame():
    from ai_worker.objects import ObjectDetector
    frame = np.full((480, 640, 3), 120, np.uint8)
    cv2.rectangle(frame, (250, 150), (330, 300), (20, 20, 20), -1)
    for kind in ("nanodet", "yolox"):
        _need(kind)
        detector = ObjectDetector(kind)
        outputs, lb = detector.raw(frame)
        assert outputs and lb.scale > 0
        found = detector.decode(outputs, lb, frame.shape[:2])
        assert all(d.cls in (PERSON, LAPTOP, CELL_PHONE, BOOK) for d in found)
        assert all(0 <= d.box[0] <= d.box[2] <= 640 and 0 <= d.box[1] <= d.box[3] <= 480 for d in found)
        assert detector.version.endswith(MODELS[kind].tag)


def test_real_sface_returns_128_d_features_and_a_face_matches_itself():
    _need("yunet")
    _need("sface")
    from ai_worker.identity import FaceAnalyzer
    from tests.synthetic_face import face_frame
    analyzer = FaceAnalyzer()
    frame = face_frame()
    faces = analyzer.faces(frame)
    assert len(faces) == 1 and len(faces[0]) == 15
    feature = analyzer.embed(frame, faces[0])
    assert feature.shape == (128,) and abs(float(np.linalg.norm(feature)) - 1) < 1e-4
    assert cosine(feature, analyzer.embed(frame.copy(), faces[0])) > 0.99
    pose = head_pose([(faces[0][4 + 2 * i], faces[0][5 + 2 * i]) for i in range(5)], 640, 480)
    assert pose is not None and abs(pose.yaw) < 20


def test_a_tampered_model_file_is_refused(tmp_path):
    (tmp_path / MODELS["nanodet"].file).write_bytes(b"not the model")
    from ai_worker import models
    assert models.find("nanodet", str(tmp_path)) in (None, find("nanodet")), "falls back to the verified copy or nothing"
    assert models.find("nanodet", str(tmp_path)) != tmp_path / MODELS["nanodet"].file



def test_tier1_models_are_loaded_once_and_shared_by_every_track(monkeypatch):
    """Load-test finding: each triggered track loaded its own NanoDet, YuNet and SFace nets (about
    80 MB per track), so a worker process watching ~25 candidates grew past 3-4 GB and was killed by
    the kernel on an 8 GB host. One instance per worker now serves every track, calls serialized."""
    import threading
    import ai_worker.tier1 as tier1
    loads = {"objects": 0, "faces": 0}

    class CountingDetector(FakeDetector):
        def __init__(self, *_args, **_kwargs):
            loads["objects"] += 1
            super().__init__([])

    class CountingAnalyzer(FakeAnalyzer):
        def __init__(self, *_args, **_kwargs):
            loads["faces"] += 1
            super().__init__([], emb(1))

    monkeypatch.setattr(tier1, "ObjectDetector", CountingDetector)
    monkeypatch.setattr(tier1, "FaceAnalyzer", CountingAnalyzer)
    runtime = Tier1Runtime(Tier1Config(audit_rate=0.0), clock=Clock())
    tracks = [TrackTier1(runtime, f"{SESSION[:-2]}{i:02d}", f"TR_{i}", "laptop:camera") for i in range(20)]
    models = [t._models() for t in tracks]
    assert loads == {"objects": 1, "faces": 1}
    assert len({id(d) for d, _ in models}) == 1 and len({id(a) for _, a in models}) == 1
    detector, analyzer = models[0]
    assert analyzer.version == CountingAnalyzer.version and analyzer.can_embed is True

    # Calls through the shared instance never overlap (OpenCV nets are not re-entrant).
    inside, overlap = [0], [False]

    def slow(_frame):
        inside[0] += 1
        overlap[0] |= inside[0] > 1
        threading.Event().wait(0.002)
        inside[0] -= 1
        return []
    detector._target.detect = slow
    workers = [threading.Thread(target=lambda: [detector.detect(FRAME) for _ in range(10)]) for _ in range(4)]
    for w in workers:
        w.start()
    for w in workers:
        w.join()
    assert not overlap[0]
