"""python -m ai_worker --exam <exam id>

Environment:
  PROCTOR_API_URL          control-plane base URL (default http://127.0.0.1:8080)
  WORKER_SERVICE_TOKEN     bootstrap token (same value as on the server). It can only mint a
                           short-lived credential for this exam; nothing else accepts it.
  WORKER_CREDENTIAL        alternatively, an exam credential minted by an exam admin
                           (POST /api/v1/exams/<id>/worker/credential). The worker renews it
                           itself before it expires. At least one of the two is required.
  LIVEKIT_URL              optional: override the media server URL the control plane returns
  AI_WORKER_SAMPLE_FPS     frames sampled per second per video track (default 1)
  AI_WORKER_CHECK_FPS      ... while a pre-exam check window is open on the track (default 4)
  AI_WORKER_ROOM_SCAN_FPS  ... on the phone camera during a room scan (default 6; both slow down under CPU backoff)
  AI_WORKER_CPU_BUDGET_MS  processing budget per sample before a track slows down (default 250)
  AI_WORKER_MODEL_DIR      directory holding face_detection_yunet_2023mar.onnx (default: .local/models)
  AI_WORKER_LOG_LEVEL      INFO by default: aggregate counters only. DEBUG adds per-session
                           detail (session ids, finding types); keep it off in production.
  AI_WORKER_STATS_S        how often aggregate counters are logged (default 60)
  AI_WORKER_TIER1          1 (default) runs the triggered Tier 1 detectors, 0 switches them off
  AI_WORKER_OBJECT_MODEL   nanodet (default, fast) or yolox (slower, more accurate)
  AI_WORKER_TIER1_FPS      Tier 1 frames per second across all sessions (default 4)
  AI_WORKER_TIER1_RISK     risk score at which a session gets Tier 1 (default 4)
  AI_WORKER_AUDIT_RATE     share of sessions randomly audited every 5 minutes (default 0.05)
  AI_WORKER_DESK_OBJECTS_S routine object pass on each phone desk view every N seconds (default 30; 0 = only
                           when Tier 1 is triggered)
  AI_WORKER_MESH           1 (default) runs the face mesh on the laptop camera (eyes for gaze, lips for
                           SPEECH_NOT_CANDIDATE); 0 keeps head pose only
  AI_WORKER_OUTBOX         SQLite file keeping undelivered findings across crashes and restarts
                           (default .local/ai-worker/outbox-<exam id>.sqlite; "off" keeps them in memory only).
                           A sharded worker adds -shard<i>of<n> to the file name.
  AI_WORKER_SHARD          i/n: run as shard i of n workers for this exam (#127, default 0/1). Each
                           shard watches the sessions whose id hashes to it (rendezvous hashing,
                           server/src/shard.ts) and subscribes only to their tracks. Start one
                           process per shard (0/n .. n-1/n); every shard must keep polling, or the
                           exam's "automatic checks stopped" alarm is raised.
  AI_WORKER_CV_THREADS     OpenCV threads per worker process (default 1; 0 = OpenCV's default of one
                           per core, which oversubscribes a host running one worker per core)
"""

from __future__ import annotations

import argparse
import asyncio
import json
import logging
import os
import signal
import sys

from ai_worker.control import WorkerConfig
from ai_worker.service import AiWorker
from ai_worker.shard import parse_shard

_STANDARD = set(logging.makeLogRecord({}).__dict__) | {"message", "asctime"}


class JsonFormatter(logging.Formatter):
    """One JSON object per line. Extras are explicit fields; candidate names never reach the worker."""

    def format(self, record: logging.LogRecord) -> str:
        body = {"ts": round(record.created, 3), "level": record.levelname.lower(), "logger": record.name, "msg": record.getMessage()}
        body.update({k: v for k, v in record.__dict__.items() if k not in _STANDARD})
        if record.exc_info:
            body["error"] = self.formatException(record.exc_info).splitlines()[-1]
        return json.dumps(body, default=str)


def config_from(argv: list[str] | None = None, env: dict[str, str] | None = None) -> WorkerConfig:
    env = dict(os.environ if env is None else env)
    parser = argparse.ArgumentParser(prog="python -m ai_worker", description="Phone-Proctor server-side AI worker (Tier 0 checks)")
    parser.add_argument("--exam", required=True, help="exam id")
    parser.add_argument("--api", default=env.get("PROCTOR_API_URL", "http://127.0.0.1:8080"))
    parser.add_argument("--sample-fps", type=float, default=float(env.get("AI_WORKER_SAMPLE_FPS", "1")))
    args = parser.parse_args(argv)
    token = env.get("WORKER_SERVICE_TOKEN", "").strip()
    credential = env.get("WORKER_CREDENTIAL", "").strip() or None
    if not token and not credential:
        parser.error("set WORKER_SERVICE_TOKEN (bootstrap) or WORKER_CREDENTIAL (exam credential)")
    try:
        shard_index, shard_count = parse_shard(env.get("AI_WORKER_SHARD", ""))
    except ValueError as error:
        parser.error(str(error))
    try:
        cv_threads = max(0, int(env.get("AI_WORKER_CV_THREADS", "1")))
    except ValueError:
        parser.error("AI_WORKER_CV_THREADS must be a whole number")
    outbox = env.get("AI_WORKER_OUTBOX", "").strip()
    if not outbox:
        safe = "".join(c for c in args.exam if c.isalnum() or c in "-_")[:80] or "exam"
        outbox = os.path.join(".local", "ai-worker", f"outbox-{safe}.sqlite")
    outbox_path = None if outbox.lower() in ("off", "0", "false", "none") else outbox
    if outbox_path and shard_count > 1:
        # One outbox (and stills store) per shard: two processes never share a SQLite file.
        root, ext = os.path.splitext(outbox_path)
        outbox_path = f"{root}-shard{shard_index}of{shard_count}{ext or '.sqlite'}"
    return WorkerConfig(api=args.api, token=token, exam_id=args.exam, livekit_url=env.get("LIVEKIT_URL") or None,
                        sample_fps=max(0.1, min(args.sample_fps, 5.0)), cpu_budget_ms=float(env.get("AI_WORKER_CPU_BUDGET_MS", "250")),
                        model_dir=env.get("AI_WORKER_MODEL_DIR") or None, credential=credential,
                        stats_interval_s=max(5.0, float(env.get("AI_WORKER_STATS_S", "60"))),
                        tier1=env.get("AI_WORKER_TIER1", "1").strip() not in ("0", "false", "off"),
                        object_model=env.get("AI_WORKER_OBJECT_MODEL", "nanodet").strip() or "nanodet",
                        tier1_fps=max(0.1, float(env.get("AI_WORKER_TIER1_FPS", "4"))),
                        tier1_pose_fps=max(0.1, float(env.get("AI_WORKER_POSE_FPS", "4"))),
                        tier1_pose_fps_per_track=max(0.0, float(env.get("AI_WORKER_POSE_FPS_PER_TRACK", "0.75"))),
                        tier1_pose_fps_max=max(0.1, float(env.get("AI_WORKER_POSE_FPS_MAX", "48"))),
                        tier1_risk=float(env.get("AI_WORKER_TIER1_RISK", "4")),
                        audit_rate=min(1.0, max(0.0, float(env.get("AI_WORKER_AUDIT_RATE", "0.05")))),
                        desk_objects_s=max(0.0, float(env.get("AI_WORKER_DESK_OBJECTS_S", "30"))),
                        mesh=env.get("AI_WORKER_MESH", "1").strip() not in ("0", "false", "off"),
                        check_fps=min(15.0, max(0.5, float(env.get("AI_WORKER_CHECK_FPS", "4")))),
                        room_scan_fps=min(15.0, max(0.5, float(env.get("AI_WORKER_ROOM_SCAN_FPS", "6")))),
                        outbox_path=outbox_path, shard_index=shard_index, shard_count=shard_count, cv_threads=cv_threads)


def main(argv: list[str] | None = None) -> int:
    config = config_from(argv)
    handler = logging.StreamHandler(sys.stdout)
    handler.setFormatter(JsonFormatter())
    logging.basicConfig(level=os.environ.get("AI_WORKER_LOG_LEVEL", "INFO").upper(), handlers=[handler])
    logging.getLogger("livekit").setLevel(logging.WARNING)

    async def run() -> None:
        stop = asyncio.Event()
        loop = asyncio.get_running_loop()
        for sig in (signal.SIGINT, signal.SIGTERM):
            try:
                loop.add_signal_handler(sig, stop.set)
            except (NotImplementedError, RuntimeError):
                signal.signal(sig, lambda *_: loop.call_soon_threadsafe(stop.set))
        await AiWorker(config).run(stop)

    asyncio.run(run())
    return 0


if __name__ == "__main__":
    sys.exit(main())
