import { spawn } from "node:child_process";
import { chown, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { assertIsolation, nsjailArgs, NOBODY, READ_ONLY_MOUNTS } from "./sandbox.mjs";
import { COMPILE_LIMITS, LANGUAGES } from "./languages.mjs";

export const LIMITS = { timeMs: 20_000, memoryMb: 1024, outputBytes: 1_000_000, tests: 60, files: 40, fileBytes: 200_000, totalBytes: 2_000_000, stdin: 200_000 };
export const config = {
  nsjail: process.env.NSJAIL ?? "/usr/local/bin/nsjail",
  workRoot: process.env.RUNNER_WORK ?? "/run/runner",
  /** Development only (never in production): run without nsjail. */
  unsafeLocal: process.env.RUNNER_UNSAFE_LOCAL === "1" && process.env.NODE_ENV !== "production",
};
export const mounts = () => READ_ONLY_MOUNTS.filter((dir) => existsSync(dir));

export class RequestError extends Error { constructor(message, status = 400) { super(message); this.status = status; } }

const SAFE_PATH = /^[A-Za-z0-9_.-]+(\/[A-Za-z0-9_.-]+)*$/;
/** Refuse anything outside the documented request shape (contracts/v1/schemas/runner.schema.json). */
export function validateProgram(req) {
  if (!req || req.kind !== "program") throw new RequestError("kind must be program");
  if (!LANGUAGES[req.language]) throw new RequestError("unknown language");
  if (!Array.isArray(req.files) || !req.files.length || req.files.length > LIMITS.files) throw new RequestError("files");
  let total = 0;
  for (const f of req.files) {
    if (typeof f?.path !== "string" || !SAFE_PATH.test(f.path) || f.path.split("/").includes("..") || f.path.startsWith(".bin")) throw new RequestError("file path");
    if (typeof f.content !== "string" || f.content.length > LIMITS.fileBytes) throw new RequestError("file content");
    total += f.content.length;
  }
  if (total > LIMITS.totalBytes) throw new RequestError("files too large");
  if (typeof req.entry !== "string" || !req.files.some((f) => f.path === req.entry)) throw new RequestError("entry");
  if (!Array.isArray(req.tests) || req.tests.length > LIMITS.tests) throw new RequestError("tests");
  for (const t of req.tests) if (typeof t?.id !== "string" || typeof t.stdin !== "string" || t.stdin.length > LIMITS.stdin) throw new RequestError("test");
  const l = req.limits ?? {};
  if (!(l.timeMs >= 100 && l.timeMs <= LIMITS.timeMs) || !(l.memoryMb >= 16 && l.memoryMb <= LIMITS.memoryMb) || !(l.outputBytes >= 1 && l.outputBytes <= LIMITS.outputBytes)) throw new RequestError("limits");
  if (req.checker !== undefined && (typeof req.checker.code !== "string" || typeof req.checker.expected !== "object")) throw new RequestError("checker");
  return req;
}

/** A fresh per-run directory (on the runner's tmpfs), owned by the sandbox user. */
export async function workDir() {
  await mkdir(config.workRoot, { recursive: true, mode: 0o711 });
  const dir = await mkdtemp(path.join(config.workRoot, "run-"));
  if (process.getuid?.() === 0) await chown(dir, NOBODY, NOBODY);
  return dir;
}
async function put(dir, rel, content) {
  const file = path.join(dir, rel);
  if (!file.startsWith(dir + path.sep)) throw new RequestError("file path");
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, content, { mode: 0o644 });
  if (process.getuid?.() === 0) { await chown(file, NOBODY, NOBODY); await chown(path.dirname(file), NOBODY, NOBODY); }
}

/**
 * Run one command in the sandbox with `stdin`, capturing at most `outputBytes` of output.
 * Status: ok, runtime_error, time_limit, memory_limit (killed by the cgroup), output_limit.
 */
export function jailed(spec, stdin, outputBytes, onData) {
  return new Promise((resolve) => {
    const args = nsjailArgs({ ...spec, readOnly: mounts(), nsjail: config.nsjail });
    assertIsolation(args);
    const child = config.unsafeLocal
      ? spawn(spec.cmd[0], spec.cmd.slice(1).map((a) => a.replace(/^\/work\b/, spec.workDir)), { cwd: spec.workDir, stdio: "pipe" })
      : spawn(config.nsjail, args, { stdio: "pipe" });
    const started = process.hrtime.bigint();
    let stdout = "", stderr = "", size = 0, reason;
    const kill = (why) => { if (!reason) { reason = why; child.kill("SIGKILL"); } };
    const timer = setTimeout(() => kill("time_limit"), spec.timeMs + 500);
    const take = (which) => (chunk) => {
      const text = chunk.toString("utf8");
      size += chunk.length;
      if (size > outputBytes) { kill("output_limit"); return; }
      if (which === "out") stdout += text; else stderr += text;
      onData?.(which, text);
    };
    child.stdout.on("data", take("out"));
    child.stderr.on("data", take("err"));
    child.stdin.on("error", () => undefined);
    if (stdin !== undefined) child.stdin.end(stdin);
    child.on("error", () => kill("internal"));
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      const timeMs = Number(process.hrtime.bigint() - started) / 1e6;
      let status = reason ?? "ok";
      // nsjail's own fatal error (the sandbox could not be set up): never the candidate's fault, never shown to them.
      if (!reason && /^\[F\]/m.test(stderr)) { console.error("sandbox failure:", stderr.split("\n").filter((l) => /^\[[FEW]\]/.test(l)).join(" | ")); status = "internal"; }
      else if (!reason) {
        if (timeMs > spec.timeMs || code === 152 || signal === "SIGXCPU") status = "time_limit";
        else if (code === 137 || signal === "SIGKILL") status = "memory_limit";
        else if (code !== 0) status = "runtime_error";
      }
      resolve({ status, exitCode: code, stdout, stderr: stderr.replace(/^\[[A-Z]\]\[[^\]]*\].*\n/gm, ""), timeMs: Math.round(timeMs), memoryKb: 0 });
    });
  });
}

/** Build (when the language compiles) and run every test. */
export async function runProgram(req) {
  validateProgram(req);
  const lang = LANGUAGES[req.language];
  const dir = await workDir();
  try {
    for (const f of req.files) await put(dir, f.path, f.content);
    await mkdir(path.join(dir, ".bin"), { recursive: true });
    if (process.getuid?.() === 0) await chown(path.join(dir, ".bin"), NOBODY, NOBODY);
    let compile = { ok: true, output: "" };
    if (lang.compile) {
      const built = await jailed({ workDir: dir, cmd: lang.compile(req.entry), ...COMPILE_LIMITS, unlimitedAddressSpace: req.language === "java", fileMb: 64 }, "", 200_000);
      compile = { ok: built.status === "ok", output: (built.stderr + built.stdout).slice(0, 20_000) };
      if (!compile.ok) return { compile, results: req.tests.map((t) => ({ id: t.id, status: "compile_error", exitCode: null, stdout: "", stderr: "", timeMs: 0, memoryKb: 0 })) };
    }
    const memoryMb = req.limits.memoryMb + (lang.overheadMb ?? 0);
    const results = [];
    for (const t of req.tests) {
      const r = await jailed({ workDir: dir, cmd: lang.run(req.entry, req.limits.memoryMb), timeMs: req.limits.timeMs, memoryMb, pids: lang.pids ?? 16,
        unlimitedAddressSpace: lang.unlimitedAddressSpace }, t.stdin, req.limits.outputBytes);
      const result = { id: t.id, ...r };
      if (req.checker && r.status === "ok") result.checkerPassed = await check(req.checker.code, t.stdin, req.checker.expected[t.id] ?? "", r.stdout);
      results.push(result);
    }
    return { compile, results };
  } finally { await rm(dir, { recursive: true, force: true }); }
}

/** A custom checker (Python): reads input.txt, expected.txt, actual.txt; exit code 0 means accepted. Sandboxed like any run. */
async function check(code, input, expected, actual) {
  const dir = await workDir();
  try {
    await put(dir, "checker.py", code); await put(dir, "input.txt", input); await put(dir, "expected.txt", expected); await put(dir, "actual.txt", actual);
    const r = await jailed({ workDir: dir, cmd: ["/usr/bin/python3", "-I", "/work/checker.py"], timeMs: 5000, memoryMb: 256 }, "", 64_000);
    return r.status === "ok";
  } finally { await rm(dir, { recursive: true, force: true }); }
}
