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
  AI_WORKER_CPU_BUDGET_MS  processing budget per sample before a track slows down (default 250)
  AI_WORKER_MODEL_DIR      directory holding face_detection_yunet_2023mar.onnx (default: .local/models)
  AI_WORKER_LOG_LEVEL      INFO by default: aggregate counters only. DEBUG adds per-session
                           detail (session ids, finding types); keep it off in production.
  AI_WORKER_STATS_S        how often aggregate counters are logged (default 60)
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
    return WorkerConfig(api=args.api, token=token, exam_id=args.exam, livekit_url=env.get("LIVEKIT_URL") or None,
                        sample_fps=max(0.1, min(args.sample_fps, 5.0)), cpu_budget_ms=float(env.get("AI_WORKER_CPU_BUDGET_MS", "250")),
                        model_dir=env.get("AI_WORKER_MODEL_DIR") or None, credential=credential,
                        stats_interval_s=max(5.0, float(env.get("AI_WORKER_STATS_S", "60"))))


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
