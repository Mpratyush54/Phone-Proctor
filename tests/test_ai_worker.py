"""Unit tests for the server-side AI worker's Tier 0 detectors (ai_worker/).

The state machines are driven with injected detector outputs; the QR reader, view comparator
and voice activity detector run on generated images and audio.
"""
import asyncio

import numpy as np
import pytest

cv2 = pytest.importorskip("cv2")

from collections import Counter

from ai_worker.baselines import BaselineSync
from ai_worker.control import ControlError, Outbox
from ai_worker.faces import FaceCounter, FacePresenceMonitor, find_model
from ai_worker.findings import Finding
from ai_worker.placement import SUSTAIN_MS, PlacementMonitor, ViewComparator
from ai_worker.screen_code import MISSING_AFTER_MS, Check, QrReader, ScreenCodeMonitor, parse_payload
from ai_worker.service import AiWorker, Pacer, PhoneView, parse_identity
from ai_worker.vad import SpeechMonitor, VoiceActivity

SESSION = "0b4c1c3e-6a0e-4d43-9a43-1f3c7d0f8b11"
T0 = 1_800_000_000_000


def kinds(findings):
    return [(f.type, f.phase) for f in findings]


# ---------------------------------------------------------------- faces


def test_face_absent_opens_after_5_of_8_and_closes_with_real_duration():
    monitor = FacePresenceMonitor(SESSION, "TR_cam")
    out = []
    counts = [1, 1, 0, 1, 0, 0, 0, 0, 0, 0, 1, 0, 1, 1, 1, 1]
    for i, faces in enumerate(counts):
        out += monitor.observe(T0 + i * 1000, faces)
    starts = [f for f in out if f.phase == "start"]
    ends = [f for f in out if f.phase == "end"]
    assert kinds(out) == [("FACE_ABSENT", "start"), ("FACE_ABSENT", "end")]
    # 5 zeros in the last 8 first happens at index 6; the episode starts at the first zero in that window.
    assert starts[0].started_at == T0 + 2000
    assert 0 < starts[0].confidence <= 1
    # Three faces in a row close it; the end is the first of them.
    assert ends[0].ended_at == T0 + 12_000
    assert ends[0].episode_id == starts[0].episode_id
    assert ends[0].ended_at - ends[0].started_at == 10_000
    assert ends[0].evidence[0].track_sid == "TR_cam"
    body = ends[0].to_json()
    assert body["phase"] == "end" and body["ended_at"] == T0 + 12_000 and body["evidence"][0]["stream"] == "laptop:camera"


def test_single_dropouts_do_not_flag_face_absent():
    monitor = FacePresenceMonitor(SESSION)
    out = []
    for i, faces in enumerate([1, 0, 1, 0, 1, 1, 0, 1, 1, 0, 1, 1] * 3):
        out += monitor.observe(T0 + i * 1000, faces)
    assert out == []


def test_multiple_faces_opens_after_3_of_5_and_closes():
    monitor = FacePresenceMonitor(SESSION)
    out = []
    for i, faces in enumerate([1, 2, 1, 2, 2, 2, 1, 1, 1, 1]):
        out += monitor.observe(T0 + i * 1000, faces, 0.9)
    assert kinds(out) == [("MULTIPLE_FACES", "start"), ("MULTIPLE_FACES", "end")]
    assert out[0].started_at == T0 + 1000
    assert out[1].ended_at == T0 + 6000
    assert 0.5 < out[0].confidence <= 0.9


def test_closing_a_track_ends_open_episodes():
    monitor = FacePresenceMonitor(SESSION)
    for i in range(8):
        monitor.observe(T0 + i * 1000, 0)
    closed = monitor.close(T0 + 9000)
    assert kinds(closed) == [("FACE_ABSENT", "end")]
    assert closed[0].ended_at == T0 + 9000
    assert monitor.close(T0 + 10_000) == []


def test_face_counter_sees_no_face_in_an_empty_frame():
    counter = FaceCounter()
    assert counter.backend == ("yunet" if find_model() else "haar")
    faces, _score = counter.count(np.full((480, 640, 3), 128, np.uint8))
    assert faces == 0


# ---------------------------------------------------------------- screen code


def qr_scene(payload: str, size=(480, 640), module_px=4, angle=8.0) -> np.ndarray:
    """The QR badge as a phone 1-1.5 m away might see it: small, slightly rotated, noisy desk around it."""
    qr = cv2.QRCodeEncoder.create().encode(payload)
    qr = cv2.resize(qr, None, fx=module_px, fy=module_px, interpolation=cv2.INTER_NEAREST)
    qr = cv2.copyMakeBorder(qr, 4 * module_px, 4 * module_px, 4 * module_px, 4 * module_px, cv2.BORDER_CONSTANT, value=255)
    rng = np.random.default_rng(7)
    scene = rng.integers(60, 120, size, dtype=np.uint8)
    y, x = 150, 300
    scene[y:y + qr.shape[0], x:x + qr.shape[1]] = qr
    rot = cv2.getRotationMatrix2D((x + qr.shape[1] / 2, y + qr.shape[0] / 2), angle, 1.0)
    scene = cv2.warpAffine(scene, rot, (size[1], size[0]), borderValue=90)
    return cv2.cvtColor(scene, cv2.COLOR_GRAY2BGR)


def test_qr_reader_decodes_the_screen_code_payload():
    reader = QrReader()
    assert reader.read(qr_scene("PPSC1:ABC234")) == "ABC234"
    assert reader.read(qr_scene("https://example.com/not-ours")) is None
    assert reader.read(np.full((240, 320, 3), 100, np.uint8)) is None


def test_payload_parsing_rejects_foreign_and_malformed_codes():
    assert parse_payload("PPSC1:abc234") == "ABC234"
    assert parse_payload("PPSC1:ABC23") is None
    assert parse_payload("PPSC1:ABC0I1") is None  # 0, I and 1 are not in the alphabet
    assert parse_payload("PPSC2:ABC234") is None
    assert parse_payload(None) is None


def test_screen_code_missing_after_45_s_without_a_valid_code_then_ends_on_a_valid_one():
    monitor = ScreenCodeMonitor(SESSION, "TR_phone")
    out = monitor.observe(T0, "ABC234", Check(True))
    assert out == []
    for t in range(1, 45):
        assert monitor.observe(T0 + t * 1000, None, None) == []
    out = monitor.observe(T0 + 45_000, None, None)
    assert kinds(out) == [("SCREEN_CODE_MISSING", "start")]
    assert out[0].started_at == T0, "the episode starts when the last valid code was seen"
    out = monitor.observe(T0 + 70_000, "DEF567", Check(True))
    assert kinds(out) == [("SCREEN_CODE_MISSING", "end")]
    assert out[0].ended_at - out[0].started_at == 70_000


def test_screen_code_missing_counts_from_when_the_phone_track_went_live():
    monitor = ScreenCodeMonitor(SESSION)
    monitor.track_live(T0)
    assert monitor.observe(T0 + MISSING_AFTER_MS - 1, None, None) == []
    assert kinds(monitor.observe(T0 + MISSING_AFTER_MS, None, None)) == [("SCREEN_CODE_MISSING", "start")]


def test_screen_code_mismatch_on_repeated_wrong_codes_with_higher_confidence_for_replays():
    monitor = ScreenCodeMonitor(SESSION)
    monitor.observe(T0, "ABC234", Check(True))
    assert monitor.observe(T0 + 1000, "ZZZZZZ", Check(False)) == [], "one misread is not enough"
    out = monitor.observe(T0 + 2000, "ZZZZZZ", Check(False, stale=True))
    assert kinds(out) == [("SCREEN_CODE_MISMATCH", "start")]
    assert out[0].started_at == T0 + 1000
    assert out[0].confidence == pytest.approx(0.95)
    out = monitor.observe(T0 + 5000, "ABC234", Check(True))
    assert kinds(out) == [("SCREEN_CODE_MISMATCH", "end")]
    # A mismatch also ends after a quiet period without wrong codes.
    monitor.observe(T0 + 6000, "QQQQQQ", Check(False))
    monitor.observe(T0 + 7000, "QQQQQQ", Check(False))
    assert kinds(monitor.observe(T0 + 30_000, None, None)) == [("SCREEN_CODE_MISMATCH", "end")]


def test_phone_sample_reads_qr_checks_with_the_server_and_flags_a_wrong_code():
    class FakeControl:
        def __init__(self):
            self.calls = []
            self.post_findings = lambda batch: {}

        def check_code(self, session_id, code, observed_at):
            self.calls.append(code)
            return {"valid": code == "ABC234", "stale": False}

    control = FakeControl()
    worker = AiWorker.__new__(AiWorker)
    worker.control = control
    worker.placements = {}
    worker.placement_refs = {}
    worker.counters = Counter()
    worker.baselines = BaselineSync(control, worker.counters)
    view = PhoneView(SESSION, "TR_phone", ScreenCodeMonitor(SESSION, "TR_phone"), PlacementMonitor(SESSION, "TR_phone"))
    good, bad = qr_scene("PPSC1:ABC234"), qr_scene("PPSC1:WXYZ23")
    out = []
    for i in range(3):
        # Past the 2 s skew at the window start (#118): within it a valid code may be last window's.
        out += worker.phone_sample(view, good, T0 + 2_000 + i * 1000)
    assert control.calls == ["ABC234"], "checks are cached within a screen-code window"
    for i in range(3, 6):
        out += worker.phone_sample(view, bad, T0 + i * 1000)
    assert ("SCREEN_CODE_MISMATCH", "start") in kinds(out)
    assert all(f.session_id == SESSION for f in out)


# ---------------------------------------------------------------- placement


def textured(seed=1, size=(240, 320)):
    rng = np.random.default_rng(seed)
    image = cv2.resize(rng.integers(0, 255, (size[0] // 8, size[1] // 8), dtype=np.uint8), (size[1], size[0]), interpolation=cv2.INTER_NEAREST)
    for i in range(12):
        cv2.circle(image, (int(rng.integers(20, size[1] - 20)), int(rng.integers(20, size[0] - 20))), int(rng.integers(5, 25)), int(rng.integers(0, 255)), -1)
    return cv2.cvtColor(image, cv2.COLOR_GRAY2BGR)


def test_view_comparator_tolerates_noise_and_light_but_sees_a_moved_phone():
    scene = textured()
    comparator = ViewComparator()
    comparator.set_reference(scene)
    rng = np.random.default_rng(3)
    noisy = np.clip(scene.astype(np.int16) + rng.integers(-12, 12, scene.shape), 0, 255).astype(np.uint8)
    assert comparator.changed(noisy)[0] is False
    brighter = cv2.convertScaleAbs(scene, alpha=1.1, beta=15)
    assert comparator.changed(brighter)[0] is False
    moved = cv2.warpAffine(scene, np.float32([[1, 0, 70], [0, 1, 40]]), (scene.shape[1], scene.shape[0]))
    changed, confidence = comparator.changed(moved)
    assert changed is True and confidence > 0.5
    assert comparator.changed(textured(seed=9))[0] is True


def test_view_comparator_falls_back_to_structural_similarity_on_plain_scenes():
    plain = np.full((240, 320, 3), 120, np.uint8)
    cv2.rectangle(plain, (40, 40), (280, 200), (180, 180, 180), -1)
    comparator = ViewComparator()
    comparator.set_reference(plain)
    assert comparator.changed(plain.copy())[0] is False
    other = np.full((240, 320, 3), 120, np.uint8)
    cv2.circle(other, (60, 60), 50, (250, 250, 250), -1)
    assert comparator.changed(other)[0] is True


def test_a_rotating_screen_code_is_not_a_placement_change():
    reader = QrReader()
    comparator = ViewComparator()
    desk = textured(seed=4, size=(480, 640))

    def with_badge(payload):
        qr = cv2.resize(cv2.QRCodeEncoder.create().encode(payload), None, fx=4, fy=4, interpolation=cv2.INTER_NEAREST)
        qr = cv2.copyMakeBorder(qr, 16, 16, 16, 16, cv2.BORDER_CONSTANT, value=255)
        scene = desk.copy()
        scene[300:300 + qr.shape[0], 480:480 + qr.shape[1]] = cv2.cvtColor(qr, cv2.COLOR_GRAY2BGR)
        return scene

    first, second = with_badge("PPSC1:ABC234"), with_badge("PPSC1:WXYZ23")
    assert reader.read(first) == "ABC234"
    comparator.set_reference(first, reader.badge)
    assert reader.read(second) == "WXYZ23"
    assert comparator.changed(second, reader.badge)[0] is False
    moved = cv2.warpAffine(second, np.float32([[1, 0, -90], [0, 1, -50]]), (second.shape[1], second.shape[0]))
    assert comparator.changed(moved, reader.badge)[0] is True


def test_phone_view_changed_needs_10_s_of_change_and_rebaselines_after_acceptance():
    monitor = PlacementMonitor(SESSION, "TR_phone")
    out = []
    for i in range(5):
        out += monitor.observe(T0 + i * 1000, True)
    out += monitor.observe(T0 + 5000, False)  # a hand passing by resets nothing yet...
    out += monitor.observe(T0 + 6000, True)
    assert out == []
    for i in range(7, 7 + SUSTAIN_MS // 1000 + 1):
        out += monitor.observe(T0 + i * 1000, True, 0.9)
    assert kinds(out) == [("PHONE_VIEW_CHANGED", "start")]
    assert out[0].started_at == T0
    for i in range(20, 23):
        out += monitor.observe(T0 + i * 1000, False)
    assert kinds(out)[-1] == ("PHONE_VIEW_CHANGED", "end")
    assert out[-1].ended_at == T0 + 20_000
    for i in range(30, 42):
        monitor.observe(T0 + i * 1000, True)
    closed = monitor.rebaseline(T0 + 42_000)
    assert kinds(closed) == [("PHONE_VIEW_CHANGED", "end")]
    assert monitor.needs_reference and monitor.baseline_at == T0 + 42_000


# ---------------------------------------------------------------- voice activity


def speechlike(seconds: float, rate=16_000, f0=160.0, amplitude=0.2):
    t = np.arange(int(seconds * rate)) / rate
    voice = sum(np.sin(2 * np.pi * f0 * k * t) / k for k in range(1, 12))
    envelope = 0.6 + 0.4 * np.sin(2 * np.pi * 4 * t)  # syllables
    return (amplitude * voice * envelope / 2).astype(np.float32)


def feed(monitor, audio, start, chunk_ms=10, rate=16_000):
    out = []
    step = rate * chunk_ms // 1000
    for i in range(0, len(audio), step):
        out += monitor.feed(start + i * 1000 // rate, (audio[i:i + step] * 32767).astype(np.int16))
    return out


def test_vad_segments_speech_with_start_and_end_times():
    rate = 16_000
    rng = np.random.default_rng(5)
    quiet = lambda s: (rng.normal(0, 0.0005, int(s * rate))).astype(np.float32)
    audio = np.concatenate([quiet(2.0), speechlike(2.0), quiet(2.0)])
    monitor = SpeechMonitor(SESSION, rate, "TR_mic")
    out = feed(monitor, audio, T0)
    assert kinds(out) == [("SPEECH_DETECTED", "start"), ("SPEECH_DETECTED", "end")]
    assert abs(out[0].started_at - (T0 + 2000)) <= 100
    assert abs(out[1].ended_at - (T0 + 4000)) <= 100
    assert out[1].evidence[0].stream == "laptop:microphone"


def test_vad_ignores_silence_and_broadband_noise():
    rate = 16_000
    rng = np.random.default_rng(6)
    monitor = SpeechMonitor(SESSION, rate)
    assert feed(monitor, np.zeros(rate * 3, np.float32), T0) == []
    noise = rng.uniform(-0.3, 0.3, rate * 3).astype(np.float32)
    assert feed(monitor, noise, T0 + 3000) == []
    vad = VoiceActivity()
    vad.is_speech(speechlike(0.03))
    assert vad.candidate is True, "a voiced frame (speech also needs its level to vary over time, #119)"


# ---------------------------------------------------------------- plumbing


def test_identities_map_to_sessions_and_staff_are_ignored():
    assert parse_identity(f"{SESSION}:{SESSION}:laptop") == (SESSION, "laptop")
    assert parse_identity(f"{SESSION.upper()}:{SESSION}:phone") == (SESSION, "phone")
    # #129: one LiveKit identity per token, `session:device:kind:<hex>`.
    assert parse_identity(f"{SESSION}:{SESSION}:phone:0a1b2c3d4e5f") == (SESSION, "phone")
    assert parse_identity(f"{SESSION}:{SESSION}:laptop:xyz") is None
    assert parse_identity("staff:abc:1234") is None
    assert parse_identity("ai-worker:abcd") is None


def test_pacer_slows_down_over_budget_and_recovers():
    pacer = Pacer(1.0, 250)
    pacer.done(0.0, 0.6)
    assert pacer.interval == pytest.approx(1.5)
    for _ in range(10):
        pacer.done(0.0, 0.6)
    assert pacer.interval == 5.0
    for _ in range(40):
        pacer.done(0.0, 0.01)
    assert pacer.interval == pytest.approx(1.0)


def test_outbox_retries_then_delivers_in_order_and_stays_bounded():
    sent: list[list[str]] = []
    failures = {"left": 2}

    def send(batch):
        if failures["left"]:
            failures["left"] -= 1
            raise ConnectionError("down")
        sent.append([f.finding_id for f in batch])
        return {}

    def finding(i):
        return Finding(SESSION, "FACE_ABSENT", "instant", 0.9, T0, f"ep-{i}", "face_count", finding_id=f"f-{i:04d}")

    async def scenario():
        outbox = Outbox(send, limit=5, batch=2)
        outbox.put([finding(i) for i in range(8)])
        assert outbox.dropped == 3 and len(outbox) == 5
        stop = asyncio.Event()
        task = asyncio.create_task(outbox.run(stop, max_backoff=0.05))
        for _ in range(200):
            if not len(outbox):
                break
            await asyncio.sleep(0.01)
        stop.set()
        await asyncio.wait_for(task, 2)
        return outbox

    outbox = asyncio.run(scenario())
    assert [i for batch in sent for i in batch] == [f"f-{i:04d}" for i in range(3, 8)]
    assert outbox.sent == 5


def test_outbox_drops_reports_the_server_refuses_for_good():
    def send(batch):
        raise ControlError(400, "VALIDATION")

    async def scenario():
        outbox = Outbox(send)
        outbox.put([Finding(SESSION, "FACE_ABSENT", "instant", 0.9, T0, "ep", "face_count")])
        stop = asyncio.Event()
        task = asyncio.create_task(outbox.run(stop))
        await asyncio.sleep(0.05)
        stop.set()
        await asyncio.wait_for(task, 2)
        return outbox

    assert len(asyncio.run(scenario())) == 0
