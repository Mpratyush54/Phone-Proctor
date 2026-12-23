"""Summarise one run directory (run_local.py or the AWS runner) into summary.json and print it.

    python loadtest/analyze.py loadtest/out/n25 [--skip 90] [--tail 20]

Steady state is the window after the ramp plus --skip seconds and before the last --tail seconds.
"""

from __future__ import annotations

import argparse
import glob
import json
import statistics
from pathlib import Path


def rows(path: Path) -> list[dict]:
    if not path.exists():
        return []
    out = []
    for line in path.read_text(errors="replace").splitlines():
        try:
            out.append(json.loads(line))
        except ValueError:
            pass
    return out


def pct(values: list[float], p: float) -> float | None:
    values = sorted(v for v in values if v is not None)
    if not values:
        return None
    return round(values[min(len(values) - 1, int(p / 100 * len(values)))], 2)


def mean(values) -> float | None:
    values = [v for v in values if v is not None]
    return round(statistics.fmean(values), 2) if values else None


def window(data: list[dict], start: float, end: float, key: str = "t") -> list[dict]:
    return [r for r in data if start <= r.get(key, 0) <= end]


def summarise(run: Path, skip: float, tail: float) -> dict:
    meta = json.loads((run / "run.json").read_text()) if (run / "run.json").exists() else {}
    started = meta.get("started", 0) * 1000
    ended = meta.get("ended", 0) * 1000
    ramp = meta.get("ramp", 0)
    w0, w1 = started + (ramp + skip) * 1000, ended - tail * 1000
    out: dict = {"label": meta.get("label", run.name), "n": meta.get("n"), "window_s": round((w1 - w0) / 1000)}

    probe = window(rows(run / "probe.jsonl"), w0, w1)
    if probe:
        out["control_plane"] = {
            "cpu_pct_mean": mean([r["cpu_pct"] for r in probe]), "cpu_pct_p95": pct([r["cpu_pct"] for r in probe], 95),
            "rss_mb_start": probe[0]["rss_mb"], "rss_mb_end": probe[-1]["rss_mb"], "heap_mb_end": probe[-1]["heap_mb"],
            "loop_p99_ms_mean": mean([r["loop_ms"]["p99"] for r in probe]), "loop_max_ms": max(r["loop_ms"]["max"] for r in probe),
            "tx_per_s": mean([r["tx_per_s"] for r in probe]),
            "tx_ms_p50": mean([r["tx_ms"]["p50"] for r in probe if r["tx_ms"]]), "tx_ms_p99": pct([r["tx_ms"]["p99"] for r in probe if r["tx_ms"]], 95),
            "checkpoint_ms_p50": mean([r["checkpoint_ms"]["p50"] for r in probe if r["checkpoint_ms"]]),
            "checkpoint_ms_p99": pct([r["checkpoint_ms"]["p99"] for r in probe if r["checkpoint_ms"]], 95),
            "checkpoint_kb_start": round(probe[0]["checkpoint_bytes"] / 1024), "checkpoint_kb_end": round(probe[-1]["checkpoint_bytes"] / 1024),
            "statements_per_s": {k: mean([r["statements_per_s"].get(k, 0) for r in probe]) for k in sorted({k for r in probe for k in r["statements_per_s"]})},
            "query_errors": probe[-1]["query_errors"], "rollbacks": probe[-1]["rollbacks"],
        }
    pg = window(rows(run / "pg.jsonl"), w0, w1)
    if pg:
        hours = max(1e-9, (pg[-1]["t"] - pg[0]["t"]) / 3.6e6)
        out["postgres"] = {"commits_per_s": mean([r.get("commits_per_s") for r in pg]), "inserts_per_s": mean([r.get("inserts_per_s") for r in pg]),
                           "updates_per_s": mean([r.get("updates_per_s") for r in pg]), "wal_kb_per_s": mean([r.get("wal_kb_per_s") for r in pg]),
                           "db_mb_start": pg[0]["db_mb"], "db_mb_end": pg[-1]["db_mb"], "db_growth_mb_per_h": round((pg[-1]["db_mb"] - pg[0]["db_mb"]) / hours, 1),
                           "largest_tables": dict(list(pg[-1]["tables"].items())[:6])}
    sysrows = window(rows(run / "sys.jsonl"), w0, w1)
    if sysrows:
        groups = {}
        for name in ("runtime", "livekit", "worker", "postgres", "agents", "media"):
            vals = [r[name] for r in sysrows if name in r]
            if vals:
                groups[name] = {"cpu_pct_mean": mean([v["cpu_pct"] for v in vals]), "cpu_pct_p95": pct([v["cpu_pct"] for v in vals], 95),
                                "rss_mb_end": vals[-1]["rss_mb"]}
        out["processes"] = groups
        out["host_cpu_pct_mean"] = mean([r["host_cpu_pct"] for r in sysrows])
        sfu = [r["sfu_mbps"] for r in sysrows if "sfu_mbps" in r]
        if sfu:
            out["sfu_mbps"] = {"in_mean": mean([s["in"] for s in sfu]), "out_mean": mean([s["out"] for s in sfu])}
        out["net_mbps"] = {"tx_mean": mean([r["net_mbps"]["tx"] for r in sysrows]), "rx_mean": mean([r["net_mbps"]["rx"] for r in sysrows])}
    workers = []
    for path in sorted(run.glob("worker-*.jsonl")):
        data = window(rows(path), w0, w1)
        if not data:
            continue
        det: dict = {}
        for r in data:
            for k, v in r.get("detectors", {}).items():
                det.setdefault(k, []).append(v)
        workers.append({"shard": path.stem, "cpu_pct_mean": mean([r["cpu_pct"] for r in data]), "rss_mb_end": data[-1]["rss_mb"],
                        "tracks": data[-1]["tracks"], "samples_per_s": mean([r["delta"].get("samples", 0) / 10 for r in data]),
                        "tier1_frames_per_s": mean([r["delta"].get("tier1.frames", 0) / 10 for r in data]),
                        "findings": sum(r["delta"].get("findings", 0) for r in data), "outbox": data[-1]["outbox"],
                        "detectors": {k: {"calls_per_s": mean([x["calls_per_s"] for x in v]), "ms_per_call": mean([x["ms_per_call"] for x in v]),
                                          "busy_pct": mean([x["busy_pct"] for x in v])} for k, v in det.items()}})
    if workers:
        out["workers"] = workers
    media = []
    for path in sorted(run.glob("media-[0-9]*.jsonl")):
        data = [r for r in window(rows(path), w0, w1) if r.get("kind") == "stats"]
        if data:
            media.append({"proc": path.stem, "cpu_pct_mean": mean([r["cpu_pct"] for r in data]), "rss_mb_end": data[-1]["rss_mb"],
                          "tracks": data[-1]["tracks"], "counters": data[-1]["counters"]})
    if media:
        out["media"] = media
    summary = run / "agents.summary.json"
    if summary.exists():
        s = json.loads(summary.read_text())
        out["agents"] = {"counters": s["counters"], "histograms": s["histograms"], "consoles": s.get("consoles")}
    # Pipeline latency: join the media injection log (publish time) with the observer.
    injects = {}
    for path in run.glob("media-[0-9]*.jsonl"):
        for r in rows(path):
            if r.get("kind") == "inject" and r.get("phase") == "start":
                injects[(r["index"], r["at"])] = r["t"]
    lat = []
    for r in rows(run / "latency.jsonl"):
        if r.get("kind") != "latency":
            continue
        published = injects.get((r["index"], r["at"]))
        lat.append({"index": r["index"], "type": r["type"], "published": published,
                    "to_worker_sample_ms": r["flag_started_at"] - published if published and r["flag_started_at"] else None,
                    # Stored: the flag readable through the API (observer polls every 250 ms per session).
                    "to_stored_ms": r["flag_seen_at"] - published if published and r.get("flag_seen_at") else None,
                    "to_queue_item_ms": r["stored_at"] - published if published and r["stored_at"] else None,
                    "to_console_ms": r["console_at"] - published if published and r["console_at"] else None,
                    "stored_to_console_ms": r["console_at"] - r["stored_at"] if r["console_at"] and r["stored_at"] else None,
                    "detected": bool(r["flag_started_at"])})
    if lat:
        out["latency"] = {"events": lat, "summary": {k: {"p50": pct([x[k] for x in lat if x[k] is not None], 50),
                                                         "p95": pct([x[k] for x in lat if x[k] is not None], 95),
                                                         "max": pct([x[k] for x in lat if x[k] is not None], 100),
                                                         "n": len([x for x in lat if x[k] is not None])}
                                                     for k in ("to_worker_sample_ms", "to_stored_ms", "to_queue_item_ms", "to_console_ms", "stored_to_console_ms")}}
    return out


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("runs", nargs="+")
    parser.add_argument("--skip", type=float, default=60)
    parser.add_argument("--tail", type=float, default=20)
    args = parser.parse_args()
    for run in args.runs:
        for path in sorted(glob.glob(run)):
            result = summarise(Path(path), args.skip, args.tail)
            (Path(path) / "summary.json").write_text(json.dumps(result, indent=1))
            print(json.dumps(result, indent=1))


if __name__ == "__main__":
    main()
