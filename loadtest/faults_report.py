"""Recovery figures around each fault of an AWS fault run (pp.sh collect + faults.jsonl).

    python loadtest/faults_report.py loadtest/out/aws-af60
"""

from __future__ import annotations

import glob
import json
import sys
from pathlib import Path


def rows(path: str) -> list[dict]:
    out = []
    for line in open(path, errors="replace"):
        try:
            out.append(json.loads(line))
        except ValueError:
            pass
    return out


def pct(values: list[float], p: float):
    values = sorted(values)
    return values[min(len(values) - 1, int(p * len(values)))] if values else None


def main() -> None:
    run = Path(sys.argv[1])
    faults = [r for r in rows(str(run / "faults.jsonl")) if "fault" in r or "netem" in r]
    order = [r for r in faults if "fault" in r]
    report: dict = {"faults": order, "windows": {}}
    for k, fault in enumerate(order):
        start = fault["t"]
        end = order[k + 1]["t"] if k + 1 < len(order) else start + 300_000
        if fault["fault"] == "postgres":
            end = next((f["t"] for f in order if f["fault"] == "runtime-restart"), start) + 180_000
        media = {"disconnects": 0, "sdk_resumed": 0, "reconnect_ms": []}
        for path in glob.glob(str(run / "gen*" / "media-gen*-[0-9].jsonl")):
            for r in rows(path):
                if start <= r.get("t", 0) <= end:
                    if r.get("kind") == "disconnected":
                        media["disconnects"] += 1
                    elif r.get("kind") == "sdk_reconnected":
                        media["sdk_resumed"] += 1
                    elif r.get("kind") == "reconnected":
                        media["reconnect_ms"].append(r["down_ms"])
        agents = {"kinds": {}, "recovered_ms": [], "reconnect_ms": []}
        for path in glob.glob(str(run / "gen*" / "agents-gen*.events.jsonl")):
            for r in rows(path):
                if start <= r["t"] <= end:
                    agents["kinds"][r["kind"]] = agents["kinds"].get(r["kind"], 0) + 1
                    if r["kind"] == "recovered":
                        agents["recovered_ms"].append(r["ms"])
                    if r["kind"] == "reconnected":
                        agents["reconnect_ms"].append(r["down_ms"])
        probes = [r for r in rows(str(run / "faults.jsonl")) if "probe" in r and start <= r["t"] <= end]
        first_ok = next((r["t"] for r in probes if r["code"] == "200"), None)
        worker = []
        for path in sorted(glob.glob(str(run / "wk" / "worker-*.jsonl"))):
            for r in rows(path):
                if start - 15_000 <= r["t"] <= start + 90_000:
                    worker.append({"shard": Path(path).stem, "s": round((r["t"] - start) / 1000), "tracks": sum(r["tracks"].values()),
                                   "events": {k: v for k, v in r["delta"].items() if "baseline" in k or k.startswith("tracks.")}})
        summary = lambda xs: {"n": len(xs), "p50": pct(xs, 0.5), "p95": pct(xs, 0.95), "max": max(xs) if xs else None}
        report["windows"][f"{k}:{fault['fault']}"] = {
            "control_plane_ready_after_ms": first_ok - start if first_ok else None,
            "probes_503": sum(1 for r in probes if r["code"] != "200"),
            "media": {"disconnects": media["disconnects"], "sdk_resumed": media["sdk_resumed"], "reconnect": summary(media["reconnect_ms"])},
            "agents": {"kinds": agents["kinds"], "recovered": summary(agents["recovered_ms"]), "reconnect": summary(agents["reconnect_ms"])},
            "worker": worker[:12] if fault["fault"] == "worker" else None,
        }
    print(json.dumps(report, indent=1))
    (run / "faults_report.json").write_text(json.dumps(report, indent=1))


if __name__ == "__main__":
    main()
