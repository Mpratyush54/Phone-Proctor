# Capacity, cost and pipeline measurements

Two AWS campaigns. **Campaign 2 (29 November 2026) is on `phase0/hardening` at dc5bd1c** (incremental
checkpoint #91 with write tracking, stall and outage credit, media-outage evidence rules, worker
sharding and sampled decoding #127, the frozen-check changes #148/#151/#152, placement and room-scan
loop closure). Campaign 1 (28 November 2026) was on **09ac805** and, before group commit, **fe32503**.
Everything was measured with the harness in `loadtest/` against the real control plane, PostgreSQL 16,
LiveKit 1.13.11 and the Python AI worker on EC2 in ap-south-1 (and, for §12, the 8-core Windows
development machine). All data is synthetic (drawn faces, generated names).

> **Which numbers are new.** Every figure tagged **dc5bd1c** was measured in campaign 2 and has its
> raw data in `loadtest/out/aws-<run>/` (git-ignored) and a committed summary in
> `docs/capacity-evidence/<run>/` (§13 lists, for each figure, the file, the field and the script
> that produced it). Figures tagged **09ac805** or **fe32503** are carried over from campaign 1 for
> comparison and were not re-measured; §12 is the local follow-up on the branch between the two
> campaigns. Prices were re-read from the AWS Price List API on 29 November 2026
> (`docs/capacity-evidence/prices-*.txt`).

## Headline (dc5bd1c unless marked)

* **The control plane now carries 1 000 candidates on one c7i.large** (control plane and PostgreSQL
  on the same 2-vCPU host). Steady state, all candidates in the exam, events every 10 s and answer
  saves every 20 s per candidate:

  | Run | Control-plane CPU (one core) | Event ack p50 / p95 | Answer save p50 / p95 | Refused (503, retried) |
  |---|---|---|---|---|
  | c250 | 17 % | 69 / 116 ms | 73 / 122 ms | 0 |
  | c500 | 33 % | 69 / 137 ms | 69 / 145 ms | 0 during the exam |
  | c1000 | 82 % (103 % at the end of the 250 s ramp) | 109 / 434 ms | 109 / 434 ms | 0.5 % of saves, 1 % of events |

  On 09ac805 the same host was at 100 % with 250 candidates (saves p50 1.15 s / p95 4.6 s, 14 %
  refused) and did not hold 500. The incremental checkpoint (#91) removed F1: CPU per
  candidate-second is now flat (0.69 ms at 250, 0.66 at 500, 0.82 at 1 000) instead of growing with
  the state. **The single Node.js thread is the next limit: about 1 000–1 200 candidates per
  control-plane process** on a c7i core.
* **The end-of-exam burst is the weak spot** (F9): when every candidate submits within the same few
  seconds, the write queue waits past its 7 s limit and sheds submissions with 503 `OVERLOADED`
  (77 of 500 in c500, 327 of 1 000 in c1000). Nothing is lost (the attempts stay open and the deadline
  submits them; the page shows an error and the candidate can press Submit again), but the candidate
  page does not retry a submission by itself as it does autosaves.
* **PostgreSQL is no longer a cost**: 15–24 commits/s, WAL 1.1–3.0 MB/s (was 20–45 MB/s), 4–11 % of
  a core at 250–1 000 candidates; `control_state` 27–58 MB with dead rows in the low hundreds.
* **The AI worker is now the dominant cost and must be sized for Tier 1** (F10). Measured on real VP8
  streams, unsaturated (c500, c1000): **≈ 170 ms of CPU per candidate-second, ≈ 5.9 candidates per
  c7i vCPU**, when Tier 1 runs for every candidate (every simulated candidate has an open episode;
  Tier 1 took ≈ 60–65 % of the worker's time). Tier 0 plus decoding alone is ≈ 55–60 ms (estimated
  from the per-detector times), the same work as the §12 local figure (≈ 88 ms on a full
  physical core; a c7i vCPU is one hyperthread). Above ≈ 7 candidates per process the worker collapses rather than
  degrading: in c250 (≈ 10 per process) Tier 1 kept its rate and **only 13 % of the Tier 0 samples
  were taken**, so detections came 26–38 s late.
* **No acknowledged answer was lost**: 0 of 14 685 answers read back before submitting (c250 1 842,
  c500 3 461, c1000 7 603, cf60 678, cs50 1 101) and 0 of 2 897 written answers checked after
  submission with `verify.ts`, including across a control-plane SIGKILL, a LiveKit restart, a worker
  OOM kill and a PostgreSQL restart.
* **Faults (cf60, §4)**: the control plane was ready 3.9 s after a SIGKILL, every laptop reconnected
  (p50 2.7 s) and **was resumed by the server itself in p50 0.1 s**; the outage was confirmed and the
  offline time **credited automatically to all 60**. PostgreSQL restart: ready in 4.0 s, no credit
  needed (stall under 10 s). LiveKit restart: the **media-outage alarm was raised and cleared**
  (+524 → +549 s) and held STREAM_LOST back — **but the worker flagged FACE_ABSENT on 53 of 60
  candidates** because a camera with no frames counts as "no face" (F11, false flags), and after the
  restart the short DEGRADED stretch of **27 of 60 laptops was left for staff approval** instead of
  being credited as part of the server outage (F13). A worker shard OOM-killed under overload came
  back with its baselines in ≈ 45 s.
* **Soak (cs50, 30 min with media and worker, §5)**: flat — control plane 5 % CPU, ack p50 ≈ 100 ms,
  heap and state constant (3.2 MB), where 09ac805 climbed from 17 % to 70 % CPU in 45 minutes.
* **Pipeline latency with the worker below saturation** (first measurement on AWS): first published
  frame → worker sample 0.1–0.8 s, → flag stored and queue item 2.6–5.3 s (FACE_ABSENT needs 5 of 8
  samples), → console 0.07–0.23 s after the item.
* **Media**: ≈ 1.26 Mbit/s into the SFU per candidate (no simulcast), **≈ 0.005 SFU cores per
  candidate** (0.50–0.60 of a core for 100 publishing candidates), unchanged from campaign 1.
* **Cost** (500 candidates, 3 h exam + 1 h setup, AI workers on spot, sized for Tier 1 on every
  candidate): **≈ $15.9 (₹1 486) per exam, $0.0106 (₹0.99) per candidate-hour, ≈ $386 (₹36 000) a
  month for 20 exams** — the AI tier is 47 % of it, proctor bandwidth 35 %. If Tier 1 is busy only on
  flagged candidates (≈ 60 ms per candidate-second), the exam costs ≈ $10.8. Step-by-step derivation
  in §9, reproducible with `python loadtest/cost_model.py`.
* **AWS spend of campaign 2: ≈ $1.05** (5 hosts × 2.0 h × price, plus IPv4 and EBS, §10); Cost
  Explorer had not yet posted any compute for 28 or 29 November when this was written.

---

## 1. How it was measured

### Harness (`loadtest/`)

| Piece | What it does |
|---|---|
| `provision.ts` | Creates a synthetic exam over the public API (dev login): camera, screen, microphone, paired phone, LiveKit; a 40-question paper (30 choice, 10 written) for 180 min; N enrolments with laptop and phone credentials, consent recorded for every device (#123). The policy sets `prechecks: false` (this measures the exam itself; `--prechecks 1` keeps them). |
| `agents.ts` | N candidates over the real protocols. Gateway: `hello` → `resume` → `agent-status READY` (desktop-v1), heartbeat every 5 s, events every 10 s ± 50 % with WAL replay of unacknowledged events after a reconnect, command receipts, `resume_ready` after a clean reconnect (#127). Candidate page: desktop proof (renewed every 15 min), access code minted with the staff cookie, `join`, poll `GET /candidate/assessment` every 4.5–6 s, `POST /candidate/open` to move on about once a minute, autosave every 20 s ± 50 %, submit at the end (all candidates within a few seconds: F9). Staff: EXAM_START per candidate when ready, EXAM_RESUME if the server has not resumed a DEGRADED candidate within 30 s. Consoles subscribe to `exam.deltas`, `exam.queue`, `livedesk`. Before submitting, every acknowledged answer is read back. |
| `verify.ts` | After submission: every written answer acknowledged in the ledger must be among that candidate's stored written answers (`GET /exams/:id/results/:enrollment`). |
| `media.py` | Two LiveKit participants per candidate with the identities the control plane issues: webcam 640×480 15 fps (~600 kbit/s), screen 1280×720 5 fps (~115 kbit/s), optional microphone, phone 640×480 15 fps (~500 kbit/s). Pre-encoded VP8 from `gen_clips.py` via `EncodedVideoSource`; the first K phones encode live frames with the session's real screen-code QR. Injections switch a webcam to an empty-room or two-face clip at the next keyframe and log the first switched frame. Staff viewers subscribe to 25 webcams each. |
| `worker_shard.py` | The product AI worker (`ai_worker.service.AiWorker`) as shard i of n (`AI_WORKER_SHARD`, #127), one OpenCV thread, with per-detector call counts and wall milliseconds, process CPU (all threads, WebRTC decoding included) and RSS every 10 s. **New in campaign 2:** the frozen-content check (`stall.ContentMonitor.observe`, #121/#148/#151/#152) is timed as `frozen_check`. |
| `latency.ts` | Console-like observer: subscribed to `exam.queue`, re-reads the queue on every push hint, polls the injected sessions' timelines. |
| `outcomes.ts` (**new**) | After a run, reads the exam's own record from the decrypted `control_state` rows: exam-clock credits and pending time by reason, open holds, queue items and system alarms (media outage, worker silent), findings by type with start/end times, clock and resume timeline events. Used to check credits, alarms and false flags end to end. |
| `evidence.py`, `cost_model.py` (**new**) | `evidence.py` copies each run's summaries into `docs/capacity-evidence/<run>/` and writes `derived.json` (each per-candidate figure with its inputs and formula); `cost_model.py` prints the §9 cost derivation from those files and the captured prices. |
| `probe.mjs`, `pgstat.ts`, `sysmon.py`, `checkpoint_breakdown.ts` | Control-plane preload (CPU, memory, event-loop delay, write batches and their latency, statements); PostgreSQL commits/rows/WAL/sizes; processes, hosts and LiveKit's byte/packet counters; state size by collection. |
| `run_local.py`, `aws/pp.sh`, `aws/campaign.sh`, `aws/faults.sh` | Local single-host runs; the EC2 runner (tagged, self-terminating hosts), the unattended campaign (now with a lock: one campaign at a time) and the fault schedule. `analyze.py`, `analyze_aws.py`, `faults_report.py` summarise. |

Method limits: (1) pre-encoded tracks cannot use simulcast, so each track is one layer at the top
bitrate; simulcast adds ~25 % ingest and the cost model applies it. (2) Phones without the live QR
show no screen code, so each such candidate opens a `SCREEN_CODE_MISSING` episode, and the 0.2
microphone mix leaves most candidates with a `STREAM_STALLED` (microphone missing) episode: **every
candidate has an open episode, so Tier 1 runs for all of them** — the worst case for the worker.
(3) Pre-encoded publishers do not adapt bitrate to congestion. (4) The account's EC2 quota (8 spot +
8 on-demand vCPUs; increases to 48/32 still `CASE_OPENED` on 29 Nov) caps media at 100 real
candidates per run and the worker at one 4-vCPU host; control-plane load always used the full N, and
the worker watched a subset chosen by its own shard hash (`WK_SHARDS_RUN` of `WK_SHARDS_TOTAL` shards
running: 4 of 10, 4 of 20, 4 of 4, 4 of 8 — §2). With shards deliberately not started, the exam's
**worker-silent alarm** is raised in every run but cf60; that is expected and ignored. (5) **`lk
load-test` produced no load in campaign 2**: the current LiveKit CLI connected the 200/600 bulk
publishers but sent < 1 Mbit/s in total, so SFU figures come from the 100 real media candidates only.
(6) Campaign 2 ran on one fleet; see §10 for a harness incident (two campaigns running at once) and
the run it invalidated.

### AWS environment (ap-south-1b, Ubuntu 24.04, Node 22.13, PostgreSQL 16, LiveKit 1.13.11, private IPs)

| Role | Instance | Market |
|---|---|---|
| control plane + PostgreSQL (`cp`) | c7i.large (2 vCPU, 4 GiB, gp3 16 GB) | on-demand |
| LiveKit (`lk`) | c7i.xlarge | spot |
| AI worker, 4 shard processes (`wk`) | c7i.xlarge (4 vCPU, 8 GiB) | on-demand |
| generators: agents, 100 media candidates, latency observer (`gen1`) | c7i.xlarge | spot |
| impaired candidates (`gen2`) | c7i.large | on-demand |

### Campaign 2 runs (dc5bd1c)

| Run | Candidates | Media candidates | Worker shards (run / total) → watched | Duration | Purpose |
|---|---|---|---|---|---|
| c250 | 250 | 100 | 4 / 10 → 41 | 600 s (ramp 62 s) | load; worker above saturation |
| c500 | 500 | 100 | 4 / 20 → 20 | 600 s (ramp 125 s) | load; worker below saturation |
| c1000 | 1 000 | 100 | 4 / 20 → 17 | 720 s (ramp 250 s) | control-plane limit |
| cf60 | 60 (10 impaired) | 60 | 4 / 4 → 60 | 960 s | faults + netem |
| cs50 | 50 | 50 | 4 / 8 → 25 | 1 800 s | soak with media and worker |

The steady-state window of each run starts 60 s after the ramp and ends 20 s before the end
(`analyze.py`, `--skip 60 --tail 20`).

---

## 2. Per-candidate resource numbers

### Control plane — dc5bd1c (new)

| Run | N | Runtime CPU (one core) | CPU ms per candidate-second | RSS / heap | Event-loop p99 | Write batches/s (p50 / p95 ms) | Event ack p50 / p95 | Save p50 / p95 | Poll p50 / p95 | State (JSON) at end |
|---|---|---|---|---|---|---|---|---|---|---|
| c250 | 250 | 17.3 % | 0.69 | 247 / 66 MB | 14 ms | 10.8 (10 / 90) | 69 / 116 ms | 73 / 122 ms | 1 / 58 ms | 10.3 MB |
| c500 | 500 | 33.0 % | 0.66 | 288 / 79 MB | 21 ms | 16.8 (12 / 92) | 69 / 137 ms | 69 / 145 ms | 1 / 87 ms | 15.5 MB |
| c1000 | 1 000 | 82.2 % | 0.82 | 367 / 121 MB | 62 ms | 19.9 (21 / 416) | 109 / 434 ms | 109 / 434 ms | 26 / 274 ms | 22.2 MB |

* Formula: CPU ms per candidate-second = runtime CPU % / 100 × 1000 / N (`derived.json`
  `control_plane.cpu_ms_per_candidate_second`). Host CPU (2 vCPU, PostgreSQL included): 11 %, 21 %,
  49 %; host memory used 0.87, 0.94, 1.1 GB of 4 GiB.
* Write demand is unchanged (≈ 0.10 events + 0.05 saves + ~0.01 other jobs per candidate per second);
  a batch now writes only the rows it changed (#91), so per-write cost no longer grows with the state.
* c1000 peaked at 103 % for ~20 s at the end of the ramp (joins and starts on top of the steady
  load) and shed 1 % of events (replayed from the agent's WAL, all acknowledged in the end) and 0.5 %
  of saves (retried by the page).
* Console push: ≈ 1.1–1.6 kB/s per console at 250–1 000 candidates.

### PostgreSQL — dc5bd1c (new)

| Run | Commits/s | Inserts/s | Updates/s | WAL | PostgreSQL CPU | Database growth | `control_state` table |
|---|---|---|---|---|---|---|---|
| c250 | 14.6 | 485 | 280 | 1.1 MB/s | 3.6 % | 159 MB/h | 27 MB, 130 dead rows |
| c500 | 20.6 | 790 | 519 | 1.9 MB/s | 6.2 % | 368 MB/h | 47 MB, 196 dead rows |
| c1000 | 23.6 | 1 209 | 976 | 3.0 MB/s | 10.8 % | 461 MB/h | 58 MB, 13 dead rows |

WAL fell 10–40× from campaign 1 (20–45 MB/s on 09ac805): streaming replication and WAL archiving are
now affordable. Database growth (events, outbox, answer revisions) ≈ 0.46–0.74 MB per candidate-hour.

### SFU (LiveKit 1.13.11) — dc5bd1c (new)

| Run | Publishing candidates | Ingest | Egress (worker + 4 viewers × 25 tiles) | LiveKit CPU | RSS |
|---|---|---|---|---|---|
| c250 | 100 | 125.5 Mbit/s | 50.3 Mbit/s (worker watched 41) | 0.60 core | 1.6 GB |
| c500 | 100 | 125.8 Mbit/s | 24.5 Mbit/s (worker watched 20) | 0.51 core | 1.0 GB |
| c1000 | 100 | 126.6 Mbit/s | 20.8 Mbit/s (worker watched 17) | 0.50 core | 0.8 GB |
| cf60 | 60 | 71.5 Mbit/s | 69.4 Mbit/s (worker watched all 60) | 0.45 core | 0.6 GB |
| cs50 | 50 | 63.1 Mbit/s | 25.6 Mbit/s (worker watched 21) | 0.30 core | 0.5 GB |

Per publishing candidate: **1.26 Mbit/s in, 0.0050–0.0061 SFU cores**; the worker pulls ≈ 1.27
Mbit/s per watched candidate (webcam and phone at the top layer, screen at the lowest; same AZ, free).

### AI worker — dc5bd1c (new, real VP8 streams on c7i vCPUs)

| Run | Watched (per process) | Worker CPU (4 processes) | **CPU ms per candidate-second** | Tier 0 samples/s (expected) | RSS total | State |
|---|---|---|---|---|---|---|
| c250 | 41 (8–14) | 3.99 cores, host 100 % | (97, saturated) | 10.8 (82) | 3.2 GB | **saturated**: 13 % of samples taken |
| c500 | 20 (4–6) | 3.40 cores, host 86 % | **170** | 38.1 (40) | 1.9 GB | kept up |
| c1000 | 17 (4–5) | 2.92 cores, host 74 % | **172** | 32.6 (34) | 1.8 GB | kept up |
| cs50 (30 min) | 21 (2–8) | 3.04 cores, host 76 % | **145** | 40.3 (42) | 1.9 GB | kept up; Tier 1 on fewer candidates |
| cf60 | 60 (14–23) | ≈ 4 cores, host 99 %, memory 7.2–7.5 of 7.6 GB | (saturated) | 8.6 (120) | 6.6 GB | **saturated**, one OOM kill |

Formula: sum of the shard processes' CPU (psutil, every thread including WebRTC decoding) × 1000 /
watched candidates (`derived.json` `ai_worker`). Where the time goes (c500, wall ms per second of all
four processes, from `worker-*.jsonl`): Tier 1 — NanoDet 1 045 (14.6 calls/s × 71 ms), YuNet 640 with
landmarks 1 240 (30.4 × 41), head pose 30; Tier 0 — QR read 700 (19.1 × 37), face count 254
(19.1 × 13), **frozen check 259 (38.1 × 6.8 ms)**, placement 63, VAD 30. Fitting the four shards
(CPU = 16 % of a vCPU per candidate, intercept ≈ 6 %) shows the cost is per candidate, because Tier 1
is triggered per candidate (episode and risk triggers) rather than spent as a fixed budget per
process.

* **Sizing figure: ≈ 170 ms per candidate-second, ≈ 5.9 candidates per c7i vCPU, ≈ 47 per
  c7i.2xlarge**, with Tier 1 busy on every candidate (method limit 2). Subtracting the Tier 1 wall time
  per shard gives ≈ 48–60 ms per candidate-second for Tier 0 plus decoding (≈ 17–20 per vCPU); the §12
  local figure (≈ 88 ms per physical core including decode, ≈ 11 per core) is the same work on a full
  core. The frozen check costs ≈ 6.8 ms per camera sample on AWS (≈ 4.2–4.4 ms locally after #152).
* RSS ≈ 95 MB per watched candidate plus ≈ 250 MB per process.
* **Saturation is a cliff, not a slope** (F10): at 8–14 candidates per process (c250), Tier 1 kept
  running 2.7 frames/s per process at 360 ms each and Tier 0 got 2.7 samples/s per process against 20
  expected; flags arrived 26–38 s after the event. On `fix/c2-worker` (#154) Tier 1 yields to Tier 0
  and an overloaded shard reports itself behind (F10, §12).

### Generators (for sizing a rerun)

Agents ≈ 1.6 % of a core per 100 candidates. Media publishers ≈ 42 % of a core per 25 candidates
(4 processes for 100 candidates on a c7i.xlarge, host 43–44 %).

### Carried over from campaign 1 (09ac805 / fe32503, not re-measured)

#### Control plane (09ac805 / fe32503)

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

#### PostgreSQL (09ac805 / fe32503)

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

#### SFU (LiveKit 1.13.11) (09ac805 / fe32503)

| Run | Publishers | Ingest | Egress | LiveKit CPU | RSS |
|---|---|---|---|---|---|
| 09ac805 c100 | 100 candidates | 120 Mbit/s | 163 Mbit/s | 0.58 core | 1.0 GB |
| 09ac805 c250 | 100 candidates + 200 simulcast bulk | 258 Mbit/s | 260 Mbit/s | 0.88 core | 1.9 GB |
| fe32503 a250 | same | 253 Mbit/s (31.6 k pkt/s) | 254 Mbit/s | 1.03 core | 1.9 GB |

Per candidate: **1.2 Mbit/s in** (camera 593 kbit/s, phone 494, screen 110, microphone 32 when
on), ≈ 140 packets/s; ≈ **0.42 cores per 100 Mbit/s of ingest with equal egress**; ≈ 4.8 MB per
participant. With simulcast, the worker on the top layer and proctor views: ≈ 1.5 Mbit/s in,
≈ 1.6 Mbit/s out, ≈ **0.0065 SFU cores per candidate** (500 ≈ 3.2 cores, 1 000 ≈ 6.5 cores).

#### AI worker (09ac805 / fe32503)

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

#### Generators (for sizing a rerun) (09ac805 / fe32503)

Agents 1.3 % of a core per 100 candidates. Media publishers ≈ 3.5 % of a core and ~30 MB per
candidate (one c7i.xlarge carries ~100 candidates). `lk load-test` publishers ≈ 0.1 % each.


---

## 3. Pipeline latency

From the first published frame showing the condition (media log) to: the worker's first sample
showing it (`AI_FLAG.started_at`), the flag readable through the API ("stored"), the queue item, and
the console's view after its push hint. FACE_ABSENT needs ≥ 5 of the last 8 samples without a face
(`ai_worker/faces.py`), i.e. ≥ 4–5 s at 1 sample/s by design; MULTIPLE_FACES opens at once. Only
injections on candidates watched by a running shard can be detected (`derived.json`
`pipeline_latency.injected_candidates_watched`).

### On dc5bd1c (new)

| Run (worker state) | Detected / injected on watched candidates | Worker sample | Stored | Queue item | Console after the item |
|---|---|---|---|---|---|
| cs50 (below saturation) | 7 / 7 MULTIPLE_FACES | p50 0.42 s, max 0.95 s | p50 2.7 s, max 3.2 s | p50 2.8 s, max 3.3 s | p50 0.06 s, max 0.12 s |
| c500 (below saturation) | 2 / 2 FACE_ABSENT | 0.11, 0.84 s | 4.4, 5.3 s | 4.3, 5.3 s | 0.07, 0.13 s |
| c1000 (below saturation) | 1 / 1 MULTIPLE_FACES | 0.29 s | 2.7 s | 2.6 s | 0.23 s |
| c250 (**saturated**, 13 % of samples) | 4 / 4 (one FACE_ABSENT seen only in the queue) | 0.8–7.6 s | 26–32 s | 26–38 s | 0.01–0.24 s |
| cf60 (**saturated**, 15 per process, faults) | 3 / 16 | 47.5 s | 51.7 s | 4.8–51.6 s | 0.11–0.21 s |

Reading: with the worker below saturation, a change is in a sample within one frame interval plus
transport (0.1–1 s), the flag is stored and queued 2.4–3.3 s later for MULTIPLE_FACES and 4–5 s for
FACE_ABSENT (the 5-of-8 rule), and the console sees it within 0.25 s of the queue item. The control
plane adds almost nothing now (it was the dominant delay on fe32503). A saturated worker is the only
failure seen: late by tens of seconds or missed (F10).

#### Carried over (09ac805 / fe32503)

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

### On dc5bd1c (new; run `cf60`: 60 candidates, all with media, 10 behind netem, worker 4 of 4 shards)

Schedule (`loadtest/aws/faults.sh`, seconds after the generators started; actual times from
`faults.jsonl`): netem on the impaired host from +14 s to +871 s (300 ms ± 30 ms, 5 % loss, 10 Mbit/s
for 10 candidates); control-plane SIGKILL at +252 s; LiveKit `systemctl restart` at +432 s; AI worker
shard SIGKILL planned at +540 s; PostgreSQL restart at +673 s.

| Fault | What happened | Candidates | Exam record (`outcomes.json`) |
|---|---|---|---|
| Control-plane SIGKILL, systemd restart | `/health/ready` 200 after **3.9 s**. All 60 agents reconnected: p50 2.7 s, max 6.2 s; every one was **resumed by the server itself** (#127, `LAPTOP_AUTO_RESUMED` × 60) **p50 0.1 s, max 0.44 s** after reconnecting. | 14 events nacked `UNAVAILABLE` and replayed; a few polls/saves failed and were retried. | `EXAM_OUTAGE_CONFIRMED device_offline` × 60 and the offline time **credited automatically** for all 60 (86.4 s in total, ≤ 4.2 s each). The DEGRADED stretch after reconnecting was credited for 33 and left **pending staff approval for 27** (≤ 2.1 s each, 12.8 s in total): see F13. |
| LiveKit restart | `systemctl restart` waited out LiveKit's 90 s graceful drain, so the SFU actually went down at ≈ +522 s; all 120 media participants resumed through the SDK (`sdk_reconnected` × 120 by +530 s), streams restored by +555 s. | Video froze ≈ 5–30 s. | **Media-outage alarm raised at +524 s and cleared at +549 s** (`ended: recovered`, "Live video is back"); STREAM_LOST held back while it lasted, then 52 low-confidence `brief` instants (≤ 4 s) as the last streams came back. But **53 of 60 candidates got FACE_ABSENT at +526–533 s** (4–14 s, one 102 s) and 60 new SCREEN_CODE_MISSING episodes at +530–540 s, from the missing frames: **false flags** (F11), 52 of them in the queue. |
| AI worker shard SIGKILL | **Not executed**: the worker host was saturated (60 candidates on 4 vCPUs, memory 7.2–7.5 of 7.6 GB) and SSH timed out. Instead the kernel **OOM-killed shard 3** at ≈ +808 s; systemd restarted it, it fetched 14 baselines (placement references restored) and re-subscribed its 45 tracks within ≈ 45 s. The exam's worker-silent alarm (no poll for 30 s) was raised during the run. | Nothing. | No flags for that shard's candidates for ≈ 45 s. |
| PostgreSQL restart | `/health/ready` 200 within **4.0 s**; no agent disconnected; 2 saves and 5 polls got 503 `UNAVAILABLE` and were retried. | — | No `server_unavailable` credit (the stall was under the 10 s `OUTAGE_GAP_MS`), as designed. |

Answers: **0 lost** — 678 acknowledged answers read back before submitting (576 + 102 impaired),
189 written answers checked after submission, all 60 submitted.

Network impairment (10 candidates): all joined and started (join p50 0.69 s vs 0.22 s), heartbeat RTT
p50 0.34 s, event ack p50 / p95 0.43 / 0.61 s, saves p50 / p95 0.43 / 0.97 s (vs 0.10 / 0.12 s
unimpaired), 936 of 938 events acknowledged, reconnect after the control-plane kill p50 4.3 s (vs
2.6 s), auto-resume p50 0.39 s.

The worker in cf60 was over its capacity (15 candidates per process, every candidate watched), and
**13 of the 16 injected 25-second events were never flagged**; the other 3 reached the queue 5–52 s
after the first switched frame (F10).

### Carried over: on 09ac805 (run `cf60`: 60 candidates, 10 impaired, same schedule: control plane SIGKILL +240 s, LiveKit restart +420 s, worker shard SIGKILL +540 s, PostgreSQL restart +660 s, netem from the start to +840 s)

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

### Carried over: on fe32503 (run `af60`: 60 candidates, 10 of them impaired, faults by `loadtest/aws/faults.sh`)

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

### On dc5bd1c (new; run `cs50`: 50 candidates for 30 minutes with media and the AI worker)

50 candidates, all publishing media, the worker running 4 of 8 shards (21 watched, below
saturation), injections every 60 s. Every candidate joined, worked and submitted; 8 892 of 8 892
events acknowledged; **0 lost** of 1 101 answers read back and of 278 written answers checked after
submission. (Shortened from the planned 45 minutes to stay inside the hosts' 3-hour limit after the
c1000 rerun.)

| Minute | Control-plane CPU | RSS / heap MB | Loop p99 | Event ack p50 | Save p50 | Database | `control_state` | Worker CPU (4 processes) / RSS | LiveKit CPU |
|---|---|---|---|---|---|---|---|---|---|
| 5 | 5.2 % | 176 / 43 | 12 ms | 97 ms | 103 ms | 20.4 MB | 6.8 MB | 3.04 cores / 1 881 MB | 31 % |
| 10 | 5.1 % | 182 / 46 | 12 ms | 109 ms | 103 ms | 23.2 MB | 8.0 MB | 3.05 / 1 882 | 30 % |
| 15 | 4.9 % | 183 / 52 | 11 ms | 109 ms | 82 ms | 26.2 MB | 9.5 MB | 3.03 / 1 890 | 30 % |
| 20 | 4.6 % | 185 / 42 | 11 ms | 109 ms | 92 ms | 27.6 MB | 9.6 MB | 3.05 / 1 895 | 30 % |
| 25 | 4.7 % | 187 / 44 | 11 ms | 103 ms | 103 ms | 28.6 MB | 9.1 MB | 3.05 / 1 903 | 31 % |
| 29 | 4.8 % | 189 / 36 | 12 ms | 103 ms | 97 ms | 31.1 MB | 10.2 MB | 3.03 / 1 904 | 31 % |

(`cp/probe.jsonl`, `gen1/agents-gen1.metrics.jsonl`, `cp/pg.jsonl`, `wk/worker-*.jsonl`,
`lk/sys-lk.jsonl`, 60-s means at each minute.)

Reading:
* **Flat.** On 09ac805 the same 50-candidate soak went from 17 % to 70 % CPU and 115 → 217 ms
  write latency in 45 minutes because every write serialised a growing state (§5 below, F1). On
  dc5bd1c CPU, latency and heap do not move; the state at the end was 3.2 MB (the seat-scaled caps
  of §12 hold), WAL 0.37 MB/s, database growth 28 MB/h.
* Worker: 145 ms per candidate-second at 21 watched (Tier 1 ran on fewer candidates than in c500),
  40.3 of 42 samples/s, RSS growth ≈ 23 MB over 25 minutes for the four processes (≈ 1 MB/min, no leak
  of note at this length). All 7 injections on the watched candidate were flagged: worker sample
  p50 0.42 s, queue item p50 2.8 s (MULTIPLE_FACES).
* No false flags: the only worker findings besides the harness's standing episodes were the 7
  injected MULTIPLE_FACES and 3 LOOKING_AWAY_PATTERN (Tier 1 head pose on the synthetic face).

### Carried over: `cs50` on 09ac805 (control plane only)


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

### New in campaign 2 (dc5bd1c)

#### F9. A simultaneous submit sheds submissions (control plane, end of exam)

Every simulated candidate submits within a few seconds of the end (read-back, poll, `POST
/candidate/submit`). At 500 the control plane went from 33 % to 115 % for ~5 s, batch p50 from 12 to
189 ms, and jobs that waited more than `QUEUE_MAX_WAIT_MS` (7 s, `server/src/db/checkpoint.ts:188`)
were shed with 503 `OVERLOADED` and `Retry-After: 2`: **77 of 500 submissions in c500, 327 of 1 000
in c1000** (`agents-gen1.summary.json` `submit.503.OVERLOADED`; `cp/probe.jsonl` at +613–623 s in
c500). Nothing was lost: those attempts stayed open (`outcomes.json` `open_holds.device_offline` 77 /
327, because the simulated laptops then closed), and the deadline would submit them. But the
candidate page (`admin/src/pages/Candidate.tsx:309`) only shows an error, while autosave retries
`OVERLOADED` by itself (`admin/src/autosave.ts:17`). Options: retry the submission after Retry-After in
the page; give submissions their own queue or a longer wait than background writes; or spread a
fixed-end exam's submits (the deadline path already does them server-side). Real candidates submit
over minutes, so this is the worst case, but a 1 000-seat exam with a hard end and a "submit now"
announcement comes close.

#### F10. The AI worker falls off a cliff above ≈ 7 candidates per process; Tier 1 does not yield to Tier 0

Below saturation the worker costs ≈ 170 ms per candidate-second with Tier 1 busy on every candidate
(§2). Above it, Tier 1 keeps its rate while Tier 0 is starved: in c250 (8–14 candidates per process)
each process spent ≈ 1.3 s of wall time per second in Tier 1 (NanoDet 360 ms per call under
contention) and took 2.7 Tier 0 samples/s against 16–28 expected, so FACE_ABSENT and MULTIPLE_FACES
were flagged 26–38 s after the event instead of ≈ 5 s, and short events would be missed. The pacer
backs every track off (`samples_backed_off` in `worker-*.jsonl`) but nothing tells staff that the
worker is behind. Directions: let Tier 1 run only on time Tier 0 left over (or cap Tier 1 as a CPU
share per process, not as frames per second), alarm on sustained back-off (sample interval > 2 s) as
the worker-silent alarm does for a silent shard, and size workers at ≤ 5 candidates per c7i vCPU with
Tier 1 on (§8).

**Fixed on `fix/c2-worker` (#154 item 4; measured locally, §12 "AI worker under overload").** Tier 1
now yields to Tier 0: the Tier 1 time spent inside a Tier 0 sample is no longer charged to the Tier 0
pacer (it was what backed the light checks off), and a load governor (`ai_worker/health.py`) checks
every watched frame against the base sampling schedule and halves Tier 1's budget share each second
while Tier 0 falls short, down to off (pre-exam windows excepted). Each shard reports `behind` with
its state poll when, for 15 s, Tier 0 is under 70 % of its samples, Tier 1 had to be shed, or its
watchdog runs 2 s late; the console shows an exam-wide "Automatic checks behind" warning (system item
`worker_behind`, medium) until every shard has kept up for 30 s. The per-candidate costs and the
sizing figures above are unchanged: an overloaded shard now degrades the heavy checks first and says
so, instead of losing the light ones silently. Not re-measured on AWS.

#### F11. "No frames" counts as "no face": FACE_ABSENT when a camera stream stops for any reason

`ai_worker/service.py:703` deliberately observes zero faces when a laptop camera delivers no frames.
In c250, when the publishers stopped at the end, **all 41 watched candidates got FACE_ABSENT within
598–603 s** (episodes of 11–18 s; `cp/outcomes.json` episodes, generator stop at +600 s); in c500, 3
candidates with no injection got FACE_ABSENT for 5–14 s while their streams were starting (+82, +90,
+125 s, during the ramp). A real candidate whose webcam stalls is covered by STREAM_STALLED /
STREAM_LOST, which the media-outage rules (#144/#146/#150) hold back during an SFU outage; FACE_ABSENT
from missing frames has no such hold. **Confirmed in cf60 (§4): the LiveKit restart flagged
FACE_ABSENT on 53 of 60 candidates** (+526–533 s, 4–14 s each, 52 queue items) and opened 60 new
SCREEN_CODE_MISSING episodes on the phones, while the media-outage alarm correctly covered the
STREAM_LOST side. These are false flags raised against every candidate by a server-side outage.
Suggest: treat "no frames for the sample" as unknown (no observation) rather than zero faces, or hold
worker findings that start during a media-outage alarm (and its settle time) the way STREAM_LOST is
held.

**Fixed on `fix/c2-worker` (#154 item 1), in the worker.** Missing frames are no longer fed to the
face count or the screen code: a stalled, muted, starting or ending camera, or one frozen by an SFU
restart, is STREAM_STALLED only (and the server's STREAM_LOST and media-outage alarm). FACE_ABSENT
needs frames seen without a face (samples more than 8 s apart are not one run); SCREEN_CODE_MISSING
counts 45 s of sampled time (a gap of more than 8 s without frames pauses it). With that, a media
outage raises neither from the missing frames, so the server needs no hold for them: a hold would
also hide what frames that do arrive show, and would reopen the collusion question #146 closed for
STREAM_LOST. The server is unchanged for these types.

#### F12. A 3-second SCREEN_CODE_MISMATCH on a live-QR phone (low confidence)

In c500, candidate 0 (phone encoding the session's real screen code) had one SCREEN_CODE_MISMATCH
episode of 3 s at +88 s, during the ramp, and none afterwards. It may be a code rotation racing the
phone's re-render (the harness renders the code it fetched). Worth one look; not seen in c250 or
c1000.

**Cause found (#154 item 5): the load generator, not the worker.** Both mismatch episodes (c500 +88 s,
and the same candidate in cf60 at +531 s, during the LiveKit restart) start 3.1 s and 2.2 s into a 6 s
code window, past the 2 s in which the previous window's code is still accepted, and end inside the
same window (5.8 s, 4.5 s), when the phone showed the current code: the phone was showing the
previous window's code. In both 10 s intervals that generator process was starved (CPU 85-98 %, its
live phones at 4.6-7.5 of 15 frames/s; in c500 the same candidate's webcam had stalled 83.6-88.1 s,
so the mismatch began 30 ms after its frames resumed). `loadtest/media.py`'s live phone refreshed its
code only on its participant loop's 2 s poll and kept pushing the last code it had, so a starved loop
showed an expired code, which the worker rightly called wrong. A QR decode returns the exact payload
or nothing (Reed-Solomon and the `PPSC1:` prefix), so a partial or blurred frame reads as no code,
not a wrong one. Fixed in the harness: the live phone refreshes 250 ms after each window ends, as the
desktop app does, and never shows a code past its validity (`expired_frames` in the media stats).

#### F13. After a control-plane restart, a reconnect's DEGRADED stretch is confirmed only for the first laptops back

In cf60 the control plane was SIGKILLed at +252 s and back at ≈ +254 s. All 60 laptops' offline time
was confirmed as server outage and credited (`EXAM_OUTAGE_CONFIRMED device_offline` × 60). The short
DEGRADED (`device_interrupted`) stretch between each reconnect and the automatic resume was confirmed
and credited only for the **33 laptops that reconnected by +255.1 s**; for the **27 that reconnected
at +255.13–258.45 s** — all within seconds, far inside the 2-minute `RECONNECT_WINDOW_MS` — it was not
confirmed and sits in `pendingCredits` waiting for staff (0.1–2.1 s each, 12.8 s in total;
`outcomes.json` `pending.device_interrupted`, timeline events per session in the raw
`cp/outcomes.json`). The cut-over coincides with the moment fewer than half the room was still
offline, so the confirmation appears to come from the gateway-drop rule (≥ 20 and ≥ 50 % offline)
rather than from the server-outage rule that docs/assessment-operations.md describes ("a laptop
still offline or interrupted when the server comes back is part of the outage … for a reconnect
window of 2 minutes"). All 10 impaired (slow-network) candidates were among the 27. The amounts are
small here, but the rule decides whether time is added back without staff, and a longer reconnect
(slow network, many laptops) would accumulate it; with more than 60 s pending a CLOCK_HOLD_REVIEW
item would be raised for time the server itself caused.

#### Harness issues found and fixed in campaign 2 (not product)

* `pp.sh stopgen` did not stop `media.py` child processes (they run as `/opt/venv/bin/python
  /opt/pp/loadtest/media.py`); fixed.
* Two campaign scripts ran at the same time after an interrupted session (a stopped background task
  left its `bash` running): they reset each other's database and doubled the generators of the first
  c1000 run, which then showed a reconnect storm (24 855 `4409 takeover` closes, every candidate
  driven by two agents). That run is **discarded** (`loadtest/out/aws-c1000-invalid-duplicated`) and
  c1000 was rerun; `campaign.sh` now takes a lock and clears a label's remote directory before a run.
* `lk load-test` (current LiveKit CLI) connects but sends almost nothing (method limit 5).
* `pp.sh fault livekit` uses `systemctl restart`, which waits out LiveKit's 90 s graceful drain before
  the SFU goes down; the outage started ≈ 90 s after the logged fault time (§4). Use `systemctl kill`
  for an abrupt SFU failure.

### Campaign 1 findings: status on dc5bd1c

| Finding (campaign 1) | Status on dc5bd1c |
|---|---|
| F1. Each write job serialised the whole state | **Fixed by #91 and confirmed on AWS**: CPU per candidate-second flat at 0.66–0.82 ms from 250 to 1 000 candidates; WAL 1–3 MB/s. |
| F2. Checkpoint churn filled the disk | Fixed (migration 023); `control_state` 27–58 MB, ≤ 200 dead rows. |
| F3. Tier 1 models per track | Fixed; worker RSS ≈ 95 MB per watched candidate + 250 MB per process. |
| F4. Database loss left the control plane 503 | Fixed upstream; see §4 for the PostgreSQL restart on dc5bd1c. |
| F5. Worker decodes every frame | Fixed in #127 (sampled conversion, screen at the lowest layer); decoding is no longer the main cost — Tier 1 is (F10). |
| F6. No worker sharding | Fixed (#127); used in every run here. |
| F7. Webhook loss | Reconciliation every 30 s (#127). |
| F8. Defaults that stop a large exam | Fixed (#127): 1 000 agents from one generator address connected without tuning. |

The campaign-1 text of F1–F8 follows for reference.

#### F1. Each write job still serialises the whole state (control plane CPU) (campaign 1)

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

#### F2 (crash, fixed). Checkpoint churn fills the disk (campaign 1)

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

#### F3 (crash, fixed). AI worker loaded Tier 1 models per track (campaign 1)

`ai_worker/tier1.py` `TrackTier1._models` created an `ObjectDetector` and a `FaceAnalyzer` (NanoDet
+ YuNet + SFace, ≈ 80 MB) for every track ever triggered; over a 3-hour exam random audits reach
almost every session. On AWS, four shard processes grew to 3–4.7 GB each within a minute and were
OOM-killed in a loop. **Fixed** (commit "AI worker: load Tier 1 models once per worker"): one
instance per worker, calls serialised (`SharedModel`), test
`tests/test_ai_worker_tier1.py::test_tier1_models_are_loaded_once_and_shared_by_every_track`.
After the fix the remaining memory is ≈ 80 MB per watched candidate (three video decoders and
buffers), which still OOM-killed shards at ~50 candidates per 2 GB process on 09ac805 — size worker
RAM at 100 MB per candidate.

#### F4 (fixed upstream). Database loss left the control plane permanently 503 (campaign 1)

Seen on fe32503 (§4). 09ac805 reconnects, reports liveness from the durable store and exits for a
supervised restart.

#### F5 (partly fixed, #127). The worker decodes every frame of the top layer of three video tracks (campaign 1)

`ai_worker/service.py:903` (`VideoStream(..., RGB24)`) receives and converts every frame
(15 fps) of the webcam and phone at 640×480; the room is joined with auto-subscribe
(`:315`) and no video quality, so the top simulcast layer arrives; `:801` drains the 1280×720
screen share for the stall watchdog. Tier 0 runs YuNet at 320 anyway. Subscribing webcam and
phone at the middle layer (320×240) and the screen at the lowest, or dropping frames before
conversion, roughly halves CPU per candidate and cuts SFU egress to the worker by ~4×.

#### F6 (fixed, #127). No worker sharding; OpenCV thread pool unbounded (campaign 1)

One worker process watches a whole exam (`ai_worker/service.py:555` subscribes every candidate
track), so a large exam is capped by one Python process. `loadtest/worker_shard.py` shows the
shape of the fix. OpenCV's default pool (one thread per host core per process) oversubscribed a
host running one worker per core (per-call times 3–6× higher): set `cv2.setNumThreads(1)`.

#### F7 (fixed, #127). Webhook loss when the control plane is saturated (campaign 1)

LiveKit drops webhooks once its queue is full (fe32503 a500: 1 470 dropped in 6 minutes), so
STREAM_LOST / STREAM_RESTORED and participant events never reach the timeline. A periodic
reconciliation against `RoomService.ListParticipants` would repair it; F1 removes the cause.

#### F8 (fixed, #127). Defaults that stop a large exam (campaign 1)

* `GATEWAY_MAX_CONNECTIONS` defaults to 256 (`server/src/config.ts:101`): candidates beyond it
  get close code 4429 and reconnect in a loop. All runs set 2000.
* Every reconnect sets an in-exam session to DEGRADED (`server/src/gateway.ts:429`) and needs an
  invigilator's EXAM_RESUME; after a control-plane restart that is every candidate at once.
* `PG_POOL_MAX` 40 (`server/src/db/pool.ts:11`) is ample.

#### What held up (campaign 1)

No acknowledged answer lost (read-back before submit: fe32503 local 556 + AWS 685; 09ac805 local
8 + 161 + 655, AWS c100 902, c250 1 701, c500 2 003, cf60 670, cs50 1 598; after submit via
`verify.ts`: 09ac805 AWS c100 217, c250 372, c500 252, cs50 397 written answers). Two harness artefacts were found and fixed along the way (an autosave in flight during
the read-back; unreadable answers counted as lost in an early version). Event acknowledgement and
WAL replay de-duplicated correctly. Reads stayed fast. Console push is cheap. LiveKit and worker
restarts recover by themselves.


---

## 7. Recommended tunables

Changed for dc5bd1c are marked **(new)**; the rest is carried over and still applies.

| Tunable | Where | Recommended | Why |
|---|---|---|---|
| Worker shards and density **(new)** | `AI_WORKER_SHARD=i/n`, one process per vCPU | **≤ 5 candidates per c7i vCPU with Tier 1 on** (≈ 40 per c7i.2xlarge); ≤ 15 if Tier 1 is limited to flagged candidates | F10: 170 ms per candidate-second measured; above ≈ 7 per process the worker collapses. Start every shard (one silent shard raises the worker-silent alarm). |
| Worker Tier 0 sampling | `AI_WORKER_SAMPLE_FPS` (1) | 1 | FACE_ABSENT needs 5 of 8 samples (~5 s at 1 fps). Alert on sustained back-off (F10). |
| Worker CPU budget per sample | `AI_WORKER_CPU_BUDGET_MS` (250) | 250 | A backed-off track (up to 5 s) misses absences shorter than ~25 s. |
| Tier 1 budget **(new advice)** | `AI_WORKER_TIER1_FPS` (4) | 4, but treat it as per candidate when sizing | Measured Tier 1 time scales with triggered candidates (§2); 2 would roughly halve the worker cost when many candidates are flagged. |
| Tier 1 object model | `AI_WORKER_OBJECT_MODEL` | nanodet | YOLOX is 13× slower. |
| OpenCV threads | `AI_WORKER_CV_THREADS` (1) | 1 | F6. |
| Worker subscription layer | screen LOW; webcam/phone top layer | as is | Decoding is now a minor cost (F5 fixed). |
| Simulcast / bitrates | `agent/live_publisher.py:36` `VIDEO_ENCODING` | camera 700 kbit/s @ 15 fps top with simulcast; screen cap 900 kbit/s @ 5 fps; phone 500 kbit/s @ 15 fps with simulcast | Grid tiles take the lowest layer, the focused candidate the top. |
| Write queue wait **(new)** | `QUEUE_MAX_WAIT_MS` 7 000 (`checkpoint.ts:188`) | keep; add a page-side retry of submit after `Retry-After` | F9. |
| Group commit | `CHECKPOINT_GROUP_COMMIT_MS` (100), `MAX_BATCH` 32 | keep | Batches are 10–21 ms at 250–1 000 candidates. |
| Checkpoint vacuum | migration 023; `autovacuum_naptime` | as in 023; naptime 5–10 s | ≤ 200 dead rows in every run. |
| PostgreSQL | `shared_buffers` 25 % RAM, `max_wal_size` ≥ 2 GB, `synchronous_commit=on` | | WAL is now 1–3 MB/s (≈ 4–11 GB/h at 1 000): a streaming replica and WAL archiving are affordable. |
| Max agent connections | `GATEWAY_MAX_CONNECTIONS` (1500) | ≥ 1.2 × peak concurrency | 1 000 agents from one address connected with the defaults (c1000 set 2000). |
| Control-plane processes **(new)** | one Node.js process | ≤ 1 000 candidates per process | c1000: 82 % of one core steady, 103 % at the end of the ramp. |
| Room reconciliation | `MEDIA_RECONCILE_SECONDS` (30) | 30 | F7. |
| Console push tick | `push.ts:42` `tickMs` 250 | 250 | 1.1–1.6 kB/s per console at 250–1 000 candidates. |
| Postgres pool | `PG_POOL_MAX` 40 | 20 | Per-row persists only. |
| Candidate page poll | `Candidate.tsx` (4.5–6 s) | keep | Poll p50 1–26 ms, p95 58–274 ms at 250–1 000. |

---

## 8. Recommended instances (ap-south-1)

Sized from the dc5bd1c per-candidate figures with an 80 % utilisation target (formulae in §9).
"Measured" means a run at that size held; other rows are projections from the per-candidate figures
beyond the quota-limited test size (the worker was measured at ≤ 60 watched candidates, the SFU at
100 publishers, the control plane at 1 000).

| Concurrent candidates | Control plane + PostgreSQL | LiveKit (cores needed with simulcast) | AI workers, Tier 1 on every candidate (170 ms) | AI workers, Tier 1 on flagged only (≈ 60 ms, projection) |
|---|---|---|---|---|
| 100 | c7i.large (projection ≈ 7 % CPU) | c7i.xlarge (0.8) | 3 × c7i.2xlarge (21 vCPU) | 1 × c7i.2xlarge |
| 250 | c7i.large (**measured c250**: 17 %) | c7i.xlarge (2.0) | 7 × c7i.2xlarge (53 vCPU) | 3 × c7i.2xlarge |
| 500 | c7i.large (**measured c500**: 33 %; F9 at the final submit) | c7i.2xlarge (4.0) | 14 × c7i.2xlarge (106 vCPU) | 5 × c7i.2xlarge |
| 1 000 | c7i.large holds (**measured c1000**: 82 %) but without headroom: c7i.xlarge with PostgreSQL on its own c7i.large | c7i.4xlarge (7.9; a room stays on one node) | 27 × c7i.2xlarge (213 vCPU) | 10 × c7i.2xlarge |

AI workers need ≈ 100 MB of RAM per watched candidate plus 250 MB per process (a c7i.2xlarge with 8
processes of 5 candidates uses ≈ 6 GB of 16). Spot is fine for AI workers (they restore baselines on
restart, §4) and generators; keep the control plane, PostgreSQL and LiveKit on-demand.

---

## 9. Cost model

Everything in this section is printed, step by step, by `python loadtest/cost_model.py` (the default
run is saved as `docs/capacity-evidence/cost-500-tier1-all.txt`, the Tier-0 projection with
`--worker-ms 60` as `cost-500-tier0-projection.txt`). Inputs are either a measured figure from a
`derived.json` or a price from the captured Price List output.

### Prices (ap-south-1, re-read 29 Nov 2026, 08:29 UTC)

| Item | Price | Source (captured output in `docs/capacity-evidence/`) |
|---|---|---|
| c7i.large / xlarge / 2xlarge / 4xlarge, on-demand Linux | $0.08925 / $0.1785 / $0.357 / $0.714 per h | `aws pricing get-products --region us-east-1 --service-code AmazonEC2` filtered to instanceType, location "Asia Pacific (Mumbai)", Linux, Shared, preInstalledSw NA, capacitystatus Used; effective 1 Nov 2026 (`prices-ec2.txt`, with SKUs) |
| same, spot (cheapest AZ) | $0.0396 / $0.0640 / $0.1346 / $0.2476 per h | `aws ec2 describe-spot-price-history --region ap-south-1 --product-descriptions Linux/UNIX` at 08:29 UTC; all three AZs listed in `prices-ec2.txt`. Spot moves hourly; the other AZs were up to 24 % higher. |
| Internet egress | $0.1093 per GB (first 10 TB/month) | AWSDataTransfer, fromLocation Mumbai, transferType "AWS Outbound", usagetype APS3-DataTransfer-Out-Bytes (`prices-other.txt`) |
| Inter-AZ | $0.010 per GB each way | AWSDataTransfer IntraRegion, APS3-DataTransfer-Regional-Bytes (not used: one AZ) |
| EBS gp3 | $0.0912 per GB-month | AmazonEC2 Storage, volumeApiName gp3, APS3-EBS:VolumeUsage.gp3 |
| Public IPv4 | $0.005 per address-hour | AmazonVPC, APS3-PublicIPv4:InUseAddress (effective 17 Nov 2026) |
| S3 Standard | $0.025 per GB-month (first 50 TB) | AmazonS3, General Purpose, APS3-TimedStorage-ByteHrs |
| USD→INR | 93.35 | RBI/FBIL reference rate of 19 Nov 2026 (carried over from campaign 1; not re-read) |

### Measured inputs (dc5bd1c)

| Input | Value | Evidence |
|---|---|---|
| AI worker CPU | 170.2 ms per candidate-second | `c500/derived.json` `ai_worker.cpu_ms_per_candidate_second` (20 watched, 38.1 of 40 samples/s, not saturated); c1000 gives 171.7 |
| SFU CPU | 0.00506 cores per publishing candidate | `c500/derived.json` `livekit.cores_per_media_candidate` (c250 0.00596, c1000 0.00495) |
| SFU ingest | 1.258 Mbit/s per publishing candidate | `c500/derived.json` `livekit.ingest_mbps_per_media_candidate` |
| Control plane | 33 % of one c7i.large core at 500 | `c500/derived.json` `control_plane.runtime_cpu_pct_of_one_core` |
| Candidate downlink | 2.1 MB per candidate-hour | `c500/summary.json` `hosts.cp.net_tx_mbps` 2.31 Mbit/s ÷ 500 × 3600 ÷ 8 (API, gateway and push traffic; page assets not included) |

### Assumptions (carried over, not measured)

* Exam: 500 candidates × 3 h = 1 500 candidate-hours; 1 h of setup billed; 20 exams a month.
* Simulcast adds 25 % to SFU ingest and CPU (method limit 1).
* Proctors: one per 25 candidates on the grid's lowest layer (~45 kbit/s per tile) plus one focused
  candidate at the top layer → 0.075 Mbit/s of internet egress per candidate.
* Evidence on S3 Standard: check evidence 2.3 MB per candidate kept 3 months; 20 % flagged with
  4 MB of clips kept 12 months with their check evidence (`server/src/retention.ts`).
* TURN: LiveKit's embedded TURN (SFU CPU only). A third-party TURN at ~$0.40/GB for 10 % of candidates
  would add ≈ $40 per exam (campaign-1 figure).
* An always-on c7i.large with 50 GB gp3 holds the control plane between exams.

### Per 500-candidate exam, step by step

1. **AI workers**: 500 × 170.2 ms ÷ 1000 = 85.1 vCPU busy; ÷ 0.8 utilisation = 106.4 vCPU →
   ⌈106.4 ÷ 8⌉ = **14 × c7i.2xlarge**.
2. **LiveKit**: 0.00506 × 500 × 1.25 ÷ 0.8 = 3.95 cores → **c7i.2xlarge** (8 vCPU); ingest 500 × 1.258
   × 1.25 = 786 Mbit/s.
3. **Control plane + PostgreSQL**: **c7i.large** (33 % of one core measured at 500).
4. **Compute per hour**: c7i.large $0.0892 + c7i.2xlarge $0.357 + 14 × c7i.2xlarge (spot 14 ×
   $0.1346 = $1.884; on-demand 14 × $0.357 = $4.998) + 16 public IPv4 × $0.005 = $0.080 →
   **$2.411/h mixed**, $5.524/h all on-demand.
5. **Compute per exam**: × 4 h billed = **$9.64 mixed**, $22.10 on-demand.
6. **Proctor egress**: 500 × 0.075 Mbit/s × 3 h × 3600 s ÷ 8 ÷ 1000 = 50.6 GB × $0.1093 = **$5.53**.
7. **Candidate downlink**: 500 × 2.1 MB/h × 3 h = 3.15 GB × $0.1093 = **$0.34**.
8. **Evidence**: 1.15 GB × $0.025 × 3 months + 0.63 GB × $0.025 × 12 months = **$0.28**.
9. **EBS**: 16 hosts × 16 GB × $0.0912 × 4 h ÷ 730 h = **$0.13**.
10. **Total per exam**: $9.64 + $5.53 + $0.34 + $0.28 + $0.13 = **$15.92 (₹1 486)**, i.e.
    $15.92 ÷ 1 500 = **$0.0106 (₹0.99) per candidate-hour**. All on-demand: **$28.38 (₹2 649)**,
    $0.0189 per candidate-hour.

| Component (mixed market) | Per exam | Share |
|---|---|---|
| AI workers 14 × c7i.2xlarge spot × 4 h | $7.54 | 47 % |
| Proctor egress | $5.53 | 35 % |
| LiveKit c7i.2xlarge × 4 h | $1.43 | 9 % |
| Control plane c7i.large × 4 h | $0.36 | 2 % |
| IPv4, EBS, downlink, evidence | $1.07 | 7 % |
| **Total** | **$15.92** | |

**If Tier 1 runs only on flagged candidates** (projection: ≈ 60 ms per candidate-second, i.e. Tier 0
and decoding only): 5 × c7i.2xlarge, $4.62 compute, **$10.83 (₹1 011) per exam, $0.0072 per
candidate-hour** (`cost-500-tier0-projection.txt`).

### Monthly, 20 exams of 500 for 3 hours

| Component | Formula | USD | INR |
|---|---|---|---|
| Compute (mixed) | 20 × $9.64 | 192.9 | 18 007 |
| Internet egress | 20 × ($5.53 + $0.34) | 117.6 | 10 978 |
| Evidence storage, steady state | 20 × (1.15 GB × 3 + 0.63 GB × 12) × $0.025 | 5.5 | 513 |
| Always-on control plane | c7i.large $0.08925 × 730 h + 50 GB × $0.0912 | 69.7 | 6 506 |
| **Total** | | **≈ 386** | **≈ 36 000** |

With Tier 1 on flagged candidates only: ≈ $285 (₹26 600) a month.

### Uncertainty and what was extrapolated

* **AI worker (largest item)**: measured on 17–20 watched candidates on one 4-vCPU host; the two
  unsaturated runs agree within 1 % (170.2 and 171.7 ms), and per shard the slope is 16 % of a vCPU
  per candidate (4–6 candidates per process). The 14-host figure extrapolates that linearly to 500.
  The real cost depends mostly on how many candidates have Tier 1 running: between ≈ 60 ms (none) and
  ≈ 170 ms (all), i.e. 5–14 c7i.2xlarge per 500 and $10.8–15.9 per exam. Spot prices move hourly
  (other AZs were up to 24 % higher).
* **SFU**: measured with 100 publishers (single-layer, no simulcast) and ≤ 41 subscribers per track;
  ±20 % (c250 0.0060, c1000 0.0050 core per candidate). Real proctor egress (assumed 0.075 Mbit/s per
  candidate) is the second-largest item and was not measured.
* **Control plane**: measured to 1 000; per-candidate CPU within 0.66–0.82 ms (±12 %).
* **Bandwidth to candidates** excludes page assets (cached static files, ≈ 1–2 MB once per
  candidate).

Campaign 1 (09ac805 prices and projections, superseded): $12.89 per exam mixed, $326 a month; its AI
tier assumed ≈ 7 candidates per core after F5 and has been replaced by the measured figure above.

---

## 10. AWS campaign log, resources and spend

Every instance: tag `Project=phone-proctor-test` (and `Name=pptest-<role>`), user data
`shutdown -h +180` at boot, `--instance-initiated-shutdown-behavior terminate`, root gp3 volume
with `DeleteOnTermination=true`, auto-assigned public IPv4 (no Elastic IPs, no snapshots), one
security group `pptest-sg` admitting only the operator's public IP and the group itself, key pair
`pptest-key`. No real data was ever on them.

### Campaign 2 (29 Nov 2026, dc5bd1c)

Quota on the day: 8 spot + 8 on-demand vCPUs (`aws service-quotas get-service-quota` L-34B43A08 and
L-1216C47A = 8.0); the increase requests (32 on-demand, 48 spot, filed 28 Nov) were still
`CASE_OPENED`. Nothing tagged was left from earlier (`pp.sh verify` empty before `up`).

| Role | Instance | Type | Market | Launched (UTC, `describe-instances` LaunchTime) | Terminated (UTC) |
|---|---|---|---|---|---|
| cp | i-0257e703245144b95 | c7i.large | on-demand | 08:16:52 | 10:16:59 (`pp.sh down`) |
| lk | i-0b87eb91322cbca2f | c7i.xlarge | spot | 08:16:56 | 10:16:59 (`pp.sh down`) |
| wk | i-0e2f6415921e58533 | c7i.xlarge | on-demand | 08:17:00 | 10:16:59 (`pp.sh down`) |
| gen1 | i-090963436df8aca5e | c7i.xlarge | spot | 08:17:03 | 10:16:59 (`pp.sh down`) |
| gen2 | i-0ca22596170884fb2 | c7i.large | on-demand | 08:17:09 | 10:16:59 (`pp.sh down`) |

Timeline (UTC): fleet up 08:17, code deployed 08:20–08:25; c250 08:25–08:37; c500 08:38–08:49;
first c1000 08:51–09:05 **discarded** (a second campaign script was running at the same time, §6);
c1000 rerun 09:14–09:27; cf60 09:28–09:45; cs50 09:45–10:16; collected, `pp.sh down` at 10:16:59;
`pp.sh verify` then listed only the five instances as `terminated` (AWS keeps them visible for about an
hour) and no volumes, addresses, snapshots, security groups, key pairs or network interfaces
(`docs/capacity-evidence/spend.txt`). No spot interruption.

**Spend.** `aws ce get-cost-and-usage --time-period Start=2026-11-27,End=2026-11-30 --granularity DAILY
--metrics UnblendedCost --group-by Type=DIMENSION,Key=SERVICE` (run at 09:00 and again at the end;
output in `docs/capacity-evidence/spend.txt`) had not yet posted any EC2 compute for 28 or 29 Nov
(only "EC2 - Other" $0.0012 and $0.015, estimated; Cost Explorer lags up to 24 h), so the spend is
estimated from instance-hours × price:

| Item | Hours (launch → 10:16:59) | Price | Cost |
|---|---|---|---|
| cp c7i.large on-demand | 2.002 | $0.08925/h | $0.179 |
| gen2 c7i.large on-demand | 1.997 | $0.08925/h | $0.178 |
| wk c7i.xlarge on-demand | 2.000 | $0.1785/h | $0.357 |
| lk c7i.xlarge spot (ap-south-1b) | 2.001 | $0.0640/h (spot history 02:00, $0.0641 from 10:00) | $0.128 |
| gen1 c7i.xlarge spot (ap-south-1b) | 1.999 | $0.0640/h | $0.128 |
| 5 public IPv4 | 10.0 address-hours | $0.005 | $0.050 |
| 5 × 16 GB gp3 | 2.0 h | $0.0912/GB-month ÷ 730 | $0.020 |
| Data out to the operator (results, ≈ 70 MB) | | $0.1093/GB | $0.008 |
| **Total** | | | **≈ $1.05** |

Campaign 1's ≈ $3 and campaign 2 together stay well under the $10 cap.

### Campaign 1 (28 Nov 2026, carried over)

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
python loadtest/run_local.py --n 25 --duration 600 --live-phone 3 --inject-every 30   # local smoke (add --pg URL)

loadtest/aws/pp.sh verify                                     # nothing tagged Project=phone-proctor-test left
aws service-quotas list-requested-service-quota-change-history --service-code ec2   # quota (8 + 8 vCPU here)
loadtest/aws/pp.sh up && loadtest/aws/pp.sh deploy           # 5 hosts, 3 h self-termination
SOAK_S=1800 loadtest/aws/campaign.sh c250 c500 c1000 cf60 cs50 > loadtest/aws/state/campaign.log 2>&1
#   one campaign at a time (lock in loadtest/aws/state/campaign.lock); fin:LABEL only collects a running run
for r in c250 c500 c1000 cf60 cs50; do
  python loadtest/analyze_aws.py loadtest/out/aws-$r && python loadtest/evidence.py loadtest/out/aws-$r
done
python loadtest/faults_report.py loadtest/out/aws-cf60
python loadtest/cost_model.py
loadtest/aws/pp.sh down                                       # terminate, delete SG and key, verify (prints nothing left)
```

Campaign 2 took 2 h 10 min of fleet time for five runs (c250 15 min, c500 12, c1000 14, cf60 20, cs50
35, plus setup). With a larger quota, raise `MEDIA_N` (one c7i.xlarge generator per 100 media
candidates) and run one worker host per 40 watched candidates.

## 12. Follow-up on the current branch (#127, local)

Measured on `fix/capacity-127` (phase0/hardening at 07cd06e with #91, plus this campaign's
branch and the #127 fixes), on the 8-core Windows development machine, between the two AWS campaigns (campaign 2, §1–§10,
is the AWS rerun).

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

### AI worker under overload after #154 (local, `fix/c2-worker`)

`loadtest/worker_bench.py --tier1 --cores 1 --decode-ms 1.3`: the product worker with Tier 1 on and
every session's risk above its trigger (as on AWS: Tier 1 busy on every candidate), pinned to one
logical core, with VP8 decoding simulated on a thread of its own (1.3 ms of OpenCV work per delivered
frame, §12), per-detector timing from `worker_shard.py`, 25 s warm-up, 40 s measured. "Half core": a
busy loop shares the pinned core, about the share one shard gets of a c7i vCPU (the AWS cliff was not
reproducible on a full local core). Before: phase0/hardening's `ai_worker` (`--code`); after: this
branch; runs interleaved. Light checks per second against one per track per second; Tier 0 is both
cameras (the bench's ratio peaks at ≈ 0.96, frame quantization); Tier 1 is NanoDet calls per second
(also run inside Tier 0 samples); the watchdog ticked 0.95–1.0/s in every run.

| Core | Candidates | Code | Tier 0 samples (ratio) | Face counts/s | Frozen/dark/s | QR reads/s | Tier 1 NanoDet/s | Behind reported |
|---|---|---|---|---|---|---|---|---|
| full | 10 | before | 17.9 of 20 (0.90) | 8.8 of 10 | 17.9 of 20 | 9.0 of 10 | 3.7 | — |
| full | 10 | after | 18.9 of 20 (0.94) | 9.6 | 19.1 | 9.5 | 3.9 | at first, then cleared |
| full | 12 | before | 21.9 of 24 (0.91) | 10.9 of 12 | 21.9 | 11.0 | 3.7 | — |
| full | 12 | after | 22.9 of 24 (0.95) | 11.5 | 22.8 | 11.4 | 3.5 | yes (Tier 1 shed at times) |
| full | 14 | before | 22.3 of 28 (0.80) | 12.0 of 14 | 22.3 of 28 | 10.3 of 14 | 3.8 | — |
| full | 14 | after | 25.6 of 28 (0.92) | 12.8 | 25.6 | 12.8 | 1.8 | yes |
| half | 7 | before | 11.6 of 14 (0.83) | 6.0 of 7 | 11.6 | 5.7 | 3.4 | — |
| half | 7 | after | 13.0 of 14 (0.93) | 6.5 | 13.1 | 6.6 | 2.6 | yes |
| half | 10 | before | **8.2 of 20 (0.41)** | 5.0 of 10 | 8.2 of 20 | 3.3 of 10 | 3.7 (+4.9 Tier 1-only frames/s) | — |
| half | 10 | after | **17.3 of 20 (0.87)** | 8.9 | 17.5 | 8.5 | 1.3 (share 0.1) | yes |
| half | 14 | before | 14.2 of 28 (0.51) | 8.2 of 14 | 14.1 | 6.0 | 3.9 (+4.6) | — |
| half | 14 | after | 19.6 of 28 (0.70) | 9.9 | 19.6 | 9.8 | 0 (off) | yes |

Before, Tier 1 kept its rate (3.4–3.9 NanoDet calls/s, plus 4.6–4.9 Tier 1-only frames/s at half a
core) while the light checks fell to 41–51 % of their samples, with nothing reported. After, the
light checks keep 87–95 % up to 10–14 candidates on a full core and 10 on half a core; at 14 on half
a core Tier 0 alone no longer fits (Tier 1 is off, 70 % of samples), and in every after run above
saturation the shard reported itself behind within the warm-up. The per-candidate costs, and so
the sizing figures in §2 and §8, are unchanged. Local and noisy (another day, another load on the
shared machine): compare within a row pair, not across tables.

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

---

## 13. Evidence index (campaign 2, dc5bd1c)

Raw data: `loadtest/out/aws-<run>/<role>/` (git-ignored; per host: `sys-<role>.jsonl` every 5 s from
`sysmon.py`, `journal.log`; `cp/probe.jsonl` every 5 s from `probe.mjs`; `cp/pg.jsonl` every 10 s
from `pgstat.ts`; `wk/worker-<k>.jsonl` every 10 s from `worker_shard.py`; `gen1/agents-gen1.*` and
`gen1/media-gen1-*.jsonl` from the generators; `gen1/latency.jsonl`; `cp/outcomes.json`;
`cp/state_breakdown.json`; `gen1/verify.json`). Committed summaries: `docs/capacity-evidence/<run>/`.
Every run was on commit dc5bd1c (the tarball `pp.sh deploy` shipped at 08:20 UTC on 29 Nov 2026);
times in the raw files are epoch milliseconds, and `run.json` `started` is the generators' start.

How each figure was produced:

```bash
python loadtest/analyze_aws.py loadtest/out/aws-<run>   # -> summary.json (steady-state window: ramp + 60 s .. end - 20 s)
python loadtest/faults_report.py loadtest/out/aws-cf60  # -> faults_report.json
python loadtest/evidence.py loadtest/out/aws-<run>      # -> docs/capacity-evidence/<run>/ incl. derived.json
python loadtest/cost_model.py [--worker-ms 60]          # -> §9 (cost-500-*.txt)
```

| Figure | File and field |
|---|---|
| Control-plane CPU, RSS, heap, loop, batches | `summary.json` `control_plane.*`, `processes.runtime.*` (from `cp/probe.jsonl`, `cp/sys-cp.jsonl`) |
| CPU ms per candidate-second (control plane, worker) | `derived.json` `control_plane.cpu_ms_per_candidate_second`, `ai_worker.cpu_ms_per_candidate_second` (formula in the same object) |
| Event ack, save, poll, join latencies; counters (503s, submits) | `agents-gen1.summary.json` `histograms.*`, `counters.*` |
| PostgreSQL commits, rows, WAL, growth, CPU | `summary.json` `postgres.*`, `processes.postgres` |
| State size, `control_state` table and dead rows | `state_breakdown.json` |
| LiveKit CPU, RSS, ingest/egress | `summary.json` `processes.livekit`, `sfu_mbps` (LiveKit Prometheus byte counters via `sysmon.py --prom`) |
| Worker CPU, samples, detector times, watched candidates | `summary.json` `workers[]`, `derived.json` `ai_worker` (watched = media candidates hashed by `ai_worker.shard.shard_of` to a running shard) |
| Host CPU, memory, network | `summary.json` `hosts.<role>` |
| Pipeline latency | `summary.json` `latency.events[]` / `.summary` (`gen1/latency.jsonl` joined with the `inject` rows of `gen1/media-gen1-*.jsonl`) |
| Answers lost | `agents-gen1.summary.json` `counters.audit.checked` / `audit.lost`; `verify.json` |
| Credits, holds, alarms, findings | `outcomes.json` (`outcomes.ts`, decrypted `control_state`) |
| Fault timings and recovery | `faults.jsonl`, `faults_report.json` |
| Prices | `prices-ec2.txt`, `prices-other.txt` (commands and raw answers, 29 Nov 2026 08:29 UTC) |
| Spend | `spend.txt` (`aws ce get-cost-and-usage`, `describe-instances` launch times) |
