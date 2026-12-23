"""Single-host calibration run: control plane + PostgreSQL + LiveKit + AI worker + generators on one machine.

    python loadtest/run_local.py --n 25 --duration 300 [--label n25] [--workers 1] [--live-phone 2]
        [--mix camera=1,screen=1,mic=0,phone=1] [--inject-every 60] [--pg postgres://postgres@127.0.0.1:55610]
        [--livekit-bin PATH] [--procs 3] [--no-media] [--no-worker]

Each run gets a fresh database (<pg>/loadtest_<label>) and writes everything to loadtest/out/<label>/:
probe.jsonl (control plane), pg.jsonl, sys.jsonl (processes + LiveKit byte counters), worker-*.jsonl,
agents.*, media-*.jsonl, latency.jsonl, fixture.json, inject.json, logs. Summaries: analyze.py.
"""

from __future__ import annotations

import argparse
import json
import os
import secrets
import shutil
import signal
import subprocess
import sys
import time
import urllib.request
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
PY = sys.executable
NODE = shutil.which("node") or "node"
IS_WIN = sys.platform == "win32"


def wait_http(url: str, timeout: float = 60) -> None:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        try:
            urllib.request.urlopen(url, timeout=2)
            return
        except Exception:
            time.sleep(0.5)
    raise TimeoutError(url)


def faults(args, out: Path, procs: list, start, env: dict, api: str, t0: float) -> None:
    """Fault injection on the local stack; every action is logged to faults.jsonl."""
    log = open(out / "faults.jsonl", "a")

    def note(**row) -> None:
        row["t"] = int(time.time() * 1000)
        log.write(json.dumps(row) + chr(10))
        log.flush()

    def current(name: str):
        return [proc for n, proc in procs if n == name or n.startswith(name + "#")][-1]

    def restart(name: str, cmd: list[str], cwd: Path, extra: dict | None = None, delay: float = 1.0) -> None:
        proc = current(name)
        proc.kill()
        proc.wait(10)
        note(fault=name, phase="killed")
        time.sleep(delay)
        start(f"{name}#{int(time.time())}", cmd, cwd=cwd, env=extra)
        note(fault=name, phase="restarted")

    for spec in args.faults.split(","):
        kind, at = spec.split("@")
        time.sleep(max(0.0, t0 + float(at) - time.time()))
        if kind == "runtime":
            restart("runtime", [NODE, "--import", "../loadtest/probe.mjs", "--import", "tsx", "src/runtime.ts"], ROOT / "server", env)
            try:
                wait_http(f"{api}/health/ready", 120)
                note(fault=kind, phase="ready")
            except TimeoutError:
                note(fault=kind, phase="not_ready_after_120s")
        elif kind == "livekit":
            lk = current("livekit")
            restart("livekit", lk.args, ROOT)
        elif kind == "worker":
            w = current("worker-0")
            restart("worker-0", w.args, ROOT, {"WORKER_SERVICE_TOKEN": env["WORKER_SERVICE_TOKEN"]}, delay=2.0)
        elif kind == "postgres":
            pg_ctl = shutil.which("pg_ctl") or "D:/Phone-Proctor/.local/pgsql/bin/pg_ctl.exe"
            note(fault=kind, phase="restarting")
            subprocess.run([pg_ctl, "restart", "-D", args.pgdata, "-m", "fast", "-w"], check=False, capture_output=True)
            note(fault=kind, phase="restarted")
            ready = False
            for _ in range(60):
                try:
                    urllib.request.urlopen(f"{api}/health/ready", timeout=2)
                    ready = True
                    break
                except Exception:
                    time.sleep(1)
            note(fault=kind, phase="control_plane_ready" if ready else "control_plane_unavailable_60s")
            if not ready:
                # What an operator (or a liveness probe) has to do: restart the control plane.
                restart("runtime", [NODE, "--import", "../loadtest/probe.mjs", "--import", "tsx", "src/runtime.ts"], ROOT / "server", env)
                try:
                    wait_http(f"{api}/health/ready", 120)
                    note(fault="runtime_after_postgres", phase="ready")
                except TimeoutError:
                    note(fault="runtime_after_postgres", phase="not_ready_after_120s")
    log.close()


def main() -> None:
    p = argparse.ArgumentParser()
    p.add_argument("--n", type=int, default=10)
    p.add_argument("--duration", type=float, default=300)
    p.add_argument("--ramp", type=float, default=None)
    p.add_argument("--label", default=None)
    p.add_argument("--workers", type=int, default=1)
    p.add_argument("--sample-fps", type=float, default=1.0)
    p.add_argument("--tier1", default="1")
    p.add_argument("--live-phone", type=int, default=2)
    p.add_argument("--mix", default="camera=1,screen=1,mic=0,phone=1")
    p.add_argument("--mic-policy", default="1")
    p.add_argument("--inject-every", type=float, default=60)
    p.add_argument("--pg", default="postgres://postgres@127.0.0.1:55610")
    p.add_argument("--livekit-bin", default=str(Path("D:/Phone-Proctor/.local/livekit/bin/livekit-server.exe") if IS_WIN else "livekit-server"))
    p.add_argument("--procs", type=int, default=3)
    p.add_argument("--viewers", type=int, default=2)
    p.add_argument("--consoles", type=int, default=3)
    p.add_argument("--no-media", action="store_true")
    p.add_argument("--no-worker", action="store_true")
    p.add_argument("--event-every", default="10")
    p.add_argument("--answer-every", default="20")
    p.add_argument("--ports", default="18080")
    p.add_argument("--faults", default="", help="kind@seconds,... kinds: runtime, livekit, worker, postgres (seconds after generators start)")
    p.add_argument("--pgdata", default=None, help="PostgreSQL data directory (for the postgres fault)")
    args = p.parse_args()
    label = args.label or f"n{args.n}"
    out = HERE / "out" / label
    if out.exists():
        shutil.rmtree(out)
    out.mkdir(parents=True)
    base = int(args.ports)
    api_port, gw_port, wk_port, lk_port = base, base + 1, base + 2, base + 100
    api = f"http://127.0.0.1:{api_port}"
    db = f"loadtest_{label}".replace("-", "_")
    psql = shutil.which("psql") or "D:/Phone-Proctor/.local/pgsql/bin/psql.exe"
    subprocess.run([psql, "-qc", f"DROP DATABASE IF EXISTS {db} WITH (FORCE)", args.pg + "/postgres"], check=True)
    subprocess.run([psql, "-qc", f"CREATE DATABASE {db}", args.pg + "/postgres"], check=True)
    database_url = f"{args.pg}/{db}"
    worker_token = secrets.token_hex(24)
    lk_secret = secrets.token_hex(24)
    procs: list[tuple[str, subprocess.Popen]] = []
    logs = []

    def start(name: str, cmd: list[str], cwd: Path = ROOT, env: dict | None = None) -> subprocess.Popen:
        log = open(out / f"{name}.log", "w")
        logs.append(log)
        proc = subprocess.Popen(cmd, cwd=cwd, env={**os.environ, **(env or {})}, stdout=log, stderr=subprocess.STDOUT,
                                creationflags=subprocess.CREATE_NEW_PROCESS_GROUP if IS_WIN else 0)
        procs.append((name, proc))
        return proc

    lk_config = f"""
port: {lk_port}
bind_addresses: ["127.0.0.1"]
prometheus_port: {lk_port + 9}
rtc:
  tcp_port: {lk_port + 1}
  udp_port: {lk_port + 2}
  use_external_ip: false
  node_ip: 127.0.0.1
keys:
  loadkey: {lk_secret}
webhook:
  api_key: loadkey
  urls: ["{api}/api/v1/media/livekit-webhook"]
logging:
  level: warn
"""
    env = {"DATABASE_URL": database_url, "NODE_ENV": "development", "LOG_LEVEL": "warn", "API_PORT": str(api_port), "GATEWAY_PORT": str(gw_port),
           "WORKER_PORT": str(wk_port), "LIVEKIT_URL": f"ws://127.0.0.1:{lk_port}", "LIVEKIT_API_KEY": "loadkey", "LIVEKIT_API_SECRET": lk_secret,
           "WORKER_SERVICE_TOKEN": worker_token, "DEV_LOGIN_ENABLED": "true", "DEV_LOGIN_SECRET": "loadtest-dev-login-secret",
           "GATEWAY_MAX_CONNECTIONS": "2000", "ORIGIN_ALLOWLIST": api, "EVIDENCE_DIR": str((out / "evidence").resolve()),
           "PROBE_OUT": str((out / "probe.jsonl").resolve())}
    started = time.time()
    try:
        start("livekit", [args.livekit_bin, "--config-body", lk_config])
        start("runtime", [NODE, "--import", "../loadtest/probe.mjs", "--import", "tsx", "src/runtime.ts"], cwd=ROOT / "server", env=env)
        wait_http(f"{api}/health/live")
        wait_http(f"http://127.0.0.1:{lk_port}")
        fixture = out / "fixture.json"
        t = time.time()
        subprocess.run([NODE, "--import", "tsx", "provision.ts", "--api", api, "--gateway", f"ws://127.0.0.1:{gw_port}", "--n", str(args.n),
                        "--consoles", str(max(args.consoles, args.viewers) + 1), "--mic", args.mic_policy, "--out", str(fixture)],
                       cwd=HERE, env={**os.environ, "DEV_LOGIN_SECRET": env["DEV_LOGIN_SECRET"]}, check=True)
        provision_s = time.time() - t
        start("sysmon", [PY, str(HERE / "sysmon.py"), "--out", str(out / "sys.jsonl"), "--every", "5", "--prom", f"http://127.0.0.1:{lk_port + 9}/metrics",
                         "--proc", r"runtime=src[/\\]runtime\.ts", "--proc", "livekit=livekit-server", "--proc", "worker=worker_shard",
                         "--proc", "postgres=postgres", "--proc", r"agents=agents\.ts", "--proc", r"media=media\.py"])
        start("pgstat", [NODE, "--import", "tsx", "pgstat.ts", "--out", str(out / "pg.jsonl"), "--every", "10"], cwd=HERE, env={"DATABASE_URL": database_url})
        ramp = args.ramp if args.ramp is not None else max(10.0, args.n / 2)
        started = time.time()
        start("agents", [NODE, "--import", "tsx", "agents.ts", "--fixture", str(fixture), "--duration", str(args.duration), "--ramp", str(ramp),
                         "--consoles", str(args.consoles), "--event-every", args.event_every, "--answer-every", args.answer_every,
                         "--out", str(out / "agents"), "--label", label], cwd=HERE, env={"LOADTEST_QUIET": "1"})
        if not args.no_worker:
            for k in range(args.workers):
                start(f"worker-{k}", [PY, str(HERE / "worker_shard.py"), "--api", api, "--exam", json.loads(fixture.read_text())["exam_id"],
                                      "--shard", f"{k}/{args.workers}", "--sample-fps", str(args.sample_fps), "--tier1", args.tier1, "--stats", str(out / f"worker-{k}.jsonl")],
                      env={"WORKER_SERVICE_TOKEN": worker_token})
        if not args.no_media:
            inject = out / "inject.json"
            indices = ",".join(str(i) for i in range(min(args.n, max(1, args.live_phone or 2))))
            count = max(1, int((args.duration - ramp - 90) // args.inject_every))
            plan = subprocess.run([NODE, "--import", "tsx", "latency.ts", "--plan", "--fixture", str(fixture), "--first", str(ramp + 60), "--every",
                                   str(args.inject_every), "--count", str(count), "--indices", indices, "--kind", "face_absent,two_faces", "--duration-s", "25"],
                                  cwd=HERE, capture_output=True, text=True, check=True).stdout
            inject.write_text(plan)
            start("media", [PY, str(HERE / "media.py"), "--fixture", str(fixture), "--procs", str(args.procs), "--duration", str(args.duration),
                            "--ramp", str(ramp), "--mix", args.mix, "--live-phone", str(args.live_phone), "--viewers", str(args.viewers),
                            "--inject", str(inject), "--out", str(out / "media")])
            start("latency", [NODE, "--import", "tsx", "latency.ts", "--fixture", str(fixture), "--inject", str(inject), "--out", str(out / "latency.jsonl"),
                              "--duration", str(args.duration)], cwd=HERE)
        if args.faults:
            import threading
            threading.Thread(target=faults, args=(args, out, procs, start, env, api, started), daemon=True).start()
        agents = dict(procs)["agents"]
        agents.wait(timeout=args.duration + 600)
        (out / "run.json").write_text(json.dumps({"label": label, "n": args.n, "duration": args.duration, "ramp": ramp, "provision_s": provision_s,
                                                  "mix": args.mix, "live_phone": args.live_phone, "workers": args.workers, "sample_fps": args.sample_fps,
                                                  "started": started, "ended": time.time(), "database": db}, indent=1))
        time.sleep(5)
    finally:
        for name, proc in reversed(procs):
            if proc.poll() is None:
                try:
                    if IS_WIN:
                        proc.send_signal(signal.CTRL_BREAK_EVENT)
                    else:
                        proc.terminate()
                    proc.wait(15)
                except Exception:
                    proc.kill()
        for log in logs:
            log.close()
    print(json.dumps({"label": label, "out": str(out)}))


if __name__ == "__main__":
    main()
