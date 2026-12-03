"""Compact, committable evidence for an AWS run (docs/capacity-evidence/<label>/), with the derived
per-candidate figures used in docs/capacity-and-cost.md and how each was computed.

    python loadtest/evidence.py loadtest/out/aws-c250 [more runs] [--dest docs/capacity-evidence]

Run analyze_aws.py (and faults_report.py for a fault run) first. Copies run.json, summary.json,
the generators' summaries, verify.json, outcomes (without the per-episode list), the state
breakdown and faults_report.json, and writes derived.json: every figure with its inputs and formula.
"""

from __future__ import annotations

import argparse
import json
import shutil
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from ai_worker.shard import shard_of  # noqa: E402


def load(path: Path):
    return json.loads(path.read_text()) if path.exists() else None


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("runs", nargs="+")
    parser.add_argument("--dest", default=str(ROOT / "docs" / "capacity-evidence"))
    args = parser.parse_args()
    for run in map(Path, args.runs):
        meta = load(run / "run.json")
        summary = load(run / "summary.json")
        label = meta["label"]
        dest = Path(args.dest) / label
        dest.mkdir(parents=True, exist_ok=True)
        for src, name in ((run / "run.json", "run.json"), (run / "summary.json", "summary.json"), (run / "faults_report.json", "faults_report.json"),
                          (run / "gen1" / "agents-gen1.summary.json", "agents-gen1.summary.json"), (run / "gen2" / "agents-gen2.summary.json", "agents-gen2.summary.json"),
                          (run / "gen1" / "verify.json", "verify.json"), (run / "cp" / "state_breakdown.json", "state_breakdown.json"),
                          (run / "faults.jsonl", "faults.jsonl")):
            if src.exists() and src.stat().st_size:
                shutil.copy(src, dest / name)
        outcomes = load(run / "cp" / "outcomes.json")
        if outcomes:
            outcomes["findings"].pop("episodes", None)
            outcomes["timeline"].pop("events", None)
            (dest / "outcomes.json").write_text(json.dumps(outcomes, indent=1))
        fixture = load(run / "cp" / "fixture.json")
        n = meta["n"]
        media_n = int(meta.get("media_n") or n)
        impaired = int(meta.get("impaired") or 0)
        media_idx = list(range(media_n)) + list(range(n - impaired, n))
        total, running = int(meta["shards_total"]), int(meta["shards_run"])
        watched = sum(1 for i in set(media_idx) if shard_of(fixture["candidates"][i]["session_id"], total) < running)
        injected_watched = sorted({i for i in range(int(meta.get("live_phone", 4))) if shard_of(fixture["candidates"][i]["session_id"], total) < running})
        d: dict = {"label": label, "window_s": summary.get("window_s"),
                   "window_note": "steady state: from start + ramp + 60 s to the end of the run - 20 s (analyze.py summarise)"}
        cp = summary.get("control_plane") or {}
        procs = summary.get("processes") or {}
        hosts = summary.get("hosts") or {}
        ag = (summary.get("agents") or {}).get("histograms") or {}
        cpu = procs.get("runtime", {}).get("cpu_pct_mean")
        d["control_plane"] = {
            "candidates": n, "runtime_cpu_pct_of_one_core": cpu, "runtime_rss_mb_end": procs.get("runtime", {}).get("rss_mb_end"),
            "cpu_ms_per_candidate_second": round(cpu * 10 / n, 3) if cpu is not None else None,
            "cpu_formula": "runtime_cpu_pct_of_one_core / 100 * 1000 ms / candidates",
            "write_batches_per_s": cp.get("tx_per_s"), "batch_ms_p50": cp.get("tx_ms_p50"), "batch_ms_p99_p95": cp.get("tx_ms_p99"),
            "event_ack_ms": ag.get("ack"), "answer_save_ms": ag.get("save"), "poll_ms": ag.get("poll"), "join_ms": ag.get("join"),
            "host_cpu_pct_mean_2vcpu": hosts.get("cp", {}).get("cpu_pct_mean"), "host_mem_used_mb_end": hosts.get("cp", {}).get("mem_used_mb_end"),
            "source": "cp/probe.jsonl (probe.mjs), cp/sys-cp.jsonl (sysmon.py), gen1/agents-gen1.summary.json",
        }
        pg = summary.get("postgres") or {}
        d["postgres"] = {**{k: pg.get(k) for k in ("commits_per_s", "inserts_per_s", "updates_per_s", "wal_kb_per_s", "db_mb_start", "db_mb_end", "db_growth_mb_per_h")},
                         "postgres_cpu_pct_of_one_core": procs.get("postgres", {}).get("cpu_pct_mean"), "source": "cp/pg.jsonl (pgstat.ts), cp/sys-cp.jsonl"}
        lk = procs.get("livekit", {})
        sfu = summary.get("sfu_mbps") or {}
        lk_media = len(set(media_idx))
        d["livekit"] = {"media_candidates": lk_media, "cpu_pct_of_one_core": lk.get("cpu_pct_mean"), "rss_mb_end": lk.get("rss_mb_end"),
                        "ingest_mbps": sfu.get("in_mean"), "egress_mbps": sfu.get("out_mean"),
                        "cores_per_media_candidate": round(lk["cpu_pct_mean"] / 100 / lk_media, 5) if lk.get("cpu_pct_mean") else None,
                        "ingest_mbps_per_media_candidate": round(sfu["in_mean"] / lk_media, 3) if sfu.get("in_mean") else None,
                        "formula": "LiveKit process CPU / 100 / media candidates; LiveKit byte counters (prometheus) / media candidates",
                        "source": "lk/sys-lk.jsonl (sysmon.py --prom)"}
        workers = summary.get("workers") or []
        if workers:
            cores = sum(w["cpu_pct_mean"] for w in workers) / 100
            samples = sum(w["samples_per_s"] for w in workers)
            expected = watched * 2 * float(meta.get("sample_fps", 1))
            det: dict = {}
            for w in workers:
                for k, v in w["detectors"].items():
                    slot = det.setdefault(k, {"calls_per_s": 0.0, "busy_ms_per_s": 0.0})
                    slot["calls_per_s"] += v["calls_per_s"]
                    slot["busy_ms_per_s"] += v["calls_per_s"] * v["ms_per_call"]
            d["ai_worker"] = {"shards": f"{running} of {total} (one process per vCPU, c7i.xlarge)", "watched_candidates": watched,
                              "watched_formula": "media candidates whose session hashes (ai_worker.shard.shard_of) to a running shard",
                              "cpu_cores_total": round(cores, 2), "host_cpu_pct_mean": hosts.get("wk", {}).get("cpu_pct_mean"),
                              "cpu_ms_per_candidate_second": round(cores * 1000 / watched, 1) if watched else None,
                              "cpu_formula": "sum of shard process CPU (psutil, all threads incl. WebRTC decoding) * 1000 ms / watched candidates",
                              "rss_mb_total_end": sum(w["rss_mb_end"] for w in workers),
                              "tier0_samples_per_s": round(samples, 2), "tier0_samples_expected_per_s": expected,
                              "saturated": samples < 0.9 * expected,
                              "detectors_wall_ms_per_s": {k: {"calls_per_s": round(v["calls_per_s"], 2), "ms_per_call": round(v["busy_ms_per_s"] / v["calls_per_s"], 1) if v["calls_per_s"] else None,
                                                              "busy_ms_per_s": round(v["busy_ms_per_s"], 1)} for k, v in sorted(det.items())},
                              "note": "detector times are wall time inside the call (include waiting for the CPU when the host is saturated)",
                              "source": "wk/worker-*.jsonl (worker_shard.py), wk/sys-wk.jsonl"}
        if summary.get("latency"):
            d["pipeline_latency"] = {"injected_candidates_watched": injected_watched, **summary["latency"]["summary"],
                                     "source": "gen1/latency.jsonl (latency.ts) joined with gen1/media-gen1-*.jsonl inject rows (analyze.py)"}
        d["generators"] = {r: hosts.get(r) for r in ("gen1", "gen2")}
        (dest / "derived.json").write_text(json.dumps(d, indent=1))
        print(json.dumps(d, indent=1))


if __name__ == "__main__":
    main()
