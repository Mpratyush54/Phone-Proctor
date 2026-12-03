"""Cost per 500-candidate exam and per month, step by step, from the measured per-candidate figures
(docs/capacity-evidence/<run>/derived.json) and the captured prices (docs/capacity-evidence/prices-*.txt).

    python loadtest/cost_model.py [--evidence docs/capacity-evidence] [--candidates 500] [--hours 3] [--exams 20]

Prints every input with its source and every step of the arithmetic (docs/capacity-and-cost.md §9).
"""

from __future__ import annotations

import argparse
import json
import math
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def main() -> None:
    p = argparse.ArgumentParser()
    p.add_argument("--evidence", default=str(ROOT / "docs" / "capacity-evidence"))
    p.add_argument("--candidates", type=int, default=500)
    p.add_argument("--hours", type=float, default=3.0)
    p.add_argument("--setup-hours", type=float, default=1.0)
    p.add_argument("--exams", type=int, default=20)
    p.add_argument("--headroom", type=float, default=0.8, help="target utilisation of the measured capacity")
    p.add_argument("--worker-run", default="c500", help="run whose AI worker figure (unsaturated) is used")
    p.add_argument("--sfu-run", default="c500")
    p.add_argument("--cp-type", default="c7i.large", help="c500: 33 %% of one core on c7i.large")
    p.add_argument("--worker-ms", type=float, default=None, help="override the worker's ms per candidate-second (projection)")
    a = p.parse_args()
    ev = Path(a.evidence)
    w = json.loads((ev / a.worker_run / "derived.json").read_text())["ai_worker"]
    s = json.loads((ev / a.sfu_run / "derived.json").read_text())["livekit"]

    # Prices: AWS Price List API / spot price history, captured in prices-ec2.txt and prices-other.txt.
    od = {"c7i.large": 0.08925, "c7i.xlarge": 0.1785, "c7i.2xlarge": 0.357, "c7i.4xlarge": 0.714}
    spot = {"c7i.large": 0.0396, "c7i.xlarge": 0.0640, "c7i.2xlarge": 0.1346, "c7i.4xlarge": 0.2476}  # cheapest AZ, 29 Nov 2026
    egress_gb, ebs_gb_month, ipv4_h, s3_gb_month = 0.1093, 0.0912, 0.005, 0.025
    inr = 93.35  # USD->INR, RBI/FBIL reference rate of 19 Nov 2026 (carried over from the 28 Nov campaign)
    N, H, billed = a.candidates, a.hours, a.hours + a.setup_hours
    out = []
    say = out.append

    say(f"Inputs: {N} candidates, {H} h exam + {a.setup_hours} h setup = {billed} h billed; utilisation target {a.headroom:.0%}.")
    # AI worker
    ms = a.worker_ms or w["cpu_ms_per_candidate_second"]
    if a.worker_ms:
        say(f"AI worker figure overridden: {ms} ms per candidate-second (projection, not measured in {a.worker_run})")
    per_vcpu = 1000 / ms
    vcpus = N * ms / 1000 / a.headroom
    wk_n = math.ceil(vcpus / 8)
    say(f"AI worker ({a.worker_run}, {w['watched_candidates']} watched, not saturated): {ms} ms CPU per candidate-second "
        f"=> {per_vcpu:.2f} candidates per vCPU; {N} x {ms} ms / 1000 / {a.headroom} = {vcpus:.1f} vCPU => {wk_n} x c7i.2xlarge (8 vCPU)")
    # SFU (simulcast adds ~25 % ingest; method limit (1) in section 1)
    cores_sfu = N * s["cores_per_media_candidate"] * 1.25 / a.headroom
    ingest = N * s["ingest_mbps_per_media_candidate"] * 1.25
    lk_type = "c7i.xlarge" if cores_sfu <= 4 * 0.9 else "c7i.2xlarge" if cores_sfu <= 8 * 0.9 else "c7i.4xlarge"
    say(f"LiveKit ({a.sfu_run}): {s['cores_per_media_candidate']} cores per candidate x {N} x 1.25 (simulcast) / {a.headroom} = {cores_sfu:.2f} cores, "
        f"ingest {N} x {s['ingest_mbps_per_media_candidate']} x 1.25 = {ingest:.0f} Mbit/s => {lk_type}")
    fleet = [("control plane + PostgreSQL (one host, as measured)", a.cp_type, 1, "od"), ("LiveKit", lk_type, 1, "od"), ("AI workers", "c7i.2xlarge", wk_n, "spot")]
    hourly_od = sum(od[t] * n for _, t, n, _ in fleet)
    hourly_mix = sum((spot[t] if m == "spot" else od[t]) * n for _, t, n, m in fleet)
    hosts = sum(n for *_, n, _m in [(x[0], x[1], x[2], x[3]) for x in fleet])
    ipv4 = hosts * ipv4_h
    say("Compute per hour:")
    for name, t, n, m in fleet:
        say(f"  {name}: {n} x {t} x ${od[t]} on-demand = ${n * od[t]:.4f}" + (f"; spot {n} x ${spot[t]} = ${n * spot[t]:.4f}" if m == "spot" else ""))
    say(f"  public IPv4: {hosts} x ${ipv4_h} = ${ipv4:.3f}")
    say(f"  total per hour: on-demand ${hourly_od + ipv4:.3f}; mixed (spot workers) ${hourly_mix + ipv4:.3f}")
    comp_od, comp_mix = (hourly_od + ipv4) * billed, (hourly_mix + ipv4) * billed
    say(f"Compute per exam: x {billed} h = on-demand ${comp_od:.2f}; mixed ${comp_mix:.2f}")
    # Bandwidth
    proctor_mbps = 0.075  # one proctor per 25 candidates on the lowest layer + one focused view (assumption, section 9)
    proctor_gb = N * proctor_mbps * H * 3600 / 8 / 1000
    down_mb_h = 2.1  # measured: control-plane host transmit at 500 candidates (c500 hosts.cp.net_tx_mbps 2.31 Mbit/s / 500)
    down_gb = N * down_mb_h * H / 1000
    say(f"Proctor egress: {N} x {proctor_mbps} Mbit/s x {H} h x 3600 / 8 / 1000 = {proctor_gb:.1f} GB x ${egress_gb} = ${proctor_gb * egress_gb:.2f}")
    say(f"Candidate downlink: {N} x {down_mb_h} MB/h x {H} h / 1000 = {down_gb:.2f} GB x ${egress_gb} = ${down_gb * egress_gb:.2f}")
    check_gb, flagged_gb = N * 2.3 / 1000, N * 0.2 * (2.3 + 4) / 1000
    st = check_gb * s3_gb_month * 3 + flagged_gb * s3_gb_month * 12
    say(f"Evidence: check {N} x 2.3 MB = {check_gb:.2f} GB x ${s3_gb_month} x 3 months + flagged {N} x 20% x 6.3 MB = {flagged_gb:.2f} GB x ${s3_gb_month} x 12 = ${st:.2f}")
    ebs = hosts * 16 * ebs_gb_month * billed / 730
    say(f"EBS: {hosts} x 16 GB x ${ebs_gb_month} x {billed} h / 730 h = ${ebs:.3f}")
    var = proctor_gb * egress_gb + down_gb * egress_gb + st + ebs
    for label, comp in (("mixed (spot workers)", comp_mix), ("all on-demand", comp_od)):
        total = comp + var
        say(f"Per exam, {label}: ${comp:.2f} + ${var:.2f} = ${total:.2f} (INR {total * inr:,.0f}); per candidate-hour ${total / (N * H):.4f} (INR {total * inr / (N * H):.2f})")
    month_comp = a.exams * comp_mix
    month_var = a.exams * (proctor_gb + down_gb) * egress_gb
    steady_storage = a.exams * (check_gb * 3 + flagged_gb * 12) * s3_gb_month
    always_on = od["c7i.large"] * 730 + 50 * ebs_gb_month
    month = month_comp + month_var + steady_storage + always_on
    say(f"Monthly ({a.exams} exams): compute {a.exams} x ${comp_mix:.2f} = ${month_comp:.1f}; egress {a.exams} x ${(proctor_gb + down_gb) * egress_gb:.2f} = ${month_var:.1f}; "
        f"evidence steady state ${steady_storage:.1f}; always-on control plane c7i.large x 730 h + 50 GB gp3 = ${always_on:.1f}; total ${month:.0f} (INR {month * inr:,.0f})")
    print("\n".join(out))


if __name__ == "__main__":
    main()
