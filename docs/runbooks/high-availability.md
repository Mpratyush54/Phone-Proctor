# High availability and overload (#117)

The control plane is a single writer: one process owns the database (PostgreSQL session
advisory lock `190749/1`) and keeps the working state in memory, checkpointed incrementally to
`control_state` (one sealed row per entity, #91) in every write transaction. This runbook covers what happens when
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
  share one transaction. Each write runs under its own `SAVEPOINT` and its own undo record, so a
  failing write is undone (rows, memory, files) without affecting the others, and each caller gets
  its own result or error. ACKs still go out only after `COMMIT`.
- **Per-write undo, not a copy of the store (#91).** The store's checkpointed fields are tracked
  (`server/src/db/tracking.ts`): before a write hands out or changes a map entry, an array element,
  a set or a plain field, the previous value is recorded once. A failed write restores exactly
  those, in place (object identity and the store's indexes survive). The rule: durable state
  changes only inside a write, through references the write took from the store. A reference kept
  from before the write and changed inside it is not seen; `CHECKPOINT_VERIFY=1` (used in the test
  suite) compares the whole store with the committed rows after every commit and logs
  `CHECKPOINT-VERIFY-MISMATCH` when that rule is broken. `DurableStore.checkpointAll()` rewrites
  every row (for state changed outside a write, such as a repair).
- **Incremental checkpoint (#91).** A batch rewrites only the rows its writes touched
  (`server/src/db/incremental.ts`, migration `022_control_state.sql`): one row per map entry (with
  its insertion order), 128-element chunks of arrays (trimming a log only drops whole chunks), one
  row per set or other field. `control_checkpoint` keeps a small sealed manifest, the commit stamp
  (`updated_at`) and the heartbeat (`alive_at`). Rows and manifest commit in the batch's own
  transaction, so `kill -9` at any point leaves the previous or the next complete checkpoint
  (`tests/checkpoint-crash.test.ts` kills a writer inside commits and at random moments). Every row
  is sealed with the `checkpoint` key; its additional data names the row's collection and key.
- **Startup.** A legacy whole-store checkpoint, an empty database or rows sealed with a previous
  checkpoint key are restored and then rewritten in full (all rows, current key) by the first write.
  Rolling back to a release before #91 needs the checkpoint deleted (`DELETE FROM control_checkpoint`;
  the state is then rebuilt from scratch), because older releases cannot read the manifest.
- **Shedding.** An HTTP write that waited more than 7 s in the queue, or that arrives when the
  queue is full, is answered `503 OVERLOADED` with `Retry-After: 2` without running (#144). A write
  whose caller disconnected is skipped.
- **Stalled database.** A database that stalls without a restart is an outage for the exam clock
  (#144). Answer saves fail while it lasts. The worker's next successful durable write (a committed
  tick or heartbeat) that comes 10 s or more after the last one credits the gap to every running
  attempt from that last good tick, as a restart does. No clock check accrues past an uncredited
  gap (#147): the tick that ends the stall credits it inside its own write even when it carries due
  work (a deadline in the stall is enforced only after the credit), and API or gateway changes that
  touch the clock do the same (`store.lastDurableAt`, set by the worker).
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

`npx tsx tools/bench-ingest.ts 50000 500 100` with `BENCH_DATABASE_URL` set (500 seats, 40-question
paper half answered, 50 000 agent events, a full audit window, local PostgreSQL, 13.8 MB of state).
`loop max` is the longest event-loop stall seen during the phase.

### #91: per-write undo and incremental checkpoint

Before (`phase0/hardening` at 09ac805, whole-store capture per write and an 18 MB checkpoint per
batch) and after, each on its own fresh database, on the same shared development laptop:

| | before r1 | before r2 | after r1 | after r2 |
|---|---|---|---|---|
| lone write, p50 / p95 | 550 / 1480 ms | 1025 / 2142 ms | 16 / 18 ms | 16 / 18 ms |
| lone writes per second | 1.44 | 0.87 | 64.2 | 63.6 |
| lone writes: loop max | 283 ms | 207 ms | 20 ms | 21 ms |
| 100-write burst: p50 / p95 | 4844 / 8232 ms | 6130 / 9327 ms | 95 / 127 ms | 61 / 92 ms |
| 100-write burst: writes per second | 9.9 | 9.9 | 732 | 917 |
| 100-write burst: loop max | 114 ms | 241 ms | 15 ms | 21 ms |
| startup (r1 empty database, r2 restore) | 1536 ms | 1318 ms | 2828 ms | 747 ms |
| startup: loop max | 104 ms | 127 ms | 170 ms | 174 ms |
| checkpoint written per autosave batch | 18.4 MB | 18.4 MB | one 9 KB row per edited attempt | same |

An earlier baseline run on the same machine measured 6.0 s / 8.85 s p50 / p95 and 10.5 writes/s
(issue #91), and stalls up to 1.4 s when the laptop was busy. The goal (100-write burst p95 under
2 s and at least 40 writes/s, lone write p50 under 300 ms, no stall over 250 ms) is met with a
wide margin; 500 candidates autosaving every 20–50 s need 10–25 writes/s. A first start on an
empty database (or after a legacy checkpoint or a key rotation) writes every row once; it yields
between collections, so it does not stall the loop either.

### #117: group commit (before #91)

`npx tsx tools/bench-ingest.ts 50000 500 30`:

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
at 500 seats now fit, with little headroom; per-entity tables (#91) remain the real fix (done: see above).
