# Code runner (runner/)

Candidates' code and SQL never run on the laptop or in the control plane. The control plane sends
them to the runner service, an internal HTTP API (`contracts/v1/schemas/runner.schema.json`) that runs
each request in a fresh sandbox and returns the output.

## Interface

- `POST /v1/run` — a program (language, files, entry, tests with stdin, limits, optional checker) →
  compile result and, per test, status (`ok`, `runtime_error`, `time_limit`, `memory_limit`,
  `output_limit`, `compile_error`, `internal`), exit code, stdout, stderr, time.
- `POST /v1/sql` — engine (`postgres`/`sqlite`), setup (schema + data), query, optional check query,
  read-only flag, limits → CSV of the result (and of the check query).
- `WebSocket /v1/terminal` — first frame: a start request (program or SQL console); then
  `terminal.schema.json` messages.
- `GET /healthz`.

Authentication: `x-runner-time` + `x-runner-signature` = hex HMAC-SHA256(`RUNNER_SECRET`,
`time \n METHOD \n path \n sha256(body)`), within 60 s, each signature once. The control plane sets
`RUNNER_URL` and `RUNNER_SECRET` (32+ characters); without them, runs answer 503 and answers are still saved.

## Isolation (every run, `runner/src/sandbox.mjs`)

nsjail (built from the pinned 3.4 release) with:

- new user, mount, PID, IPC, UTS, cgroup and **network** namespaces: no network at all;
- `nobody` (65534) inside **and outside** the user namespace; no capabilities; no host environment;
- an empty root with read-only binds of the toolchains only (`/usr`, `/lib*`, `/bin`, Java config),
  `/dev/null|zero|urandom`, a per-run work directory on the runner's tmpfs, and a 16 MB private `/tmp`;
- cgroup v2: memory (no swap), pids (16–64), one CPU; rlimits: CPU time, address space (except JVM/V8,
  bounded by the cgroup), 16 MB file size, 64 open files, no core dumps; a wall-clock limit;
- seccomp: `ptrace`, `mount`, `pivot_root`, `chroot`, kernel keyrings, `bpf`, `perf_event_open`,
  `unshare`, `setns`, module loading, `kexec`, clock/hostname changes… refused, and every socket
  family except `AF_UNIX`.

`assertIsolation` refuses to start a run whose command line lacks any of these. The runner refuses to
start without nsjail (`RUNNER_UNSAFE_LOCAL=1` exists for development only and never in production).

SQL: PostgreSQL 15 copies a template cluster into the run directory and starts a server inside the
sandbox with no TCP listener (Unix socket in the run directory), `fsync` off; schema and data load as
the cluster owner, the candidate's SQL runs as `candidate` (no superuser, no CREATEDB/CREATEROLE, only
CONNECT and schema USAGE: no CREATE, so no extensions, functions or temp tables; not in
`pg_read_server_files`/`pg_write_server_files`, so no COPY to or from files), with a statement timeout,
and read-only for SELECT tasks. psql runs inside the sandbox too. SQLite runs `sqlite3 -safe`. Each run's
database is deleted with the run.

## Limits

Per run: time 100 ms–20 s, memory 16 MB–1 GB (JVM +192 MB, V8 +64 MB headroom), output ≤ 1 MB (the
control plane uses 64 KB), 60 tests, 40 files / 2 MB; compile: 20 s, 768 MB. Service: `RUNNER_CONCURRENCY`
(default 4) at once, `RUNNER_QUEUE` (32) waiting, then 429. Control plane, per attempt: one run or
terminal at a time, 10 a minute, 300 an exam; terminal sessions ≤ 10 minutes, 64 KB input, 1 MB output.

## Deployment

`deploy/docker/runner.Dockerfile` (see the header for the `docker run` line). The container needs
`--privileged --cgroupns=private` (nsjail creates namespaces and cgroups per run) and an **exec** tmpfs
at `/run/runner`. Run it on dedicated nodes/VMs, on a private network only the control plane reaches;
never publish its port. Scale horizontally behind an internal load balancer; it keeps no state.

## Tests

- `runner/test/sandbox.test.mjs` (any OS): isolation flags and their mutation checks, signatures,
  validation, load shedding.
- `runner/test/e2e.test.mjs` (Linux, inside the image, `RUNNER_E2E=1`): the function-mode harnesses
  of all five languages compile and return results; no network (internet, metadata service, host);
  filesystem (read-only root, no host files, nothing survives a run, uid 65534); limits (time, memory,
  fork bomb, output, file size, ptrace); JVM/V8 memory; SQL per engine (fresh database per run, no
  cross-run leakage, read-only SELECT tasks, statement timeout, refused statements); the PostgreSQL
  candidate role's own denials; the terminal.
- `runner/test/mutation-probe.mjs`: with a weakened sandbox mounted over `src/`, the attacks succeed.
