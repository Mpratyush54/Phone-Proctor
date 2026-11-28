"""Summarise an AWS run collected by `pp.sh collect` (per-role directories) with analyze.py.

    python loadtest/analyze_aws.py loadtest/out/aws-a100 [--skip 60] [--tail 20] [--end-at EPOCH_MS]

Flattens <run>/<role>/... into <run>/flat/ in the single-host layout analyze.py reads (each role
contributes only its own process groups; LiveKit byte counters come from the lk host) and adds the
host CPU of every role to the summary.
"""

from __future__ import annotations

import argparse
import json
import shutil
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import analyze  # noqa: E402

OWN = {"cp": ("runtime", "postgres"), "lk": ("livekit",), "wk": ("worker",), "gen1": ("agents", "media"), "gen2": ("agents", "media")}


def flatten(run: Path, end_at: float | None) -> Path:
    flat = run / "flat"
    if flat.exists():
        shutil.rmtree(flat)
    flat.mkdir()
    meta = json.loads((run / "run.json").read_text())
    for name in ("probe.jsonl", "pg.jsonl"):
        if (run / "cp" / name).exists():
            shutil.copy(run / "cp" / name, flat / name)
    sysrows = []
    hosts = {}
    for role, groups in OWN.items():
        for row in analyze.rows(run / role / f"sys-{role}.jsonl"):
            keep = {"t": row["t"], "host_cpu_pct": row["host_cpu_pct"], "net_mbps": row["net_mbps"], "role": role}
            for g in groups:
                if g in row:
                    keep[g] = row[g]
            if "sfu_mbps" in row:
                keep["sfu_mbps"] = row["sfu_mbps"]
                keep["sfu"] = row.get("sfu")
            sysrows.append(keep)
            hosts.setdefault(role, []).append(row)
    sysrows.sort(key=lambda r: r["t"])
    with open(flat / "sys.jsonl", "w") as out:
        for r in sysrows:
            out.write(json.dumps(r) + "\n")
    for path in (run / "wk").glob("worker-*.jsonl"):
        shutil.copy(path, flat / path.name)
    k = 0
    for gen in ("gen1", "gen2"):
        for path in sorted((run / gen).glob(f"media-{gen}-[0-9]*.jsonl")):
            shutil.copy(path, flat / f"media-{k}.jsonl")
            k += 1
    for name in ("latency.jsonl",):
        if (run / "gen1" / name).exists():
            shutil.copy(run / "gen1" / name, flat / name)
    for suffix in ("summary.json", "metrics.jsonl", "events.jsonl"):
        src = run / "gen1" / f"agents-gen1.{suffix}"
        if src.exists():
            shutil.copy(src, flat / f"agents.{suffix}")
    probe = analyze.rows(flat / "probe.jsonl")
    ended = end_at or (probe[-1]["t"] if probe else meta["started"] * 1000 + meta["duration"] * 1000)
    meta["ended"] = min(ended, meta["started"] * 1000 + meta["duration"] * 1000) / 1000
    (flat / "run.json").write_text(json.dumps(meta))
    (flat / "hosts.json").write_text(json.dumps({r: len(v) for r, v in hosts.items()}))
    return flat


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("run")
    parser.add_argument("--skip", type=float, default=60)
    parser.add_argument("--tail", type=float, default=20)
    parser.add_argument("--end-at", type=float, default=None, help="epoch ms: end of the window (e.g. before an outage)")
    args = parser.parse_args()
    run = Path(args.run)
    flat = flatten(run, args.end_at)
    result = analyze.summarise(flat, args.skip, args.tail)
    meta = json.loads((flat / "run.json").read_text())
    w0 = (meta["started"] + meta.get("ramp", 0) + args.skip) * 1000
    w1 = meta["ended"] * 1000 - args.tail * 1000
    result["hosts"] = {}
    for role in OWN:
        rows = [r for r in analyze.rows(run / role / f"sys-{role}.jsonl") if w0 <= r["t"] <= w1]
        if rows:
            result["hosts"][role] = {"cpu_pct_mean": analyze.mean([r["host_cpu_pct"] for r in rows]), "cores": rows[0]["cores"],
                                     "mem_used_mb_end": rows[-1]["host_mem_used_mb"],
                                     "net_tx_mbps": analyze.mean([r["net_mbps"]["tx"] for r in rows]), "net_rx_mbps": analyze.mean([r["net_mbps"]["rx"] for r in rows])}
    result["meta"] = meta
    (run / "summary.json").write_text(json.dumps(result, indent=1))
    print(json.dumps(result, indent=1))


if __name__ == "__main__":
    main()
