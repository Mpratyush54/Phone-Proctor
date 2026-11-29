# Capacity, cost and pipeline measurements

Campaign of 28 November 2026. Primary measurements are on `phase0/hardening` at **09ac805**
(group commit, PostgreSQL recovery, hot standby) plus the commits on branch `loadtest/capacity`;
an earlier pass on **fe32503** (before group commit) is kept for comparison. Everything was
measured with the harness in `loadtest/` against the real control plane, PostgreSQL 16, LiveKit
1.13.11 and the Python AI worker, on this development machine (8 cores, Windows 11) and on EC2 in
ap-south-1. All data is synthetic (drawn faces, generated names). Raw results are in
`loadtest/out/` (git-ignored); the numbers below come from each run's `summary.json`.

> **Measured on 09ac805.** Every control-plane number in sections 1–10 (CPU, write latency,
> state size, checkpoint and PostgreSQL write rates, the instance table and the cost model) was
> measured on **09ac805**, before #91 replaced the whole-state checkpoint with an incremental one
> (`control_state`, one row per changed entry) and before the #127 fixes (automatic resume after a
> clean reconnect, connection limit, worker sharding and sampled decoding). F1 and the state-growth
> figures in particular describe the old checkpoint. The harness has since been updated for the
> current server (consent at provisioning, `POST /candidate/open`); local re-measurements on the
> current branch are in section 12. The AWS runs have not been repeated on it.

## Headline

* **09ac805 carries 100 candidates comfortably and 250 at its limit on a c7i.large control plane.**
  At 100: every candidate joined, started and submitted; event ack p50 194 ms / p95 579 ms, answer
  save p50 194 ms / p95 579 ms, control plane 63 % of one core. At 250: all 250 started and 243 of
  250 submitted, but the control plane sat at 100 % of its core, saves were p50 1.15 s / p95 4.6 s
  and 14 % of saves were refused with 503 (retried by the page). At 500 every candidate started, but the control plane was CPU-bound from
  the start: saves p50 3.3 s / p95 6.9 s, 67 % of saves and 59 % of events refused with 503 and
  retried, 267 of 500 submissions accepted in the run window — 500 does not hold.
  Before group commit (fe32503) the same platform did not hold 100: saves took 8 s after three
  minutes, and at 250 and 500 most candidates never got into the exam.
* **The remaining control-plane limit is that a batch still serialises the whole state once per
  job** (`server/src/db/checkpoint.ts:445`, plus `:464` for the checkpoint body), and the state
  grows with the exam (2 → 9 MB in 10 minutes at 100 candidates, 4 → 13 MB at 250). Cost per write
  therefore rises during an exam; see F1.
* **Crash found and fixed: the checkpoint row's dead TOAST chunks fill the disk in minutes**
  (F2). On 09ac805 with default autovacuum, 100 candidates filled a 16 GB volume in 6.5 minutes and
  every write failed. Migration `023_checkpoint_vacuum.sql` (written as 022 on the campaign branch) keeps the table at
  0.07–0.4 GB.
* **Crash found and fixed: the AI worker loaded Tier 1 models per track** (F3), ~80 MB each; 4
  worker processes on an 8 GB host were OOM-killed in a loop. Fixed in this branch.
* **The AI worker is the most expensive tier**: ≈ 6–8 candidates per core today, decode-bound
  (every frame of every subscribed video track is decoded and converted, now including the
  1280×720 screen share), ≈ 80 MB of RAM per watched candidate.
* **No acknowledged answer was lost in any run**, including across a control-plane SIGKILL and a
  PostgreSQL restart: 0 of 8 939 acknowledged answers read back before submitting (7 698 on
  09ac805) and 0 of 1 238 written answers checked after submission against the stored results.
* **The soak shows the state, and with it the cost of every write, still growing after 45
  minutes** at 50 candidates (checkpoint 0.2 → 10.3 MB, control plane CPU 3 → 46–70 %, write
  latency p50 115 → 217 ms, WAL 0.5 → 49 MB/s). A 3-hour exam is the case to size for (§5).
* Media is cheap: ≈ 1.2 Mbit/s per candidate into the SFU, ≈ 0.42 SFU cores per 100 Mbit/s of
  ingest with equal egress; one c7i.xlarge LiveKit forwarded 258 Mbit/s in and 260 out at 22 % of
  the host.
* Cost (fixed build, mixed spot/on-demand): ≈ **$12.9 (₹1 203) per 500-candidate 3-hour exam,
  $0.0086 (₹0.80) per candidate-hour**, ≈ $326 (₹30 430) a month for 20 such exams. Bandwidth to
  proctors is the largest variable item.

**Status of the AWS work.** All AWS runs on 09ac805 (100, 250, 500, fault injection with
network impairment, a control-plane-only soak at 50) used the fleet
launched at 06:16–06:18 UTC. The owner's AWS CLI session expired during the campaign; the
runs continued over SSH (no AWS API needed) and the hosts terminate themselves at launch + 180
minutes. Sections marked **pending AWS run** were not measured on 09ac805.

---

## 1. How it was measured

### Harness (`loadtest/`)

| Piece | What it does |
|---|---|
| `provision.ts` | Creates a synthetic exam over the public API (dev login): camera, screen, microphone, paired phone, LiveKit; a 40-question paper (30 choice, 10 written) for 180 min; N enrolments with laptop and phone credentials. On 09ac805 the policy sets `prechecks: false`: the secure default (#118) refuses EXAM_START until every pre-exam check has passed, and this campaign measures the exam itself (`--prechecks 1` keeps them). |
| `agents.ts` | N candidates over the real protocols. Gateway: `hello` → `resume` → `agent-status READY` (desktop-v1), heartbeat every 5 s, events every 10 s ± 50 % with WAL replay of unacknowledged events after a reconnect, command receipts, status re-sent after a refused status. Candidate page: desktop proof (renewed every 15 min), access code minted with the staff cookie, `join`, poll `GET /candidate/assessment` every 4.5–6 s, move to the next question about once a minute (questions open in order on 09ac805), autosave every 20 s ± 50 %, submit at the end. Staff: EXAM_START per candidate when ready, EXAM_RESUME after a reconnect left it DEGRADED. Consoles subscribe to `exam.deltas`, `exam.queue`, `livedesk`. Before submitting, every acknowledged answer is read back. |
| `verify.ts` | After submission: every written answer acknowledged in the ledger must be among that candidate's stored written answers (`GET /exams/:id/results/:enrollment`). |
| `media.py` | Two LiveKit participants per candidate with the identities the control plane issues: webcam 640×480 15 fps (~600 kbit/s), screen 1280×720 5 fps (~115 kbit/s), optional microphone, phone 640×480 15 fps (~500 kbit/s). Pre-encoded VP8 from `gen_clips.py` via `EncodedVideoSource` (no encoding on the generator); the first K phones encode live frames with the session's real screen-code QR. Injections switch a webcam to an empty-room or two-face clip at the next keyframe and log the first switched frame. Staff viewers subscribe to 25 webcams each. |
| `worker_shard.py` | The product AI worker as one shard of several (hash of session id, auto-subscribe off), OpenCV pinned to one thread, per-detector call counts and milliseconds, CPU and RSS every 10 s. |
| `latency.ts` | Console-like observer: subscribed to `exam.queue`, re-reads the queue on every push hint, polls the injected sessions' timelines. |
| `probe.mjs`, `pgstat.ts`, `sysmon.py` | Control-plane preload (CPU, memory, event-loop delay, write batches and their latency, checkpoint statement and size, rows per table); PostgreSQL commits/rows/WAL/sizes; processes, hosts and LiveKit's byte/packet counters. |
| `run_local.py`, `aws/pp.sh`, `aws/campaign.sh`, `aws/faults.sh` | Local single-host runs with optional faults; the EC2 runner (tagged, self-terminating hosts), the unattended campaign and the fault schedule. `analyze.py`, `analyze_aws.py`, `faults_report.py`, `checkpoint_breakdown.ts`, `bench_models.py` summarise. |

Method limits: (1) pre-encoded tracks cannot use simulcast (LiveKit's SDK refuses it for
pre-encoded sources), so each track is one layer at the top bitrate; simulcast adds ~25 % ingest
and the cost model applies it. (2) Phones without the live QR show no screen code, so each such
candidate opens one `SCREEN_CODE_MISSING` episode after 45 s, which raises its risk and keeps
Tier 1 at its budget — a realistic worst case for Tier 1. (3) Pre-encoded publishers do not adapt
bitrate to congestion (matters only for the impaired candidates). (4) Media was capped at 100
real candidates per run by the account's EC2 quota (8 spot + 8 on-demand vCPUs; increase
requests are pending); the control-plane load always used the full N, and `lk load-test` added
pre-encoded simulcast publishers into the same room for SFU load at 250 and 500.

### AWS environment (ap-south-1b, Ubuntu 24.04, Node 22.13, PostgreSQL 16, LiveKit 1.13.11, private IPs)

| Role | Instance | Market |
|---|---|---|
| control plane + PostgreSQL (`cp`) | c7i.large (2 vCPU, 4 GiB, gp3 16 GB) | on-demand |
| LiveKit (`lk`) | c7i.xlarge | spot (in the first fleet AWS reclaimed it mid-run) |
| AI worker, 4 shard processes (`wk`) | c7i.xlarge (8 GiB) | on-demand |
| generators: agents, 100 media candidates, latency observer (`gen1`) | c7i.xlarge | spot |
| impaired candidates / `lk load-test` bulk publishers (`gen2`) | c7i.large | on-demand |

---

## 2. Per-candidate resource numbers

### Control plane

| Build / run | N in exam | CPU (1 core) | Batches/s (jobs/s) | Batch p50 / p99 | Checkpoint size | Event ack p50 / p95 | Save p50 / p95 | Saves refused |
|---|---|---|---|---|---|---|---|---|
| 09ac805 AWS c100 | 100 / 100 | 63 % | 6.8 (≈ 18) | 110 / 971 ms | 2.2 → 9.0 MB in 610 s | 194 / 579 ms | 194 / 579 ms | 0 |
| 09ac805 AWS c250 | 250 / 250 | **103 %** | 2.5 (≈ 38) | 759 / 1 328 ms | 4.1 → 13.0 MB in 458 s | 516 ms / 3.4 s | 1.15 / 4.6 s | 936 (14 %) |
| 09ac805 AWS c500 | 500 / 500 | **110 %** | 0.9 (≈ 50) | 1 139 / 1 584 ms | 6.4 → 13.0 MB in 395 s | 460 ms / 2.3 s (for the 41 % acknowledged) | 3.3 / 6.9 s | 8 277 (67 %) |
| 09ac805 local n25 (shared host) | 25 | 16 % | 3.2 | 148 / 1 015 ms | 0.6 → 2.3 MB | 259 / 866 ms | 274 / 917 ms | 0 |
| 09ac805 local cp200 (Windows disk) | 200 / 200 | 63 % | 0.5 | 2.1 / 3.5 s | 3.2 → 6.3 MB | 1.8 / 5.5 s | 3.4 / 8.2 s | 2 011 |
| fe32503 AWS a100 | 100 | 63 % | 10.4 (1 job each) | 76 / 663 ms | 2.0 → 4.3 MB | 7.7 s | — | most |
| fe32503 AWS a250 | 135 of 250 | 92 % | 8.6 | 86 / 720 ms | 2.6 → 6.2 MB | 5.8 s | 8.7 s | 3 415 |
| fe32503 AWS a500 | 125 of 500 | 94 % | 8.2 | 86 / 824 ms | 3.5 → 5.8 MB | 6.5 s | 10.9 s | 2 748 |

* Write demand: 0.10 events/s + 0.05 answer saves/s + ~0.01 other writes/s (webhooks, findings,
  proofs, commands) ≈ **0.16 jobs per candidate per second**, plus ~6 writes per candidate when
  it joins. Reads (`GET /candidate/assessment`, 0.19/s per candidate) stay fast (p50 46 ms at 100).
* CPU per job on a c7i.large core: ≈ 35 ms at 100 candidates (state 2–9 MB) and ≈ 27 ms at 250
  (4–13 MB), i.e. ≈ 3–6 ms per MB of state per job for the full serialisation plus fixed work
  (on fe32503 it was ≈ 18 ms per MB per write, with a PostgreSQL round trip each). One core
  therefore carries ≈ 30–40 jobs/s at 10–13 MB of state, against a demand of 0.16 jobs/s per
  candidate: ≈ 200–250 candidates, falling as the state grows. The state grows ≈ 80–110 bytes per
  candidate per second until the rings cap (events 50 per session, exam stream 20 000 rows). Breakdown at 200 candidates (6.8 MB sealed): events 2.2 MB,
  exam stream 1.4 MB, sessions 0.29 MB, shadows 0.22 MB, attempts 0.20 MB, raw outbox 0.18 MB.
* Memory: RSS 180–360 MB, heap ≤ 160 MB; event-loop p99 30–50 ms even at 100 % CPU (the queue,
  not the loop, is the limit). Console push: ≈ 0.7–0.8 KB/s per console, push latency 0.2–0.6 s.

### PostgreSQL

| Run | Commits/s | TOAST row inserts/s | WAL | `control_checkpoint` on disk |
|---|---|---|---|---|
| 09ac805 b100, default autovacuum | 8.0 | 14 926 | 31 MB/s | **7.1 GB after 4 min → disk full at 6.5 min** |
| 09ac805 c100, vacuum settings of migration 023 (then numbered 022) | 9.6 | 20 320 | 44 MB/s | 0.37 GB |
| 09ac805 c250, same | 5.3 | 8 727 | 19 MB/s | 0.07 GB |
| fe32503 a100, default | 11.3 | 16 949 | 36 MB/s | 8.4 GB after 5 min → disk full at 7.5 min |

The product's own rows are small: ≈ 0.6 MB per 1 000 events plus outbox, answer revisions
≈ 0.45 MB per 1 000 saves, i.e. **≈ 1.5 MB per candidate per 3-hour exam**. Everything else is the
checkpoint being rewritten (base64 ciphertext, incompressible, WAL-logged in full): WAL ≈ 20–45
MB/s, ≈ 70–160 GB per hour, which also rules out WAL archiving or a streaming replica as built.

### SFU (LiveKit 1.13.11)

| Run | Publishers | Ingest | Egress | LiveKit CPU | RSS |
|---|---|---|---|---|---|
| 09ac805 c100 | 100 candidates | 120 Mbit/s | 163 Mbit/s | 0.58 core | 1.0 GB |
| 09ac805 c250 | 100 candidates + 200 simulcast bulk | 258 Mbit/s | 260 Mbit/s | 0.88 core | 1.9 GB |
| fe32503 a250 | same | 253 Mbit/s (31.6 k pkt/s) | 254 Mbit/s | 1.03 core | 1.9 GB |

Per candidate: **1.2 Mbit/s in** (camera 593 kbit/s, phone 494, screen 110, microphone 32 when
on), ≈ 140 packets/s; ≈ **0.42 cores per 100 Mbit/s of ingest with equal egress**; ≈ 4.8 MB per
participant. With simulcast, the worker on the top layer and proctor views: ≈ 1.5 Mbit/s in,
≈ 1.6 Mbit/s out, ≈ **0.0065 SFU cores per candidate** (500 ≈ 3.2 cores, 1 000 ≈ 6.5 cores).

### AI worker

Single-core model cost (`loadtest/bench_models.py`, OpenCV 5.1, 1 thread, 640×480):

| Detector | ms/frame | frames/s per core |
|---|---|---|
| YuNet face count at 320 (Tier 0, webcam) | 12.0 | 84 |
| QR screen-code read, code present / absent (Tier 0, phone) | 25.6 / 42.5 | 39 / 24 |
| Placement comparison (ORB, Tier 0, phone) | 6.2 | 162 |
| VAD, 20 ms of audio | 0.02 | 40 000 |
| YuNet 640×480 with landmarks (Tier 1) | 41.9 | 24 |
| Head pose, solvePnP (Tier 1) | 0.22 | 4 500 |
| SFace embedding (Tier 1 identity) | 56.5 | 18 |
| NanoDet int8 (Tier 1 objects) | 73.6 | 14 |
| YOLOX (optional) | 939 | 1.1 |
| VP8 decode + RGB conversion, 640×480 | 1.86 | 538 (36 streams at 15 fps) |

Per candidate at 1 sample/s per track: Tier 0 ≈ 12 ms (webcam) + 35–50 ms (phone) ≈ 5–6 % of a
core; decoding webcam and phone in full ≈ 5.6 %; on 09ac805 the worker also subscribes the
1280×720 screen share for a stall watchdog (`ai_worker/service.py:595`, `_drain` at `:801`) and
decodes it at 5 fps (≈ 2–3 %); plus Python overhead per delivered frame. Tier 1 is a fixed
per-process budget (4 frames/s ≈ 0.3–0.5 core).

| Run | Processes / cores | Candidates watched | CPU | Samples/s (expected) | RSS per process |
|---|---|---|---|---|---|
| fe32503 a100, before the Tier 1 fix | 4 / 4 vCPU | ~100 | 4 cores | — | 3–4.7 GB, OOM-killed every ~1 min |
| fe32503 af60, fixed, OpenCV 1 thread | 4 / 4 vCPU | 60 | 3.8 cores | 16 (120) | 0.9–2.0 GB |
| 09ac805 c100 | 4 / 4 vCPU | 100 (3 video tracks each) | 3.8 cores | 16 (200) | 1.8–2.7 GB (≈ 80 MB per candidate) |
| 09ac805 c250 | 4 / 4 vCPU | ~210 | 4 cores | 12 (420) | 1.7–3.0 GB, OOM kills |
| 09ac805 local n25 (shared host) | 1 | 25 | 1.4 cores | 4.4 (50) | 1.0 GB |

**Sustainable today: about 6–8 candidates per worker core** at 1 sample/s (≈ 0.14 core per
candidate) and ≈ 80 MB of RAM per candidate. Beyond that the pacer backs every track off toward
its 5 s maximum (`ai_worker/service.py:60`) and short events are missed (§3).

### Generators (for sizing a rerun)

Agents 1.3 % of a core per 100 candidates. Media publishers ≈ 3.5 % of a core and ~30 MB per
candidate (one c7i.xlarge carries ~100 candidates). `lk load-test` publishers ≈ 0.1 % each.

---

## 3. Pipeline latency

From the first published frame showing the condition to: the worker's first sample showing it
(`AI_FLAG.started_at`), the flag readable through the API ("stored"), the queue item, and the
console's view after its push hint. FACE_ABSENT needs ≥ 5 of the last 8 samples without a face
(`ai_worker/faces.py:30`), i.e. ≥ 4–5 s at 1 sample/s by design.

| Conditions | Worker sample | Stored | Console | Stored → console |
|---|---|---|---|---|
| Healthy (worker not saturated, write queue short; fe32503 n25 first injections, 09ac805 smoke) | 0.3–0.9 s | 2.8 s (two faces), 5.0–6.8 s (absent) | 2.8–6.8 s | 0.2–0.3 s |
| 09ac805 local n25 (one worker process backed off, 4.4 of 50 samples/s): p50 / p95 | 1.9 / 19.0 s | 18.2 / 23.4 s | 12.5 / 26.5 s | 0.25 / 1.3 s |
| fe32503 local n25, control plane loaded: p50 / p95 | 3.2 / 4.5 s | 22.8 / 64.4 s | 11.2 / 92.9 s | 0.56 / 1.0 s |
| fe32503 AWS a250 (control plane saturated) | 5.5 s | 45.7 s | 30.9 / 45.8 s | 0.33 / 33.6 s |
| 09ac805 AWS c100 / c250 | no injection detected: the 4 worker processes were saturated (16 and 12 of 200 / 420 expected samples/s) | | | |
| 09ac805 AWS with the worker below saturation | **pending AWS run** (planned for the soak with half the candidates analysed; the LiveKit and generator spot hosts were lost first) | | | |

Reading: the worker sees a change within one frame interval plus transport (0.3–0.9 s) when it is
not saturated; the detection rule adds ≈ 4–5 s for FACE_ABSENT; every second the write queue is
behind adds to "stored"; the console push adds 0.2–1 s. A saturated worker is the dominant
failure: with sampling backed off, injections of 25 s were missed altogether.

---

## 4. Fault injection and network impairment

### On 09ac805 (run `cf60`: 60 candidates, 10 impaired, same schedule: control plane SIGKILL +240 s, LiveKit restart +420 s, worker shard SIGKILL +540 s, PostgreSQL restart +660 s, netem from the start to +840 s)

| Fault | Recovery | Candidates | Staff |
|---|---|---|---|
| Control plane SIGKILL, systemd `Restart=always` | Ready after **4.2 s**. All 60 agents reconnected: p50 3.4 s, max 6.0 s; sessions came back DEGRADED and were resumed (automated invigilator EXAM_RESUME): back in the exam p50 **0.45 s**, max 3.2 s after reconnecting. | A few saves failed during the gap (4 connection errors, 6 polls 503); answer editing paused for ~4–9 s. | Consoles reconnected; candidates offline → DEGRADED → back. |
| LiveKit restart | The 20 media participants still measured (the `gen1` publishers' logs were lost with the host, below) resumed through the SDK's reconnect: p50 3.1 s, max 6.4 s, no new tokens. | Video froze 3–6 s. | Tiles froze and recovered. |
| AI worker shard SIGKILL | Restarted by systemd; its 25 candidates' tracks were back by the next 10 s stats sample (≤ 13 s), baselines restored from the control plane. | Nothing. | No flags for those candidates for ≤ 13 s. |
| PostgreSQL restart | **Recovered on its own in 5.0 s** (reconnect, readiness back), no agent disconnected. | At most a few seconds of 503 on writes. | — |

Answers: **0 lost** — 670 acknowledged answers read back before submitting (563 + 107 impaired),
all 60 candidates submitted. Network impairment (300 ms ± 30 ms, 5 % loss, 1 Mbit/s per candidate
for 10 candidates): all joined and started (join p50 0.77 s vs 0.23 s, start 0.37 s vs 0.10 s),
heartbeat RTT p50 0.37 s, saves p50 0.49 s / p95 1.09 s, events 940 of 940 acknowledged (WAL
replay after the reconnects), reconnect after the control-plane kill p50 4.6 s (vs 2.9 s), back in
the exam p50 1.1 s. The spot hosts `lk` and `gen1` became unreachable right after this run (most
likely reclaimed; the AWS API could no longer be queried to confirm), so `gen1`'s media logs of
this run were only partly collected.

### On fe32503 (run `af60`: 60 candidates, 10 of them impaired, faults by `loadtest/aws/faults.sh`)

| Fault | Recovery | Candidates | Staff |
|---|---|---|---|
| Control plane SIGKILL, systemd `Restart=always` | Ready after **4.0 s**. Agents reconnected p50 4.6 s, max 11.3 s; every in-exam session came back **DEGRADED** and needed an invigilator's EXAM_RESUME (automated here): back in the exam p50 **11.0 s**, max 15.5 s after reconnecting; 1 512 events replayed from the WAL, all acknowledged. | Saves during the gap failed (connection error or 503), then "Answer editing is paused" until the resume. Media and exam time unaffected. | Consoles reconnected; candidates went offline → DEGRADED → back. |
| LiveKit restart | All 120 media participants resumed through the SDK's own reconnect, without new tokens: p50 5.2 s, p95 11.2 s, max 11.9 s. | Nothing in the page; video froze 5–12 s. | Live tiles froze and recovered. |
| AI worker shard SIGKILL | systemd restart after 2 s; credential, state and **baselines restored from the control plane** (109 fetched, 55 placement references); tracks back after **38 s**. | Nothing. | No flags for that shard's candidates for ~38 s. |
| PostgreSQL restart | **Did not recover on its own**: `/health/ready` and every API call 503 for 125 s while `/health/live` stayed 200, until an operator restarted the control plane (ready 4.1 s later). | Saves, polls, joins failed for the whole outage. | Everyone offline/degraded. |

The PostgreSQL case is fixed on 09ac805 (reconnect with a bound, liveness on the durable store,
exit for a supervised restart; commit 6004e81 and #117); this branch's own fix for it was dropped
in favour of that one; `cf60` above confirms the 09ac805 behaviour (5.0 s).

Network impairment on fe32503 (`tc netem` on the impaired host's uplink: 300 ms ± 30 ms, 5 % loss,
1 Mbit/s per candidate): all 10 impaired candidates joined and started (join p50 0.73 s vs 0.06 s),
heartbeat RTT p50 0.41 s, saves p50 1.0 s, 813 of 913 events acknowledged by the end with WAL
replay after every reconnect (316 replayed, no conflicts), reconnect after the control-plane kill
p50 12.2 s (vs 4.6 s). Their 12 Mbit/s of pre-encoded media into 10 Mbit/s lost 5.3 % of packets.

**Answers across faults.** Every save that got 200 is committed before the response (both
builds), and restarts restore from the last committed checkpoint. In `af60` the read-back could
not run (candidates left DEGRADED cannot read answers) and 52 of 60 submissions were accepted;
on 09ac805 (`cf60`) the read-back ran for every candidate and found nothing missing.

---

## 5. Soak

Run `cs50` on 09ac805: 50 candidates for 45 minutes, control plane + PostgreSQL only (the LiveKit
and generator spot hosts had been lost, so no media and no AI worker; agents on `gen2`). Every
candidate joined, worked and submitted; 13 387 of 13 387 events acknowledged; **0 lost** of 1 598
answers read back and of 397 written answers checked after submission.

| Minute | CPU (1 core) | RSS / heap MB | Event-loop p99 | Batches/s | Batch p50 | Checkpoint | `control_checkpoint` on disk | WAL | Event ack p50 / p95 | Save p50 / p95 |
|---|---|---|---|---|---|---|---|---|---|---|
| 5 | 17 % | 167 / 33 | 16 ms | 5.0 | 27 ms | 1.9 MB | — | — | 122 / 137 ms | 122 / 137 ms |
| 10 | 22 % | 179 / 37 | 24 ms | 4.6 | 43 ms | 3.0 MB | 72 MB | 14.8 MB/s | 130 / 173 ms | 109 / 173 ms |
| 20 | 32 % | 166 / 34 | 37 ms | 5.8 | 60 ms | 5.1 MB | 117 MB | 27.4 MB/s | 154 / 194 ms | 154 / 194 ms |
| 30 | 48 % | 224 / 62 | 47 ms | 6.2 | 90 ms | 7.1 MB | 171 MB | 40.9 MB/s | 173 / 274 ms | 218 / 274 ms |
| 40 | 46 % | 317 / 87 | 53 ms | 4.4 | 122 ms | 9.2 MB | 229 MB | 48.9 MB/s | 218 / 365 ms | 230 / 365 ms |
| 45 | 70 % | 290 / 109 | 57 ms | 4.2 | 147 ms | 10.3 MB | — | — | | |

Reading:
* **No leak in the process** beyond the state it holds: heap and RSS follow the checkpoint size
  (≈ 7–10 MB of heap per MB of sealed state).
* **The state grows linearly, ≈ 3.8 KB/s at 50 candidates (≈ 76 bytes per candidate per second),
  and had not levelled off at 45 minutes.** The per-session event ring is capped at 50 (≈ 1 MB for
  50 candidates), so most of the growth is in the other retained structures (exam stream up to
  20 000 rows, per-session timelines up to 500 entries, attempts with their answers, commands, the
  audit window). Extrapolated to 3 hours that is ≈ 35–40 MB at 50 candidates unless those rings cap
  earlier — and every job serialises all of it (F1): the 50-candidate exam's CPU would cross one
  core in the second hour and WAL would exceed 150 MB/s. This needs either the F1 change or tighter
  in-memory retention; it was not measured beyond 45 minutes (the hosts' 3-hour limit).
* `control_checkpoint` with the migration-023 vacuum settings grew ≈ 5.5 MB/min with the body
  size (live row plus not-yet-vacuumed versions), not without bound as with the defaults; the
  database's real tables grew ≈ 0.15 MB/min (12 000 events, 6 600 answer revisions).
* The fe32503 soak was lost (the first fleet terminated itself before it was collected).

---

## 6. Bottlenecks and findings

### F1. Each write job still serialises the whole state (control plane CPU)

`DurableStore.runBatch` (`server/src/db/checkpoint.ts:445`) captures the full serialised state
after every job of a batch (the rollback point of the next job) and once more for the checkpoint
body (`:464`, sealed and written with `INSERT … ON CONFLICT DO UPDATE`). Group commit (09ac805)
removed the per-write PostgreSQL round trip and fsync, which is why 100 and 250 now work, but
CPU still scales with the state **per job** (≈ 3–6 ms per MB, 27–35 ms per job at 6–13 MB), and
the state grows during the exam (≈ 80–110 bytes/s per candidate). At 250 candidates the control plane is CPU-bound at 4–13 MB of state
and refuses ~14 % of saves (OVERLOADED/UNAVAILABLE, `checkpoint.ts:196`, `:764`). Directions:
per-job undo records (or copy-on-write maps) instead of full snapshots; checkpoint on a timer or
size rather than every batch; leave already-persisted rings (events, exam stream, raw outbox,
shadows: ~60 % of the state) out of the checkpoint. That is the step from 250 to 500+.

### F2 (crash, fixed). Checkpoint churn fills the disk

Each batch writes the whole sealed state into one row; the previous body becomes dead TOAST
chunks. With default autovacuum, on 09ac805 at 100 candidates the TOAST table had 1.37 M dead
tuples and one autovacuum run after 5 minutes, the table reached 7.1 GB and the 16 GB volume was
full at 6.5 minutes ("could not extend file … No space left on device"); every write then failed
and the exam stopped (same on fe32503 at 7.5 minutes). **Fixed** by
`server/migrations/023_checkpoint_vacuum.sql` (per-table autovacuum on the table and its TOAST
table: threshold 1 / 1000, scale factor 0, cost delay 0), test
`server/tests/checkpoint-vacuum.test.ts`. With those settings (plus `autovacuum_naptime=5s`, to
set on the database server) the table stayed at 0.07–0.4 GB at 100–500 candidates. WAL volume is
unchanged (F1).

### F3 (crash, fixed). AI worker loaded Tier 1 models per track

`ai_worker/tier1.py` `TrackTier1._models` created an `ObjectDetector` and a `FaceAnalyzer` (NanoDet
+ YuNet + SFace, ≈ 80 MB) for every track ever triggered; over a 3-hour exam random audits reach
almost every session. On AWS, four shard processes grew to 3–4.7 GB each within a minute and were
OOM-killed in a loop. **Fixed** (commit "AI worker: load Tier 1 models once per worker"): one
instance per worker, calls serialised (`SharedModel`), test
`tests/test_ai_worker_tier1.py::test_tier1_models_are_loaded_once_and_shared_by_every_track`.
After the fix the remaining memory is ≈ 80 MB per watched candidate (three video decoders and
buffers), which still OOM-killed shards at ~50 candidates per 2 GB process on 09ac805 — size worker
RAM at 100 MB per candidate.

### F4 (fixed upstream). Database loss left the control plane permanently 503

Seen on fe32503 (§4). 09ac805 reconnects, reports liveness from the durable store and exits for a
supervised restart.

### F5 (partly fixed, #127). The worker decodes every frame of the top layer of three video tracks

`ai_worker/service.py:903` (`VideoStream(..., RGB24)`) receives and converts every frame
(15 fps) of the webcam and phone at 640×480; the room is joined with auto-subscribe
(`:315`) and no video quality, so the top simulcast layer arrives; `:801` drains the 1280×720
screen share for the stall watchdog. Tier 0 runs YuNet at 320 anyway. Subscribing webcam and
phone at the middle layer (320×240) and the screen at the lowest, or dropping frames before
conversion, roughly halves CPU per candidate and cuts SFU egress to the worker by ~4×.

### F6 (fixed, #127). No worker sharding; OpenCV thread pool unbounded

One worker process watches a whole exam (`ai_worker/service.py:555` subscribes every candidate
track), so a large exam is capped by one Python process. `loadtest/worker_shard.py` shows the
shape of the fix. OpenCV's default pool (one thread per host core per process) oversubscribed a
host running one worker per core (per-call times 3–6× higher): set `cv2.setNumThreads(1)`.

### F7 (fixed, #127). Webhook loss when the control plane is saturated

LiveKit drops webhooks once its queue is full (fe32503 a500: 1 470 dropped in 6 minutes), so
STREAM_LOST / STREAM_RESTORED and participant events never reach the timeline. A periodic
reconciliation against `RoomService.ListParticipants` would repair it; F1 removes the cause.

### F8 (fixed, #127). Defaults that stop a large exam

* `GATEWAY_MAX_CONNECTIONS` defaults to 256 (`server/src/config.ts:101`): candidates beyond it
  get close code 4429 and reconnect in a loop. All runs set 2000.
* Every reconnect sets an in-exam session to DEGRADED (`server/src/gateway.ts:429`) and needs an
  invigilator's EXAM_RESUME; after a control-plane restart that is every candidate at once.
* `PG_POOL_MAX` 40 (`server/src/db/pool.ts:11`) is ample.

### What held up

No acknowledged answer lost (read-back before submit: fe32503 local 556 + AWS 685; 09ac805 local
8 + 161 + 655, AWS c100 902, c250 1 701, c500 2 003, cf60 670, cs50 1 598; after submit via
`verify.ts`: 09ac805 AWS c100 217, c250 372, c500 252, cs50 397 written answers). Two harness artefacts were found and fixed along the way (an autosave in flight during
the read-back; unreadable answers counted as lost in an early version). Event acknowledgement and
WAL replay de-duplicated correctly. Reads stayed fast. Console push is cheap. LiveKit and worker
restarts recover by themselves.

---

## 7. Recommended tunables

| Tunable | Where | Recommended | Why |
|---|---|---|---|
| Worker Tier 0 sampling | `AI_WORKER_SAMPLE_FPS` (1) | 1 | FACE_ABSENT needs 5 of 8 samples (~5 s at 1 fps). Size workers so the pacer never backs off; alert on intervals > 1 s. |
| Worker CPU budget per sample | `AI_WORKER_CPU_BUDGET_MS` (250) | 250 | A backed-off track (up to 5 s) misses absences shorter than ~25 s. |
| Tier 1 budget | `AI_WORKER_TIER1_FPS` (4) | 4 per process | Fixed ≈ 0.3–0.5 core per process. |
| Tier 1 object model | `AI_WORKER_OBJECT_MODEL` | nanodet | YOLOX is 13× slower. |
| OpenCV threads | `AI_WORKER_CV_THREADS` (1, #127) | 1 | F6. |
| Worker shards | `AI_WORKER_SHARD=i/n` (#127) | one process per core, ~11 candidates each (§12, after #152 F1) | F6. Start every shard; one silent shard raises the exam's worker alarm. |
| Worker subscription layer | screen share LOW (#127); webcam/phone top layer | screen LOW; webcam/phone MEDIUM only after checking QR reads at 320×240 | F5. |
| Simulcast / bitrates | `agent/live_publisher.py:36` `VIDEO_ENCODING` | camera 700 kbit/s @ 15 fps top with simulcast (≈ 175 / 45 kbit/s lower layers); screen cap 900 kbit/s @ 5 fps (real 100–250); phone 500 kbit/s @ 15 fps with simulcast | Grid tiles take the lowest layer, the focused candidate the top, the worker the middle. Camera at 10 fps would cut ingest ~30 % without hurting detection. |
| Group commit | `CHECKPOINT_GROUP_COMMIT_MS` (100), `MAX_BATCH` 32 | 100 ms; raise the batch to 64 above 200 candidates | Fewer checkpoint bodies per job; latency cost ≤ 100 ms. The per-job capture (F1) is the real limit. |
| Checkpoint vacuum | migration 023; `autovacuum_naptime` | as in 023; naptime 5–10 s | F2. |
| PostgreSQL | `shared_buffers` 25 % RAM, `max_wal_size` ≥ 4 GB, `synchronous_commit=on` | | WAL is 20–45 MB/s; acknowledged answers rely on commit durability. |
| Gateway event byte budget | `gateway.ts:25-26` (64 KiB/s, burst 512 KiB) | keep | Agents send < 1 KB/s. |
| Gateway message rate | 40 messages/s and 40 in flight per socket (`gateway.ts:344`) | keep | WAL replay sends ≤ 20 per second. |
| Attempt limits | `app.ts:140` (100 failures / address, 10 / target per minute) | keep | Only 4xx count; overload 503s lock nobody out. |
| Max agent connections | `GATEWAY_MAX_CONNECTIONS` (1500 since #127) | ≥ 1.2 × peak concurrency | F8. |
| Room reconciliation | `MEDIA_RECONCILE_SECONDS` (30, #127) | 30 | F7. |
| Console push tick | `push.ts:42` `tickMs` 250 | 250 (500 above 50 consoles) | < 1 KB/s per console; the tick is most of the push latency. |
| Command poll | `COMMAND_POLL_MS` 500 | 500 | Event-driven wake-ups already. |
| Postgres pool | `PG_POOL_MAX` 40 | 20 | Per-row persists only. |
| Candidate page poll | `Candidate.tsx:113` (4.5–6 s) | keep | Reads are cheap: p50 46 ms at 100; p95 1.1 s at 250 only because the process is CPU-bound. |

---

## 8. Recommended instances (ap-south-1)

"As built" is 09ac805 plus this branch. "After F1/F5" are projections from the measured
per-candidate costs with 40 % headroom and need a confirming run.

| Concurrent candidates | Control plane + PostgreSQL | LiveKit | AI workers (8 shard processes per c7i.2xlarge) | As built? |
|---|---|---|---|---|
| 100 | c7i.large + PostgreSQL on the same host (migration 023) | c7i.xlarge | 3 × c7i.2xlarge / 2 after F5 | **yes for the first 10–30 minutes measured** (c100); over 3 hours the growing state (§5) is expected to saturate the core: needs F1 or tighter retention |
| 250 | c7i.xlarge (CPU-bound on one core at 250; the second core serves PostgreSQL) | c7i.xlarge (~25 % CPU) | 7 × c7i.2xlarge / 3 after F5 | **at the limit from the start** (c250: 14 % of saves refused and retried); not for a 3-hour exam |
| 500 | after F1: c7i.xlarge + PostgreSQL on a separate c7i.large | c7i.2xlarge (≈ 3.2 cores, 750 Mbit/s in) | 13 × c7i.2xlarge / 6 after F5 | **no** (c500: 67 % of saves refused, 267 of 500 submitted) |
| 1000 | after F1: c7i.2xlarge; PostgreSQL c7i.xlarge with provisioned gp3 IOPS | c7i.4xlarge (a room stays on one node; ≈ 6.5 cores, 1.5 Gbit/s in) | 25 × c7i.2xlarge / 12 after F5 | no |

AI workers need ≈ 100 MB of RAM per watched candidate (compute-optimised c7i.2xlarge: 16 GiB for
~40–85 candidates is enough). Spot is fine for AI workers (they restore baselines on restart) and
generators; keep the control plane, PostgreSQL and LiveKit on-demand — a spot reclaim of LiveKit
took every candidate's media down in the first fleet.

---

## 9. Cost model

### Prices (ap-south-1, looked up 28 Nov 2026)

* EC2 on-demand, Linux — AWS Price List API (`aws pricing get-products`, AmazonEC2, "Asia Pacific
  (Mumbai)"): c7i.large $0.08925/h, c7i.xlarge $0.1785/h, c7i.2xlarge $0.357/h, c7i.4xlarge $0.714/h.
* EC2 spot — `aws ec2 describe-spot-price-history`, 28 Nov 02:30 UTC, cheapest AZ: c7i.large
  $0.040, c7i.xlarge $0.0628, c7i.2xlarge $0.1326, c7i.4xlarge $0.2523 per hour.
* Internet egress $0.1093/GB (first 10 TB/month); inter-AZ $0.010/GB each way; same-AZ free
  (Price List API, AWSDataTransfer).
* S3 Standard $0.025/GB-month; EBS gp3 $0.0912/GB-month; public IPv4 $0.005/h (Price List API).
* USD→INR 93.35: RBI/FBIL reference rate of 19 Nov 2026 as republished by MSEI
  (msei.in, RBI reference rate archives; latest available when looked up).

### Assumptions

* Exam: 500 candidates × 3 h = 1 500 candidate-hours; 20 exams a month.
* Proctors: one per 25 candidates on the grid's lowest layer (~45 kbit/s per tile) plus one
  focused candidate at the top layer → ≈ 0.075 Mbit/s of internet egress per candidate.
* Candidate downlink (page, push, signalling) ≈ 7 MB/h. Media stays in one AZ (SFU → worker free);
  candidate uplink is free.
* Evidence: check evidence 2.3 MB per candidate (stills ≈ 0.4 MB + 30 s room-scan video at 500
  kbit/s) kept 90 days if cleared; 20 % flagged with 3 clips of 15 s at 700 kbit/s (≈ 4 MB) kept
  365 days with their check evidence (`server/src/retention.ts:42`); S3 Standard.
* TURN: 10 % of candidates forced to TURN/TLS. LiveKit's embedded TURN costs SFU CPU only; a
  third-party TURN at ~$0.40/GB costs 0.675 GB per relayed candidate-hour → $0.27.

### Per 500-candidate exam (after F1/F5; 3 h exam + 1 h setup billed = 4 h)

| Item | Hourly on-demand | Hourly mixed (spot workers) |
|---|---|---|
| Control plane c7i.xlarge + PostgreSQL c7i.large | $0.268 | $0.268 |
| LiveKit c7i.2xlarge | $0.357 | $0.357 |
| AI workers 6 × c7i.2xlarge | $2.142 | $0.796 |
| Public IPv4 × 9 | $0.045 | $0.045 |
| **Total per hour / per exam (× 4 h)** | **$2.812 / $11.25** | **$1.465 / $5.86** |

As built (F5 not done, ~7 candidates per core) the AI tier needs 13 × c7i.2xlarge: $4.64/h
on-demand, $1.72/h spot.

| Component (mixed market) | Per exam | Per candidate-hour |
|---|---|---|
| Compute (4 h) | $5.86 (₹547) | $0.0039 (₹0.36) |
| Internet egress, proctor views 50.6 GB | $5.53 (₹516) | $0.0037 (₹0.34) |
| Internet egress, candidate downlink 10.5 GB | $1.15 (₹107) | $0.0008 (₹0.07) |
| Check evidence 1.15 GB × 3 months | $0.09 (₹8) | $0.00006 |
| Flagged evidence 0.63 GB × 12 months | $0.19 (₹18) | $0.0001 |
| EBS 9 × 16 GB for 4 h | $0.07 (₹7) | $0.00005 |
| TURN (embedded) | $0 | $0 |
| **Total** | **$12.89 (₹1 203)** | **$0.0086 (₹0.80)** |
| Third-party TURN, 10 % relayed | +$40.5 (₹3 781) | +$0.027 (₹2.52) |

All on-demand: $18.28 (₹1 706) per exam, $0.0122 (₹1.14) per candidate-hour.

### Monthly, 20 exams of 500 for 3 hours

| Component | USD | INR |
|---|---|---|
| Compute (mixed) 20 × $5.86 | 117.2 | 10 941 |
| Internet egress 20 × $6.68 | 133.6 | 12 471 |
| Evidence storage, steady state after 12 months (69 GB check + 151 GB flagged) | 5.5 | 513 |
| Always-on control plane between exams (c7i.large + 50 GB gp3) | 69.7 | 6 506 |
| **Total** | **≈ 326** | **≈ 30 430** |

Bandwidth to proctors is the largest variable cost, ahead of compute; the grid layer bitrate and
the number of focused views are the levers. Storage is negligible at the retention defaults on S3
(EBS would cost 3.6× more).

---

## 10. AWS campaign log, resources and spend

Every instance: tag `Project=phone-proctor-test` (and `Name=pptest-<role>`), user data
`shutdown -h +180` at boot, `--instance-initiated-shutdown-behavior terminate`, root gp3 volume
with `DeleteOnTermination=true`, auto-assigned public IPv4 (no Elastic IPs, no snapshots), one
security group `pptest-sg` admitting only the operator's public IP and the group itself, key pair
`pptest-key`. No real data was ever on them.

**Fleet 1** (fe32503 runs), launched 03:05 UTC: cp i-013bd9353fef6e399 (c7i.large OD), lk
i-0580d091e4ea9572e (c7i.xlarge spot, reclaimed by AWS at ~03:33) and its replacement
i-093c5deaecaa32512 (spot, 03:38), wk i-07ec1b5702131541a (c7i.xlarge OD), gen1
i-068e81aa58355dc2d (c7i.xlarge spot), gen2 i-0008930b4375f881d (c7i.large OD). All terminated
(self-termination and `pp.sh down`); security group and key pair deleted; verified at 06:11 UTC
with `describe-instances`/`-volumes`/`-addresses`/`-snapshots`/`-security-groups`/`-key-pairs`/
`-network-interfaces` filtered by the tag: only terminated instances, nothing else.

**Fleet 2** (09ac805 runs), launched 06:16–06:18 UTC: cp i-011047910921aa20a (c7i.large OD), lk
i-0266c5bb685216262 (c7i.xlarge spot), wk i-0157701a1530688b5 (c7i.xlarge OD), gen1
i-05845b69f17584c51 (c7i.xlarge spot), gen2 i-0dc4b2465e6c49a4f (c7i.large OD); security group
sg-0443f73258544dff3, key pair `pptest-key`. The AWS CLI session expired at ~06:50 UTC, so the
campaign continued over SSH only; `lk` and `gen1` (spot) stopped answering SSH at ~07:33
(reclaim likely, not confirmable without the API). After the soak was collected, cp, wk and gen2
were shut down over SSH at 08:21 UTC (`shutdown -h now`; instance-initiated shutdown terminates
them). lk and gen1 could not be reached; if AWS had not already reclaimed them they terminate at
their own 3-hour limit (≈ 09:16–09:18 UTC). **Not verified through the API** (session expired):
the owner should run `loadtest/aws/pp.sh down` (or the `describe-*` commands in `cmd_verify`)
after logging in; it also deletes security group sg-0443f73258544dff3 and key pair `pptest-key`,
which cannot be removed without the API and cost nothing while they exist.

Runs: fe32503 — a100 (until the disk filled), a250, a500, af60 (faults + netem), soak lost (the
hosts self-terminated before collection). 09ac805 — b100 (default autovacuum, disk filled at 6.5
min), c100, c250, c500, cf60 (faults + netem), cs50 (control-plane-only soak).

Spend (estimated from the price list, instance-hours and IPv4/EBS hours; data transfer to the
operator < 1 GB): fleet 1 ≈ $1.6, fleet 2 ≈ $1.4, total **≈ $3** of the $40 cap. The account's
EC2 quota (8 spot + 8 on-demand vCPUs) limited the fleet size; increase requests were filed
(case opened, not yet granted).

---

## 11. Rerunning

```bash
cmd /c mklink /J loadtest\node_modules server\node_modules   # Windows; on Linux: ln -s
python loadtest/gen_clips.py                                  # once (needs ffmpeg)
python loadtest/run_local.py --n 25 --duration 600 --live-phone 3 --inject-every 30
python loadtest/run_local.py --n 50 --duration 900 --faults runtime@240,livekit@420,worker@540,postgres@660 --pgdata <dir>
python loadtest/analyze.py loadtest/out/n25 && python loadtest/bench_models.py

loadtest/aws/pp.sh up && loadtest/aws/pp.sh deploy           # tagged Project=phone-proctor-test, 3 h self-termination
loadtest/aws/pp.sh services c100 && MEDIA_N=100 loadtest/aws/pp.sh run c100 100 720
loadtest/aws/pp.sh collect c100 && python loadtest/analyze_aws.py loadtest/out/aws-c100
loadtest/aws/pp.sh down                                       # terminate, delete SG and key, verify
```

## 12. Follow-up on the current branch (#127, local)

Measured on `fix/capacity-127` (phase0/hardening at 07cd06e with #91, plus this campaign's
branch and the #127 fixes), on the 8-core Windows development machine. Not repeated on AWS: the
100/250/500 runs and the media soak still need an owner `aws login`.

### What changed

| Finding | Fix |
|---|---|
| F8, reconnect needs an invigilator | A clean reconnect resumes by itself: the same laptop credential the exam is bound to, the agent process kept running and reports `resume_ready` (camera, exam window and required capabilities fine), and its journal is acknowledged through `wal_through`. The server then queues the same recovery EXAM_RESUME an invigilator would (audited `auto_resume`, timeline **Exam resumed automatically** with the DEGRADED time). LAPTOP_DEGRADED still opens after 30 s; time-back for unconfirmed outages still needs staff approval. Anything else stays with the invigilator (docs/assessment-operations.md). |
| F8, `GATEWAY_MAX_CONNECTIONS` 256 | Default 1500 (1000 seats + 50 % reconnect overlap). The agent now authenticates in the WebSocket upgrade, so a classroom behind one NAT address is not held by the 8-per-address cap on sockets still authenticating (`GATEWAY_PENDING_PER_ADDRESS`, configurable); 40 laptops from one address connect at once in a test. |
| F5 / F6, worker throughput | Streams deliver I420 and only sampled frames are converted (one I420 → BGR call); the screen share is subscribed at the lowest layer; one OpenCV thread per process (`AI_WORKER_CV_THREADS`); exam sharding (`AI_WORKER_SHARD=i/n`, rendezvous hashing of the session id, `/worker/state?shard=i&shards=n`, a shard subscribes only to its sessions' tracks, per-shard outbox, per-shard liveness). |
| F7, dropped webhooks | Not covered before: the only reconcile (`reconcileGrants`) handles revocations. The worker now lists each open live-media room every `MEDIA_RECONCILE_SECONDS` (30) and replays what differs through the webhook rules, dated at the listing. |
| State growth | Events and the console delta stream are retained in proportion to the seats (below). |
| F2 after #91 | Migration 023 (the campaign's 022) also tunes `control_state`: vacuum at 200 dead rows (TOAST 1000), no scale factor, no cost delay, fillfactor 70 for HOT updates. |

### AI worker: candidates per core (`loadtest/worker_bench.py`)

Real Tier 0 detectors (YuNet face count on the webcam, QR read and placement on the phone desk
view with the code on screen), 640×480 webcam and phone at 15 fps each, 1 sample/s per track, Tier 1
off, one process. The SDK's per-frame work for the requested format is reproduced (RGB24: colour
conversion + copy; I420: plane copy + copy); WebRTC's VP8 decoding is the same before and after and
is added from an ffmpeg/libvpx measurement (1.30–1.35 ms per 640×480 frame, one thread). "Before"
is the `ai_worker` of the merge commit (b76c642: per-worker Tier 1 models, RGB24 streams, OpenCV's
default 8 threads); "after" is this branch. Samples per second matched the target in every run
(11.6 of 12, 23.2 of 24), so no run was saturated.

| Candidates | Code | OpenCV threads | CPU ms per candidate-second | Candidates per core (worker) | Incl. VP8 decode |
|---|---|---|---|---|---|
| 6 | before | 8 | 77.3 | 12.9 | **8.6** |
| 6 | after | 1 | 36.7 | 27.3 | **12.9** |
| 6 | after | 8 (`AI_WORKER_CV_THREADS=0`) | 49.2 | 20.3 | — |
| 12 | before | 8 | 90.0 | 11.1 | ≈ 7.7 |
| 12 | after | 1 | 41.1 | 24.3 | ≈ 12.3 |

So about 8 → 12–13 candidates per worker core including decoding (the report's AWS figure was 6–8
with Tier 1 and the 720p screen share also decoded; the screen share now arrives at its lowest
layer). Decoding is now ~half of the per-candidate cost; the next step is subscribing the webcam at
the middle simulcast layer once QR reading at 320×240 is validated on the phone desk view. With
sharding a 1000-seat exam needs ~80 worker cores at 1 sample/s (one process per core, `i/n` each).
These figures predate #148; the current ones follow.

### AI worker after the frozen-check changes (#148, #151, #152 F1)

#148 matched each frozen-check comparison photometrically (tone curve and light field), and on
honest moving content it ran on nearly every sample, twice (against the latest sample and the
reference). The round-11 judge measured `observe` on an honest moving 640×480 clip at 22.4–22.9 ms
mean (5.9 ms before #148) and worker_bench at 57 → 79 ms per candidate-second. #151 added a
registration step (a shift and rotation per tile, so a shaken still is caught), and #152 F1 cut the
matching back: tiles that moved against each other are change without matching, the global tone
curve alone rules out most small moves, the reference comparison is skipped once the latest one
changed, and the centre is not judged when its own tiles moved.

Same machine, one OpenCV thread, idle, `loadtest/worker_bench.py --candidates 12 --seconds 30
--cv-threads 1` (two runs each, YuNet models present) and `ContentMonitor.observe` on
`gen_clips.webcam(1, 60)` (a face moving about a pixel per sample; mean / p95):

| Code | observe, moving (ms) | observe, still (ms) | CPU ms per candidate-second | Candidates per core (worker) | Incl. VP8 decode (≈ 40 ms) |
|---|---|---|---|---|---|
| before #148 | 2.4 / 3.0 | 2.2 | 45.4–46.7 | 21.7 | ≈ 11.6 |
| #148 (phase0/hardening) | 7.8–8.1 / 9.1–9.9 | 2.1–2.2 | 61.8–65.1 | 15.7 | ≈ 9.7 |
| #151 + #152 F1 | 4.2–4.4 / 7.2–7.8 | 2.2 | 45.8–49.9 | 20.9 | ≈ 11.4 |

All runs kept up (23.1–23.5 of 24 samples/s). Per candidate-second the worker is back within about
4 % of its cost before #148, although `observe` on a moving face still costs about 2 ms more than
before #148 (the registration, and the match on samples whose move is too small to rule out). The
absolute numbers are lower than §12's first table and the judge's (another day, another load on
the machine); compare within a table, not across.

**Cost model.** Worker ≈ 48 ms CPU per candidate-second plus ≈ 40 ms of VP8 decoding (two
640×480 streams at 15 fps, 1.30–1.35 ms per frame) ≈ **88 ms per candidate-second**, so about
**11 candidates per core** including decoding, and about **88 worker cores per 1000 seats** at
1 sample/s (one shard per core). Before this change (#148 as merged) it was ≈ 103 ms, ≈ 9.7 per
core and ≈ 103 cores per 1000 seats.

### State growth with the incremental checkpoint (harness, 50 seats, 15 minutes)

`loadtest/provision.ts` + `agents.ts` against the control plane and PostgreSQL 16 only (no media, no
worker), sampled every minute with `loadtest/checkpoint_breakdown.ts` (decrypted `control_state`).
Both runs: 50 started, ~2 200 answer saves, 0 of ~530 read-back answers lost, 50 submitted;
control plane ~6 % of a core and 140 MB RSS throughout.

| Run | State at 1 min | At 15 min | Events | Delta stream | `control_state` table | Dead tuples |
|---|---|---|---|---|---|---|
| Before the bounds (fixed caps) | 0.61 MB | 3.27 MB (+200 kB/min) | 1.56 MB, growing | 0.75 MB, growing | 25 MB | ≤ 310 |
| After (scaled to the seats) | 0.61 MB | 3.07 MB | 1.58 MB, capped at ~5 000 events (~1.8 MB, reached ~17 min) | 0.52 MB, capped (trimmed at 12 min) | 27 MB | ≤ 272 |

Before, growth only stopped at the fixed caps: 24 000 events (~8.4 MB at ~350 B each, reached after
~80 minutes at 50 seats) and 20 000 stream rows (~2.9 MB), about **12 MB** of state at 50 seats, the
same at 10 seats. After, a 50-seat exam levels off at about **3.5 MB** (events 2 × 50 per session,
stream 40 rows per session, the existing fixed windows for outbox, shadows and audit), and the caps
are unchanged for large exams. The 09ac805 figure (10 MB in 45 minutes at 50 seats, §5) was the same
growth. With #91 a write rewrites only the rows it changed, so the size no longer drives per-write
CPU (F1); it still sets restore time and memory. The migration-023 settings kept dead tuples in the
low hundreds and the table at 25–27 MB (mostly free space reused by HOT updates).

Other per-session state is bounded per session (timeline 500 entries, AI episodes 100, media
tombstones 200, webhook ids, signals), so it grows with the seats, not with time.
