# High availability and overload (#117)

The control plane is a single writer: one process owns the database (PostgreSQL session
advisory lock `190749/1`) and keeps the working state in memory, checkpointed to
`control_checkpoint` in every write transaction. This runbook covers what happens when
PostgreSQL goes away, how to run a hot standby, and how the write queue behaves under load.

## PostgreSQL loss

- The checkpoint connection has TCP keepalive, and an idle owner checks every 5 s that its
  connection is alive and still holds the advisory lock.
- On a connection error, end or lost lock, the instance stops accepting writes (API `503`,
  `/health/live` and `/health/ready` `503`) and reconnects with backoff (250 ms doubling to 2 s).
  It resumes only if it re-takes the lock **and** the checkpoint is still the one it committed
  last (`updated_at`). Otherwise memory may differ from the database and it must restart.
- If that does not succeed within `DATABASE_RECONNECT_MS` (default 30 s), or another instance
  holds the lock, the process exits with status 1. The supervisor restarts it, and on start it
  reloads the checkpoint (or waits as a standby).
- Agents keep events in their WAL and resend from the acknowledged cursor. Candidates' autosave
  retries with backoff and keeps the unsaved draft on the laptop.

## Hot standby

Run two instances with `CONTROL_PLANE_STANDBY=true` on **both**. They are symmetric: the first
to take the lock is active. The other answers `/health/live` 200 and `/health/ready` 503 (API
503 too) and retries `pg_try_advisory_lock` on its own connection every second. When the active
one exits or loses the database, the standby takes the lock, loads the checkpoint, credits the
outage to running exam clocks (measured from the last durable heartbeat, `alive_at`, written
every 5 s) and serves. Without `STANDBY`, a second instance refuses to start.

Requirements:

1. A supervisor that always restarts: systemd `Restart=always`
   ([`deploy/systemd/phone-proctor@.service`](../../deploy/systemd/phone-proctor@.service)) or
   compose `restart: unless-stopped`
   ([`deploy/compose/docker-compose.ha.yml`](../../deploy/compose/docker-compose.ha.yml)).
2. A load balancer that sends traffic only to the instance whose `/health/ready` is 200, checked
   every second ([`deploy/haproxy/haproxy.cfg`](../../deploy/haproxy/haproxy.cfg)), for the API
   port and the gateway port. WebSockets reconnect to the new active instance on their own.
3. `EVIDENCE_DIR` on storage both instances share, and the same keys and configuration on both.
4. Liveness probes (if any) use `/health/live`; readiness and load balancing use `/health/ready`.

What a takeover loses: in-memory state only — console live-desk leases (consoles reopen them
within seconds), live preview frames, and WebSocket connections. Committed writes are never lost.

## Live supervision after the start

Coverage (an invigilator console showing the candidate) is required to *start* an attempt.
Once an attempt has started, losing coverage no longer locks the candidate out while their clock
runs. They keep answering for **120 s** (`SUPERVISION_GRACE_MS`, server/src/supervision.ts). If
coverage is still missing after that, answering pauses and the exam clock stops with the hold
reason `supervision_lost`; the time is credited back when coverage returns (subject to the
exam's extension cap). Past the cap the candidate is still never auto-submitted while the hold
lasts: staff get a high **CLOCK_HOLD_REVIEW** item to restore supervision or end the exam (#121).
Leases are held in memory, so after a restart or takeover every candidate
gets the full grace period again while consoles reconnect.

We chose a grace period over never gating after the start: a candidate who is unsupervised for
minutes should not keep writing unobserved, but a console reload, a network blip or a server
restart must not cost anyone exam time.

## Write queue under load

- **Group commit.** Writes queue for up to `CHECKPOINT_GROUP_COMMIT_MS` (default 100 ms) when the
  queue is idle; under load the next batch starts as soon as the previous commits. Up to 32 writes
  share one transaction and one checkpoint. Each write runs under its own `SAVEPOINT` with its own
  in-memory rollback point, so a failing write is undone (rows, memory, files) without affecting
  the others, and each caller gets its own result or error.
- **One capture per write.** The state is serialized once per write (the string is both the
  rollback point of the next write and, for the last write of a batch, the checkpoint body); no
  more structured clones of the whole store.
- **Shedding.** An HTTP write that waited more than 7 s in the queue is answered `503 OVERLOADED`
  with `Retry-After: 2` without running. A write whose caller disconnected is skipped.
- **Agent events.** Event messages queued on one agent socket are ingested in one transaction; if
  that fails, each is retried on its own so every event still gets its own ACK or NACK.
- **Readiness.** The worker counts as ready while its tick is waiting its turn in the queue (up to
  60 s); only a failed tick makes it unready. A busy queue no longer pulls a healthy instance out
  of the load balancer.

## AI worker

Findings wait in a SQLite outbox (`AI_WORKER_OUTBOX`, default
`.local/ai-worker/outbox-<exam>.sqlite`), so a crash or restart does not lose them. If the outbox
fills (1000 findings), the oldest are dropped; the count (`outbox_dropped` in the worker's stats
log) survives restarts and every drop is logged as a warning. Alert on `outbox_dropped > 0`.

## Measurements

`npx tsx tools/bench-ingest.ts 50000 500 30` with `BENCH_DATABASE_URL` set (500 seats, 40-question
paper half answered, 50 000 agent events, a full audit window, local PostgreSQL):

Before (phase0/hardening `checkpoint.ts`) and after, run alternately twice on the same machine
(a shared, busy development laptop, so absolute times are noisy; compare within a round):

| | before r1 | after r1 | before r2 | after r2 |
|---|---|---|---|---|
| checkpoint size (sealed) | 18.4 MB | 18.4 MB | 18.4 MB | 18.4 MB |
| lone write, p50 | 1641 ms | 1066 ms | 1156 ms | 659 ms |
| lone write, p95 | 2406 ms | 1998 ms | 2032 ms | 1312 ms |
| lone writes per second | 0.60 | 0.87 | 0.79 | 1.41 |
| 30 concurrent writes: writes per second | 0.47 | 10.86 | 0.67 | 12.66 |
| 30 concurrent writes: p50 / p95 latency | 33.1 s / 62.1 s | 2.8 s / 2.8 s | 20.7 s / 43.0 s | 2.4 s / 2.4 s |

The checkpoint itself is unchanged (still the whole store, 13.8 MB of JSON at 500 seats); a lone
write is cheaper because it no longer structured-clones the store twice, and concurrent writes
share one seal, one 18 MB checkpoint write and one commit. The ~11 autosaves per second expected
at 500 seats now fit, with little headroom; per-entity tables (#91) remain the real fix.
