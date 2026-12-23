// End-to-end checks of the real sandbox. Linux only, inside the runner image (nsjail, toolchains,
// PostgreSQL template): RUNNER_E2E=1 node --test test/e2e.test.mjs. Each test is an attack or a
// limit a candidate's program could try; the sandbox must hold.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runProgram } from "../src/execute.mjs";
import { runSql, startPostgres, psqlInJail } from "../src/sql.mjs";
import { workDir } from "../src/execute.mjs";
import { rm } from "node:fs/promises";

const skip = process.env.RUNNER_E2E !== "1";
const limits = { timeMs: 2000, memoryMb: 128, outputBytes: 64_000 };
const py = (code, stdin = "", extra = {}) => runProgram({ kind: "program", language: "python", entry: "main.py", files: [{ path: "main.py", content: code }], tests: [{ id: "t", stdin }], limits: { ...limits, ...extra } }).then((r) => r.results[0]);
const programs = JSON.parse(readFileSync(new URL("./fixtures/programs.json", import.meta.url), "utf8"));
const RESULT = "\u0001RESULT\u0001";

test("function-mode harnesses for all five languages compile and return the JSON result", { skip, timeout: 180_000 }, async () => {
  for (const language of ["python", "javascript", "java", "cpp", "c"]) {
    const p = programs[language];
    const out = await runProgram({ kind: "program", language, entry: p.entry, files: p.files, tests: [{ id: "a", stdin: "[[3,2,4],6]" }, { id: "b", stdin: "[[3,3],6]" }], limits: { timeMs: 5000, memoryMb: 256, outputBytes: 64_000 } });
    assert.ok(out.compile.ok, `${language}: ${out.compile.output}`);
    for (const [r, want] of [[out.results[0], "[1,2]"], [out.results[1], "[0,1]"]]) {
      assert.equal(r.status, "ok", `${language}: ${r.stderr}`);
      const [own, result] = r.stdout.split(RESULT);
      assert.equal(own.trim(), "debug", language);
      assert.equal(JSON.stringify(JSON.parse(result)), want, language);
    }
  }
  const c = programs["stdio-c"];
  const r = await runProgram({ kind: "program", language: "c", entry: c.entry, files: c.files, tests: [{ id: "x", stdin: "100000" }], limits });
  assert.equal(r.results[0].stdout.trim(), "5000050000");
  const bad = await runProgram({ kind: "program", language: "cpp", entry: "main.cpp", files: [{ path: "main.cpp", content: "int main( {" }], tests: [{ id: "x", stdin: "" }], limits });
  assert.equal(bad.compile.ok, false);
  assert.equal(bad.results[0].status, "compile_error");
});

test("no network: no sockets to the internet, the metadata service or the host", { skip }, async () => {
  const r = await py(`
import socket
out = []
for host, port in [("1.1.1.1", 53), ("169.254.169.254", 80), ("127.0.0.1", 8090)]:
    try:
        s = socket.create_connection((host, port), timeout=1); out.append("OPEN " + host)
    except Exception as e:
        out.append("blocked")
try:
    socket.getaddrinfo("example.com", 80); out.append("DNS")
except Exception:
    out.append("nodns")
print(" ".join(out))`);
  assert.equal(r.status, "ok", r.stderr);
  assert.equal(r.stdout.trim(), "blocked blocked blocked nodns");
});

test("filesystem: read-only toolchains, no host secrets, private /tmp, nothing survives the run", { skip }, async () => {
  const r = await py(`
import os
res = []
for path in ["/usr/bin/evil", "/etc/evil", "/evil"]:
    try:
        open(path, "w").write("x"); res.append("WROTE " + path)
    except OSError:
        res.append("ro")
res.append("passwd" if os.path.exists("/etc/passwd") else "nopasswd")
res.append("shadow" if os.path.exists("/etc/shadow") else "noshadow")
res.append("runner" if os.path.exists("/opt/runner") else "norunner")
res.append("uid=" + str(os.getuid()))
open("/tmp/left-behind", "w").write("secret"); open("/work/left-behind", "w").write("secret")
print(" ".join(res))`);
  assert.equal(r.status, "ok", r.stderr);
  assert.equal(r.stdout.trim(), "ro ro ro nopasswd noshadow norunner uid=65534");
  const next = await py(`import os\nprint(os.path.exists("/tmp/left-behind"), os.path.exists("/work/left-behind"))`);
  assert.equal(next.stdout.trim(), "False False", "a run never sees another run's files");
});

test("limits: wall time, memory, processes (fork bomb), output, file size", { skip, timeout: 60_000 }, async () => {
  assert.equal((await py("while True: pass")).status, "time_limit");
  const mem = await py("x = bytearray(512 * 1024 * 1024)\nprint(len(x))");
  assert.notEqual(mem.status, "ok", "128 MB limit");
  const bomb = await py("import os\nwhile True:\n    try: os.fork()\n    except OSError: pass", "", { timeMs: 1500 });
  assert.notEqual(bomb.status, "ok");
  const after = await py("print('alive')");
  assert.equal(after.stdout.trim(), "alive", "the runner survives a fork bomb");
  assert.equal((await py("print('x' * 10_000_000)")).status, "output_limit");
  const big = await py("open('/work/big','wb').write(b'0' * 64 * 1024 * 1024)\nprint('wrote')");
  assert.notEqual(big.stdout.trim(), "wrote", "16 MB file size limit");
  const ptrace = await py("import ctypes\nlibc = ctypes.CDLL(None)\nprint(libc.ptrace(0, 0, 0, 0), ctypes.get_errno())");
  assert.ok(!ptrace.stdout.startsWith("0 "), "ptrace refused by seccomp: " + ptrace.stdout);
});

test("Java and JavaScript run with their memory bounded by the cgroup", { skip, timeout: 60_000 }, async () => {
  const js = await runProgram({ kind: "program", language: "javascript", entry: "main.js", files: [{ path: "main.js", content: "const a = []; while (true) a.push(new Array(1e6).fill(1));" }], tests: [{ id: "t", stdin: "" }], limits: { timeMs: 5000, memoryMb: 128, outputBytes: 10_000 } });
  assert.notEqual(js.results[0].status, "ok");
  const java = await runProgram({ kind: "program", language: "java", entry: "Main.java", files: [{ path: "Main.java", content: "public class Main { public static void main(String[] a) { System.out.println(new java.util.Scanner(System.in).nextInt() * 2); } }" }], tests: [{ id: "t", stdin: "21" }], limits: { timeMs: 5000, memoryMb: 128, outputBytes: 10_000 } });
  assert.equal(java.results[0].stdout.trim(), "42", java.compile.output + java.results[0].stderr);
});

const SETUP = "CREATE TABLE dept (id int PRIMARY KEY, name text); INSERT INTO dept VALUES (1, 'Ops'), (2, 'Dev'), (3, NULL);";
const sqlLimits = { timeMs: 3000, rows: 1000, outputBytes: 100_000 };
for (const engine of ["postgres", "sqlite"]) {
  test(`${engine}: a fresh database per run, results as CSV, read-only SELECT tasks, statement timeout`, { skip, timeout: 120_000 }, async () => {
    const ok = await runSql({ kind: "sql", engine, setup: SETUP, query: "SELECT id, name FROM dept ORDER BY id", readOnly: true, limits: sqlLimits });
    assert.equal(ok.status, "ok", ok.error);
    assert.equal(ok.output.trim().split("\n")[0], "id,name");
    assert.match(ok.output, /\n3,\s*$/m, "NULL is an empty unquoted field");
    const write = await runSql({ kind: "sql", engine, setup: SETUP, query: "INSERT INTO dept VALUES (9, 'x')", readOnly: true, limits: sqlLimits });
    assert.equal(write.status, "error", "a SELECT task cannot write");
    const dml = await runSql({ kind: "sql", engine, setup: SETUP, query: "UPDATE dept SET name = 'X' WHERE id = 1", check: "SELECT name FROM dept WHERE id = 1", readOnly: false, limits: sqlLimits });
    assert.equal(dml.status, "ok", dml.error);
    assert.equal(dml.check.trim().split("\n")[1], "X");
    // Cross-run leakage: run 1 creates a table; run 2 (fresh database) does not have it.
    await runSql({ kind: "sql", engine, setup: SETUP + " CREATE TABLE secret (v text); INSERT INTO secret VALUES ('leak');", query: "SELECT 1", readOnly: true, limits: sqlLimits });
    const leak = await runSql({ kind: "sql", engine, setup: SETUP, query: "SELECT v FROM secret", readOnly: true, limits: sqlLimits });
    assert.equal(leak.status, "error");
    assert.ok(!leak.output.includes("leak"));
    const slow = await runSql({ kind: "sql", engine, setup: SETUP, query: engine === "postgres" ? "SELECT count(*) FROM generate_series(1, 3000000000)" : "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c) SELECT count(*) FROM c", readOnly: true, limits: { ...sqlLimits, timeMs: 1000 } });
    assert.ok(["time_limit", "error"].includes(slow.status), slow.status);
    for (const refused of ["COPY dept TO '/tmp/x'", "\\! id", "LISTEN x", "SELECT pg_read_file('/etc/passwd')", "CREATE EXTENSION dblink", "ATTACH DATABASE '/etc/passwd' AS x"]) {
      assert.equal((await runSql({ kind: "sql", engine, setup: SETUP, query: refused, readOnly: false, limits: sqlLimits })).status, "error", refused);
    }
  });
}

test("terminal: signed start, interactive stdin/stdout, exit; an unsigned start is refused", { skip, timeout: 60_000 }, async () => {
  const { createRunner } = await import("../src/server.mjs");
  const { sign } = await import("../src/auth.mjs");
  const { WebSocket } = await import("ws");
  const secret = "t".repeat(40);
  const server = createRunner({ secret });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  await new Promise((r) => setTimeout(r, 200));
  const { port } = server.address();
  const start = JSON.stringify({ kind: "program", language: "python", entry: "main.py", files: [{ path: "main.py", content: "while True:\n    try: line = input()\n    except EOFError: break\n    print(line.upper(), flush=True)\n" }], limits: { timeMs: 2000, memoryMb: 128, outputBytes: 100000 } });
  const session = (signed) => new Promise((resolve) => {
    const at = Date.now();
    const ws = new WebSocket(`ws://127.0.0.1:${port}/v1/terminal`, { headers: signed ? { "x-runner-time": String(at), "x-runner-signature": sign(secret, "GET", "/v1/terminal", start, at) } : {} });
    const got = [];
    ws.on("open", () => ws.send(start));
    ws.on("message", (m) => {
      const msg = JSON.parse(String(m)); got.push(msg);
      if (msg.type === "ready") { ws.send(JSON.stringify({ type: "stdin", data: "hello\n" })); setTimeout(() => ws.send(JSON.stringify({ type: "eof" })), 300); }
    });
    ws.on("close", (code) => resolve({ got, code }));
  });
  try {
    const ok = await session(true);
    assert.ok(ok.got.some((m) => m.type === "stdout" && m.data.includes("HELLO")), JSON.stringify(ok.got));
    assert.ok(ok.got.some((m) => m.type === "exit" && m.code === 0));
    const refused = await session(false);
    assert.equal(refused.code, 4401);
  } finally { server.close(); }
});

/**
 * The SQL console is interactive: each statement's result comes back as the candidate types it,
 * without ending the input (the Phase 2 desktop run showed the Postgres console printing only `SET`).
 * Lines are sent one at a time, as the control plane forwards them.
 */
for (const engine of ["postgres", "sqlite"]) {
  test(`terminal: the ${engine} console answers each statement as it is typed, without end of input`, { skip, timeout: 180_000 }, async () => {
    const { createRunner } = await import("../src/server.mjs");
    const { sign } = await import("../src/auth.mjs");
    const { WebSocket } = await import("ws");
    const secret = "t".repeat(40);
    const server = createRunner({ secret });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    await new Promise((r) => setTimeout(r, 200));
    const { port } = server.address();
    const start = JSON.stringify({ kind: "sql", engine, setup: "CREATE TABLE emp (id int PRIMARY KEY, dept text);\nINSERT INTO emp VALUES (1, 'Ops'), (2, 'Dev'), (3, 'Dev');", readOnly: true,
      limits: { timeMs: 2000, rows: 1000, outputBytes: 100_000 } });
    const at = Date.now();
    const ws = new WebSocket(`ws://127.0.0.1:${port}/v1/terminal`, { headers: { "x-runner-time": String(at), "x-runner-signature": sign(secret, "GET", "/v1/terminal", start, at) } });
    let out = "";
    const got = [];
    ws.on("message", (m) => { const msg = JSON.parse(String(m)); got.push(msg); if (msg.type === "stdout" || msg.type === "stderr") out += msg.data; });
    const until = async (what, test, ms = 15_000) => {
      const end = Date.now() + ms;
      while (Date.now() < end) { if (test()) return; await new Promise((r) => setTimeout(r, 100)); }
      assert.fail(`${engine}: no ${what} within ${ms} ms; console so far: ${JSON.stringify(out)} messages: ${JSON.stringify(got.map((g) => g.type))}`);
    };
    const line = (text) => ws.send(JSON.stringify({ type: "stdin", data: text + "\n" }));
    try {
      await new Promise((r) => ws.on("open", r));
      ws.send(start);
      // Typed while the console is still starting (the database takes seconds): it must not be lost.
      line("SELECT count(*) AS employees FROM emp;");
      await until("ready", () => got.some((m) => m.type === "ready"), 30_000);
      // After the last "employees" (Postgres prints it as the column header, SQLite echoes the statement).
      await until("first result", () => out.includes("employees") && /\b3\b/.test(out.split("employees").at(-1)));
      const before = out.length;
      line("SELECT 40 + 2 AS answer;");
      await until("second result", () => /answer[\s\S]*\b42\b/.test(out.slice(before)));
      if (engine === "postgres") {
        // A SELECT task's console is the restricted candidate role with SELECT only.
        const mark = out.length;
        line("DELETE FROM emp;");
        await until("refusal of a write", () => /permission denied|read-only/i.test(out.slice(mark)));
      }
      if (engine === "postgres" && process.env.RUNNER_E2E_LONG === "1") {
        // The console's database lives as long as the session, not a single run's minute.
        await new Promise((r) => setTimeout(r, 65_000));
        const later = out.length;
        line("SELECT 7 * 6 AS later;");
        await until("a result after a minute", () => /later[\s\S]*\b42\b/.test(out.slice(later)));
      }
      // Client commands stay disabled in the console itself (psql \! or sqlite3 .shell would run a command).
      const meta = out.length;
      line(engine === "postgres" ? "\\! id" : ".shell id");
      await until("client command refusal", () => /Client commands are not available/.test(out.slice(meta)));
      assert.ok(!/uid=/.test(out), "no shell command ran");
      assert.ok(!got.some((m) => m.type === "exit" || m.type === "killed"), "still running: no end of input was sent");
      ws.send(JSON.stringify({ type: "eof" }));
      await until("exit", () => got.some((m) => m.type === "exit"));
      console.log(`--- ${engine} console transcript ---\n${out}`);
    } finally { ws.close(); server.close(); }
  });
}

test("postgres: the candidate role itself cannot escape the database (defence behind the statement filter)", { skip, timeout: 60_000 }, async () => {
  const dir = await workDir();
  const pg = await startPostgres(dir);
  try {
    const as = (sql) => psqlInJail(dir, "candidate", sql, { timeMs: 3000 });
    assert.equal((await as("SELECT rolsuper FROM pg_roles WHERE rolname = current_user")).stdout.split("\n")[1], "f");
    for (const sql of ["COPY (SELECT 1) TO '/work/x'", "COPY pg_class FROM '/etc/hostname'", "CREATE EXTENSION plpgsql", "CREATE TABLE x (a int)", "CREATE TEMP TABLE x (a int)",
      "SELECT pg_read_file('/etc/hostname')", "CREATE DATABASE other", "CREATE ROLE r", "ALTER SYSTEM SET work_mem = '1GB'", "SELECT lo_import('/etc/hostname')", "SET ROLE owner"]) {
      const r = await as(sql);
      assert.notEqual(r.status, "ok", `${sql} must fail: ${r.stdout}`);
    }
  } finally { pg.stop(); await rm(dir, { recursive: true, force: true }); }
});
