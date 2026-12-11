import assert from "node:assert/strict";
import test from "node:test";
import { assertIsolation, DENIED_SYSCALLS, nsjailArgs, NOBODY, seccompPolicy } from "../src/sandbox.mjs";
import { sign, Verifier, MAX_SKEW_MS } from "../src/auth.mjs";
import { validateProgram, RequestError } from "../src/execute.mjs";
import { sqlRefusal, validateSql } from "../src/sql.mjs";
import { createRunner } from "../src/server.mjs";

const spec = { workDir: "/run/runner/run-x", cmd: ["/usr/bin/python3", "/work/main.py"], timeMs: 2000, memoryMb: 256 };
const value = (args, flag) => args[args.indexOf(flag) + 1];

test("every run is isolated: no network, unprivileged user, read-only root, private /tmp, limits, seccomp", () => {
  const args = nsjailArgs(spec);
  assert.ok(assertIsolation(args));
  assert.ok(!args.includes("--disable_clone_newnet") && !args.includes("-N"), "a new, empty network namespace");
  assert.equal(value(args, "--user"), `${NOBODY}:${NOBODY}:1`, "nobody inside and outside the user namespace");
  assert.equal(value(args, "--group"), `${NOBODY}:${NOBODY}:1`);
  assert.equal(value(args, "--cgroup_mem_max"), String(256 * 1024 * 1024));
  assert.equal(value(args, "--cgroup_mem_swap_max"), "0");
  assert.equal(value(args, "--cgroup_pids_max"), "32");
  assert.equal(value(args, "--cgroup_cpu_ms_per_sec"), "1000");
  assert.equal(value(args, "--time_limit"), "3");
  assert.equal(value(args, "--rlimit_cpu"), "3");
  assert.equal(value(args, "--rlimit_as"), String(256 + 64));
  assert.equal(value(args, "--rlimit_fsize"), "16");
  assert.ok(args.includes("--bindmount_ro") && !args.some((a, i) => args[i - 1] === "--bindmount" && a.startsWith("/usr")), "toolchains read-only");
  assert.deepEqual(args.filter((a, i) => args[i - 1] === "--bindmount"), ["/run/runner/run-x:/work"], "the run's directory is the only writable bind");
  assert.ok(args.includes("none:/tmp:tmpfs:size=16777216"), "a private, size-limited /tmp");
  assert.ok(!args.includes("--keep_env"), "no host environment");
  assert.ok(args.includes("PATH=/usr/local/bin:/usr/bin:/bin"));
  const policy = value(args, "--seccomp_string");
  for (const call of ["ptrace", "mount", "bpf", "unshare", "setns", "keyctl", "perf_event_open", "init_module"]) assert.ok(DENIED_SYSCALLS.includes(call) && policy.includes(call), call);
  assert.match(policy, /socket\(domain, type, protocol\) \{ domain != 1 \}/, "only AF_UNIX sockets");
  assert.equal(args.at(-2), "/usr/bin/python3");
  assert.equal(policy, seccompPolicy());
});

test("the isolation check refuses a weakened command line (mutation checks)", () => {
  const base = nsjailArgs(spec);
  const mutations = [
    [(a) => [...a.slice(0, -3), "--disable_clone_newnet", ...a.slice(-3)], /network/],
    [(a) => { const b = [...a]; b[b.indexOf("--user") + 1] = "0"; return b; }, /root/],
    [(a) => { const b = [...a]; b[b.indexOf("--user") + 1] = "65534:0:1"; return b; }, /root/],
    [(a) => { const b = [...a]; b[b.indexOf("--group") + 1] = "65534:0:1"; return b; }, /root/],
    [(a) => { const b = [...a]; b.splice(b.indexOf("--cgroup_mem_max"), 2); return b; }, /cgroup_mem_max/],
    [(a) => { const b = [...a]; b.splice(b.indexOf("--cgroup_pids_max"), 2); return b; }, /cgroup_pids_max/],
    [(a) => { const b = [...a]; b.splice(b.indexOf("--time_limit"), 2); return b; }, /time_limit/],
    [(a) => { const b = [...a]; b.splice(b.indexOf("--seccomp_string"), 2); return b; }, /seccomp/],
    [(a) => [...a.slice(0, -3), "--bindmount", "/:/host", ...a.slice(-3)], /host root/],
    [(a) => [...a.slice(0, -3), "--keep_env", ...a.slice(-3)], /keep_env/],
    [(a) => [...a.slice(0, -3), "--disable_clone_newuser", ...a.slice(-3)], /newuser/],
  ];
  for (const [mutate, message] of mutations) assert.throws(() => assertIsolation(mutate(base)), message);
});

test("JVM and V8 runs are bounded by the cgroup instead of the address-space rlimit; limits scale", () => {
  const args = nsjailArgs({ ...spec, unlimitedAddressSpace: true, memoryMb: 512, timeMs: 4500, pids: 64 });
  assert.equal(value(args, "--rlimit_as"), "inf");
  assert.equal(value(args, "--cgroup_mem_max"), String(512 * 1024 * 1024));
  assert.equal(value(args, "--time_limit"), "6");
  assert.equal(value(args, "--cgroup_pids_max"), "64");
});

test("requests are signed: a good signature works once; stale, forged, replayed or unsigned ones are refused", () => {
  const secret = "s".repeat(40);
  let now = 1_000_000;
  const v = new Verifier(secret, () => now);
  const body = '{"kind":"program"}';
  const headers = (at, s = secret, b = body, path = "/v1/run") => ({ "x-runner-time": String(at), "x-runner-signature": sign(s, "POST", path, b, at) });
  assert.equal(v.verify("POST", "/v1/run", body, headers(now)), true);
  assert.equal(v.verify("POST", "/v1/run", body, headers(now)), false, "replay");
  assert.equal(v.verify("POST", "/v1/run", body, headers(now - MAX_SKEW_MS - 1)), false, "stale");
  assert.equal(v.verify("POST", "/v1/run", body, headers(now + 1, "x".repeat(40))), false, "other secret");
  assert.equal(v.verify("POST", "/v1/run", body + " ", headers(now + 2)), false, "body changed");
  assert.equal(v.verify("POST", "/v1/sql", body, headers(now + 3)), false, "path changed");
  assert.equal(v.verify("POST", "/v1/run", body, {}), false);
  assert.throws(() => new Verifier("short"), /32/);
  now += 10;
  assert.equal(v.verify("POST", "/v1/run", body, headers(now)), true);
});

test("request validation: paths, sizes, languages and limits", () => {
  const ok = { kind: "program", language: "python", entry: "main.py", files: [{ path: "main.py", content: "print(1)" }], tests: [{ id: "t", stdin: "" }], limits: { timeMs: 1000, memoryMb: 128, outputBytes: 1000 } };
  assert.ok(validateProgram(ok));
  for (const bad of [
    { ...ok, language: "rust" }, { ...ok, files: [{ path: "../x", content: "" }] }, { ...ok, files: [{ path: "/etc/passwd", content: "" }] },
    { ...ok, files: [{ path: ".bin/main", content: "" }], entry: ".bin/main" }, { ...ok, limits: { ...ok.limits, timeMs: 60_000 } },
    { ...ok, limits: { ...ok.limits, memoryMb: 4096 } }, { ...ok, entry: "other.py" }, { ...ok, tests: Array.from({ length: 61 }, (_, i) => ({ id: String(i), stdin: "" })) },
  ]) assert.throws(() => validateProgram(bad), RequestError, JSON.stringify(bad).slice(0, 80));
  assert.ok(validateSql({ kind: "sql", engine: "postgres", setup: "", query: "SELECT 1", readOnly: true, limits: { timeMs: 1000, rows: 10, outputBytes: 1000 } }));
  assert.throws(() => validateSql({ kind: "sql", engine: "mysql", setup: "", query: "", limits: {} }), RequestError);
  for (const bad of ["COPY t TO '/tmp/x'", "\\! id", "LISTEN x", "select pg_read_file('/etc/passwd')", "CREATE EXTENSION dblink", "ATTACH 'x' AS y", ".shell id"]) assert.ok(sqlRefusal(bad), bad);
  assert.equal(sqlRefusal("SELECT 'COPY'"), undefined);
});

test("the HTTP API refuses unsigned requests and sheds load with 429", async () => {
  const secret = "k".repeat(40);
  let release;
  const gate = new Promise((r) => { release = r; });
  const server = createRunner({ secret, concurrency: 1, queueLimit: 1, terminal: false, handlers: { run: async () => { await gate; return { compile: { ok: true, output: "" }, results: [] }; }, sql: async () => ({}) } });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address();
  const post = (body, signed = true) => fetch(`http://127.0.0.1:${port}/v1/run`, { method: "POST", body,
    headers: signed ? { "x-runner-time": String(Date.now()), "x-runner-signature": sign(secret, "POST", "/v1/run", body, Date.now()) } : {} });
  try {
    assert.equal((await post("{}", false)).status, 401);
    const first = post('{"a":1}'); const second = post('{"a":2}');
    await new Promise((r) => setTimeout(r, 50));
    assert.equal((await post('{"a":3}')).status, 429, "one running, one queued, the third is shed");
    release();
    assert.equal((await first).status, 200);
    assert.equal((await second).status, 200);
    assert.equal((await fetch(`http://127.0.0.1:${port}/healthz`)).status, 200);
  } finally { server.close(); }
});
