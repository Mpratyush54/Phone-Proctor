"""#127 item 3: AI worker throughput and sharding.

- N workers per exam, each watching the sessions whose id hashes to its shard (rendezvous hashing,
  the same function as server/src/shard.ts); /worker/state?shard=i&shards=n lists only those, and
  the worker filters locally too (an older server ignores the parameters).
- Only sampled frames are converted: the stream delivers I420 (no per-frame RGB conversion) and a
  sampled frame goes I420 -> BGR in one step.
- OpenCV threads are limited per worker process.
"""
import asyncio
import types

import cv2
import numpy as np
import pytest

from ai_worker import service
from ai_worker.__main__ import config_from
from ai_worker.control import ControlPlane, WorkerConfig
from ai_worker.service import AiWorker, frame_to_bgr
from ai_worker.shard import shard_of

# Same vectors as server/tests/worker-shard-127.test.ts.
VECTORS = [
    ("11111111-1111-1111-1111-111111111111", 2, 0),
    ("11111111-1111-1111-1111-111111111111", 3, 0),
    ("22222222-2222-2222-2222-222222222222", 4, 3),
    ("0f8fad5b-d9cb-469f-a165-70867728950e", 4, 1),
    ("7c9e6679-7425-40de-944b-e07fc1f90ae7", 8, 4),
]
DEVICE = "22222222-2222-2222-2222-222222222222"


@pytest.mark.parametrize("session_id,count,shard", VECTORS)
def test_shard_of_matches_the_server(session_id, count, shard):
    assert shard_of(session_id, count) == shard


def test_shard_of_is_consistent_when_a_worker_is_added():
    ids = [f"00000000-0000-4000-8000-{i:012x}" for i in range(2000)]
    moved = [i for i in ids if shard_of(i, 5) != shard_of(i, 4)]
    assert all(shard_of(i, 5) == 4 for i in moved)
    assert 250 < len(moved) < 550


def test_config_reads_the_shard_and_keeps_one_outbox_per_shard():
    env = {"WORKER_SERVICE_TOKEN": "t", "AI_WORKER_SHARD": "1/3"}
    config = config_from(["--exam", "e1"], env)
    assert (config.shard_index, config.shard_count) == (1, 3)
    assert config.outbox_path.endswith("outbox-e1-shard1of3.sqlite"), "two shards on one host never share an outbox"
    single = config_from(["--exam", "e1"], {"WORKER_SERVICE_TOKEN": "t"})
    assert (single.shard_index, single.shard_count) == (0, 1)
    assert single.outbox_path.endswith("outbox-e1.sqlite")
    assert single.cv_threads == 1, "one OpenCV thread per worker process by default"
    assert config_from(["--exam", "e1"], {**env, "AI_WORKER_CV_THREADS": "2"}).cv_threads == 2
    for bad in ("3/3", "-1/2", "1/0", "x", "1/65"):
        with pytest.raises(SystemExit):
            config_from(["--exam", "e1"], {**env, "AI_WORKER_SHARD": bad})


def test_the_state_poll_names_the_shard():
    calls = []
    control = ControlPlane.__new__(ControlPlane)
    control.config = WorkerConfig(api="http://x", token="t", exam_id="e", shard_index=2, shard_count=4)
    control._call = lambda method, path, body=None, timeout=10.0: calls.append((method, path)) or {}
    control.state()
    assert calls == [("GET", "/worker/state?shard=2&shards=4")]
    control.config = WorkerConfig(api="http://x", token="t", exam_id="e")
    control.state()
    assert calls[-1] == ("GET", "/worker/state")


def _ids(shard, count, n):
    out, i = [], 0
    while len(out) < n:
        candidate = f"00000000-0000-4000-8000-{i:012x}"
        if shard_of(candidate, count) == shard:
            out.append(candidate)
        i += 1
    return out


def _worker(shard=0, count=2, rtc=None):
    control = types.SimpleNamespace(post_findings=lambda f: {}, state=lambda: {})
    config = WorkerConfig(api="http://x", token="t", exam_id="e", tier1=False, shard_index=shard, shard_count=count)
    return AiWorker(config, control=control, rtc_module=rtc)


def test_a_shard_only_takes_its_own_sessions_even_from_a_server_that_lists_all():
    mine, theirs = _ids(0, 2, 3), _ids(1, 2, 3)
    worker = _worker(0, 2)
    worker.apply_state({"status": "OPEN", "sessions": [{"session_id": s, "in_exam": True} for s in mine + theirs]})
    assert worker.in_exam == set(mine)
    assert worker.owns(mine[0]) and not worker.owns(theirs[0])


class _Rtc:
    TrackSource = types.SimpleNamespace(SOURCE_CAMERA="CAM", SOURCE_MICROPHONE="MIC", SOURCE_SCREENSHARE="SCREEN")
    VideoBufferType = types.SimpleNamespace(RGB24=4, I420=5, NV12=10)
    VideoQuality = types.SimpleNamespace(VIDEO_QUALITY_LOW=0, VIDEO_QUALITY_MEDIUM=1, VIDEO_QUALITY_HIGH=2)
    streams: list = []

    class VideoStream:
        def __init__(self, track, **kwargs):
            _Rtc.streams.append(kwargs)

        def __aiter__(self):
            return self

        async def __anext__(self):
            await asyncio.Event().wait()

        async def aclose(self):
            pass

    AudioStream = VideoStream


def _publication(sid, source="CAM", name=None):
    pub = types.SimpleNamespace(sid=sid, source=source, muted=False, name=name, subscribed_to=None, quality=None)
    pub.set_subscribed = lambda value: setattr(pub, "subscribed_to", value)
    pub.set_video_quality = lambda q: setattr(pub, "quality", q)
    return pub


def test_a_shard_ignores_tracks_of_other_shards_and_subscribes_only_its_own():
    mine, theirs = _ids(1, 2, 1)[0], _ids(0, 2, 1)[0]
    worker = _worker(1, 2, _Rtc())

    async def scenario():
        other = _publication("TR_other")
        worker._track_published(other, types.SimpleNamespace(identity=f"{theirs}:{DEVICE}:laptop"))
        assert other.subscribed_to is None, "another shard's track is never subscribed (never decoded)"
        own = _publication("TR_own")
        worker._track_published(own, types.SimpleNamespace(identity=f"{mine}:{DEVICE}:laptop"))
        assert own.subscribed_to is True
        worker._track_subscribed(object(), _publication("TR_x"), types.SimpleNamespace(identity=f"{theirs}:{DEVICE}:laptop"))
        assert "TR_x" not in worker.tasks
        worker._track_subscribed(object(), _publication("TR_y"), types.SimpleNamespace(identity=f"{mine}:{DEVICE}:laptop"))
        assert "TR_y" in worker.tasks
        for key in list(worker.tasks):
            worker._stop_track(key)
        await asyncio.wait(set(worker.cleanups), timeout=2)
    asyncio.run(scenario())


def test_an_unsharded_worker_subscribes_automatically():
    assert _worker(0, 1).room_options_auto_subscribe() is True
    assert _worker(0, 2).room_options_auto_subscribe() is False


def test_video_streams_deliver_i420_and_the_screen_share_is_watched_at_the_lowest_layer():
    _Rtc.streams = []
    session = _ids(0, 1, 1)[0]
    worker = _worker(0, 1, _Rtc())

    async def scenario():
        cam = _publication("TR_cam")
        worker._track_subscribed(object(), cam, types.SimpleNamespace(identity=f"{session}:{DEVICE}:laptop"))
        screen = _publication("TR_screen", "SCREEN")
        worker._track_subscribed(object(), screen, types.SimpleNamespace(identity=f"{session}:{DEVICE}:laptop"))
        await asyncio.sleep(0.05)
        assert screen.quality == _Rtc.VideoQuality.VIDEO_QUALITY_LOW, "only frame arrival is watched on the screen share"
        assert cam.quality is None, "analysed cameras keep their resolution"
        for key in list(worker.tasks):
            worker._stop_track(key)
        await asyncio.wait(set(worker.cleanups), timeout=2)
    asyncio.run(scenario())
    assert {"format": 5, "capacity": 2} in [{k: v for k, v in s.items() if k in ("format", "capacity")} for s in _Rtc.streams]
    assert all(s.get("format") != 4 for s in _Rtc.streams), "no stream asks for a per-frame RGB24 conversion"


def _i420(bgr):
    return cv2.cvtColor(bgr, cv2.COLOR_BGR2YUV_I420)


def test_frame_to_bgr_converts_i420_rgb24_and_nv12():
    rng = np.random.default_rng(3)
    bgr = cv2.resize(rng.integers(0, 255, (3, 4, 3), dtype=np.uint8), (64, 48), interpolation=cv2.INTER_LINEAR)
    types_ = _Rtc.VideoBufferType
    i420 = types.SimpleNamespace(type=types_.I420, width=64, height=48, data=bytearray(_i420(bgr).tobytes()))
    out = frame_to_bgr(i420, types_)
    assert out.shape == (48, 64, 3) and np.abs(out.astype(int) - bgr.astype(int)).mean() < 6
    rgb = types.SimpleNamespace(type=types_.RGB24, width=64, height=48, data=bytearray(cv2.cvtColor(bgr, cv2.COLOR_BGR2RGB).tobytes()))
    assert np.array_equal(frame_to_bgr(rgb, types_), bgr)
    legacy = types.SimpleNamespace(width=64, height=48, data=cv2.cvtColor(bgr, cv2.COLOR_BGR2RGB).tobytes())
    assert np.array_equal(frame_to_bgr(legacy, types_), bgr), "a frame without a type is RGB24 (older SDK, test doubles)"
    planes = _i420(bgr).reshape(-1)
    y, u, v = planes[:64 * 48], planes[64 * 48:64 * 48 + 32 * 24], planes[64 * 48 + 32 * 24:]
    nv12 = np.concatenate([y, np.stack([u, v], axis=1).reshape(-1)])
    out_nv12 = frame_to_bgr(types.SimpleNamespace(type=types_.NV12, width=64, height=48, data=bytearray(nv12.tobytes())), types_)
    assert np.array_equal(out_nv12, out), "NV12 and I420 of the same picture decode alike"
    converted = []
    odd = types.SimpleNamespace(type=types_.I420, width=63, height=47, data=bytearray(63 * 47 + 32 * 24 * 2),
                                convert=lambda t: converted.append(t) or types.SimpleNamespace(type=types_.RGB24, width=63, height=47,
                                                                                                data=bytearray(63 * 47 * 3)))
    assert frame_to_bgr(odd, types_).shape == (47, 63, 3) and converted == [types_.RGB24], "odd sizes go through the SDK"


def test_frames_between_samples_are_never_converted(monkeypatch):
    """15 frames/s arrive; at 1 sample/s only the sampled ones are converted to BGR."""
    conversions = []
    real = service.frame_to_bgr
    monkeypatch.setattr(service, "frame_to_bgr", lambda frame, kinds: conversions.append(1) or real(frame, kinds))
    session = _ids(0, 1, 1)[0]
    frames = {"n": 0}
    bgr = np.zeros((48, 64, 3), np.uint8)

    class Rtc(_Rtc):
        class VideoStream(_Rtc.VideoStream):
            async def __anext__(self):
                if frames["n"] >= 30:
                    raise StopAsyncIteration
                frames["n"] += 1
                await asyncio.sleep(1 / 15)
                return types.SimpleNamespace(frame=types.SimpleNamespace(type=5, width=64, height=48, data=bytearray(_i420(bgr).tobytes())))

    worker = _worker(0, 1, Rtc())
    worker.in_exam = {session}
    processed = []

    async def scenario():
        work = service.TrackWork("TR", session, "laptop:camera", run=None, closer=lambda at: [])
        await worker._video(work, object(), lambda frame, at, tier0=True: processed.append(frame.shape) or [])
    asyncio.run(scenario())
    assert frames["n"] == 30
    assert 1 <= len(conversions) <= 4, f"{len(conversions)} of 30 frames converted"
    assert len(processed) == len(conversions)


def test_opencv_threads_are_limited_per_worker_process(monkeypatch):
    seen = []
    monkeypatch.setattr(cv2, "setNumThreads", lambda n: seen.append(n))
    config = WorkerConfig(api="http://x", token="t", exam_id="e", tier1=False, cv_threads=1)
    AiWorker(config, control=types.SimpleNamespace(post_findings=lambda f: {}, state=lambda: {}))
    assert seen == [1]
