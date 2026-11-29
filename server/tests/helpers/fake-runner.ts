import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ProgramResult, ProgramRun, RunnerClient, SqlResult, SqlRun, TerminalServerMessage, TerminalSession, TerminalStart } from "../../src/coding.js";

/**
 * Test double for the runner service (runner/). NOT a sandbox: it runs JavaScript (and Python when
 * PROCTOR_TEST_PYTHON is set) as plain local processes, hidden from the screen, and SQL in a fresh
 * in-memory SQLite database per call. The real isolation lives in runner/ and is tested there.
 */
export class FakeRunner implements RunnerClient {
  programs: ProgramRun[] = [];
  queries: SqlRun[] = [];
  terminals: TerminalStart[] = [];
  delayMs = 0;
  available = true;

  async run(request: ProgramRun): Promise<ProgramResult> {
    this.programs.push(structuredClone(request));
    if (this.delayMs) await new Promise((r) => setTimeout(r, this.delayMs));
    const dir = mkdtempSync(path.join(tmpdir(), "fake-runner-"));
    try {
      for (const f of request.files) { mkdirSync(path.dirname(path.join(dir, f.path)), { recursive: true }); writeFileSync(path.join(dir, f.path), f.content); }
      const command = request.language === "javascript" ? process.execPath : request.language === "python" ? process.env.PROCTOR_TEST_PYTHON : undefined;
      if (!command) return { compile: { ok: false, output: `${request.language} is not available in the fake runner` }, results: [] };
      const results = request.tests.map((t) => {
        const started = Date.now();
        const run = spawnSync(command, [request.entry], { cwd: dir, input: t.stdin, encoding: "utf8", timeout: request.limits.timeMs, windowsHide: true, maxBuffer: request.limits.outputBytes });
        const timedOut = (run.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT";
        return { id: t.id, status: (timedOut ? "time_limit" : run.status === 0 ? "ok" : "runtime_error") as ProgramResult["results"][number]["status"],
          exitCode: run.status, stdout: run.stdout ?? "", stderr: run.stderr ?? "", timeMs: Date.now() - started, memoryKb: 0 };
      });
      return { compile: { ok: true, output: "" }, results };
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }

  async sql(request: SqlRun): Promise<SqlResult> {
    this.queries.push(structuredClone(request));
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(":memory:");
    const started = Date.now();
    try {
      db.exec(request.setup);
      const csv = (sql: string) => {
        const statements = sql.split(";").map((s) => s.trim()).filter(Boolean);
        let out = "";
        for (const s of statements) {
          const stmt = db.prepare(s);
          if (/^\s*(select|with)\b/i.test(s)) {
            const rows = stmt.all() as Record<string, unknown>[];
            const columns = typeof (stmt as { columns?: () => { name: string }[] }).columns === "function" ? (stmt as unknown as { columns: () => { name: string }[] }).columns().map((c) => c.name) : Object.keys(rows[0] ?? {});
            const cell = (v: unknown) => v === null ? "" : typeof v === "string" ? (v === "" || /[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v) : String(v);
            out = [columns.join(","), ...rows.map((r) => columns.map((c) => cell(r[c])).join(","))].join("\n") + "\n";
          } else {
            if (request.readOnly) throw new Error("cannot execute in a read-only transaction");
            stmt.run();
          }
        }
        return out;
      };
      const output = csv(request.query);
      const check = request.check ? csv(request.check) : undefined;
      return { status: "ok", output, ...(check !== undefined ? { check } : {}), timeMs: Date.now() - started };
    } catch (error) {
      return { status: "error", error: (error as Error).message, output: "", timeMs: Date.now() - started };
    } finally { db.close(); }
  }

  terminal(start: TerminalStart): TerminalSession {
    this.terminals.push(structuredClone(start));
    const listeners: ((m: TerminalServerMessage) => void)[] = [];
    const closers: (() => void)[] = [];
    let input = "";
    const emit = (m: TerminalServerMessage) => setImmediate(() => listeners.forEach((l) => l(m)));
    emit({ type: "ready", session: "fake", limits: { timeMs: 1000 } });
    return {
      // An echo program: prints each line it reads in upper case, exits 0 at end of input.
      send: (m) => {
        if (m.type === "stdin") { input += m.data; const lines = input.split("\n"); input = lines.pop() ?? ""; for (const l of lines) emit({ type: "stdout", data: l.toUpperCase() + "\n" }); }
        if (m.type === "eof") { emit({ type: "exit", code: 0, timeMs: 5, memoryKb: 100 }); }
      },
      close: () => closers.forEach((c) => c()),
      onMessage: (cb) => listeners.push(cb),
      onClose: (cb) => closers.push(cb),
    };
  }
}
