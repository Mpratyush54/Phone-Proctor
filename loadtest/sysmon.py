"""Process, host and SFU sampler for load tests (psutil + LiveKit's Prometheus endpoint).

    python loadtest/sysmon.py --out out/sys.jsonl --every 5 \
        --proc runtime=node.*runtime --proc livekit=livekit-server --proc worker=ai_worker|worker_shard \
        --proc postgres=postgres [--prom http://127.0.0.1:6789/metrics]

Per named group: CPU % (of one core, summed over matching processes and their children) and RSS.
Host: CPU %, memory used, network bytes per second per direction (non-loopback interfaces; on
Windows loopback traffic is invisible to the OS counters, so SFU bandwidth comes from LiveKit's
own byte counters via --prom: livekit_packet_bytes{direction=...}).
"""

from __future__ import annotations

import argparse
import json
import re
import time
import urllib.request
from pathlib import Path

import psutil


def matching(patterns: dict[str, re.Pattern]) -> dict[str, list[psutil.Process]]:
    found: dict[str, list[psutil.Process]] = {name: [] for name in patterns}
    for proc in psutil.process_iter(["name", "cmdline"]):
        try:
            line = " ".join(proc.info["cmdline"] or []) or proc.info["name"] or ""
        except (psutil.Error, TypeError):
            continue
        for name, pattern in patterns.items():
            if pattern.search(line) and "sysmon.py" not in line:
                found[name].append(proc)
    return found


def prom_bytes(url: str) -> dict[str, float]:
    """Sum LiveKit byte/packet counters by direction (and the subscriber/publisher room counts)."""
    out: dict[str, float] = {}
    try:
        text = urllib.request.urlopen(url, timeout=3).read().decode()
    except Exception:
        return out
    for line in text.splitlines():
        if line.startswith("#"):
            continue
        m = re.match(r'^(livekit_[a-z_]+)(\{[^}]*\})?\s+([0-9.eE+-]+)$', line)
        if not m:
            continue
        name, labels, value = m.group(1), m.group(2) or "", float(m.group(3))
        direction = re.search(r'direction="([a-z]+)"', labels)
        key = name + (":" + direction.group(1) if direction else "")
        if name in ("livekit_packet_bytes", "livekit_packet_total", "livekit_nack_total", "livekit_participant_total",
                    "livekit_track_published_total", "livekit_track_subscribed_total", "livekit_room_total", "livekit_forward_latency"):
            out[key] = out.get(key, 0.0) + value
    return out


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--out", required=True)
    parser.add_argument("--every", type=float, default=5.0)
    parser.add_argument("--proc", action="append", default=[], help="name=regex over the command line")
    parser.add_argument("--prom", default=None)
    parser.add_argument("--duration", type=float, default=1e9)
    args = parser.parse_args()
    patterns = {spec.split("=", 1)[0]: re.compile(spec.split("=", 1)[1], re.I) for spec in args.proc}
    Path(args.out).parent.mkdir(parents=True, exist_ok=True)
    cores = psutil.cpu_count()
    prev_net = psutil.net_io_counters(pernic=True)
    prev_prom = prom_bytes(args.prom) if args.prom else {}
    prev_t = time.monotonic()
    tracked: dict[int, psutil.Process] = {}
    psutil.cpu_percent()
    end = time.monotonic() + args.duration
    with open(args.out, "a") as out:
        while time.monotonic() < end:
            groups = matching(patterns)
            for procs in groups.values():
                for proc in procs:
                    try:
                        family = [proc, *proc.children(recursive=True)]
                    except psutil.Error:
                        continue
                    for p in family:
                        if p.pid not in tracked:
                            tracked[p.pid] = p
                            try:
                                p.cpu_percent()
                            except psutil.Error:
                                pass
            time.sleep(args.every)
            now = time.monotonic()
            dt = now - prev_t
            prev_t = now
            row: dict = {"t": int(time.time() * 1000), "host_cpu_pct": psutil.cpu_percent(), "cores": cores,
                         "host_mem_used_mb": round(psutil.virtual_memory().used / 1048576)}
            for name, procs in groups.items():
                cpu = rss = 0.0
                count = 0
                seen: set[int] = set()
                for proc in procs:
                    try:
                        family = [proc, *proc.children(recursive=True)]
                    except psutil.Error:
                        family = [proc]
                    for p in family:
                        if p.pid in seen:
                            continue
                        seen.add(p.pid)
                        try:
                            cpu += (tracked.get(p.pid) or p).cpu_percent()
                            rss += p.memory_info().rss
                            count += 1
                        except psutil.Error:
                            pass
                row[name] = {"cpu_pct": round(cpu, 1), "rss_mb": round(rss / 1048576), "procs": count}
            net = psutil.net_io_counters(pernic=True)
            sent = recv = 0
            for nic, c in net.items():
                if nic.lower().startswith(("lo", "loopback")) or nic not in prev_net:
                    continue
                sent += c.bytes_sent - prev_net[nic].bytes_sent
                recv += c.bytes_recv - prev_net[nic].bytes_recv
            prev_net = net
            row["net_mbps"] = {"tx": round(sent * 8 / dt / 1e6, 2), "rx": round(recv * 8 / dt / 1e6, 2)}
            if args.prom:
                prom = prom_bytes(args.prom)
                rates = {}
                for key, value in prom.items():
                    if key.startswith(("livekit_packet_bytes", "livekit_packet_total", "livekit_nack_total")):
                        rates[key] = round((value - prev_prom.get(key, value)) / dt, 1)
                    else:
                        rates[key] = value
                row["sfu"] = rates
                if "livekit_packet_bytes:incoming" in rates:
                    row["sfu_mbps"] = {"in": round(rates["livekit_packet_bytes:incoming"] * 8 / 1e6, 2),
                                       "out": round(rates.get("livekit_packet_bytes:outgoing", 0) * 8 / 1e6, 2)}
                prev_prom = prom
            out.write(json.dumps(row) + "\n")
            out.flush()


if __name__ == "__main__":
    main()
