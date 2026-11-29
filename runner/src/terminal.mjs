import { spawn } from "node:child_process";
import { mkdir, rm, writeFile, chown } from "node:fs/promises";
import path from "node:path";
import { config, mounts, validateProgram, workDir, RequestError } from "./execute.mjs";
import { LANGUAGES, COMPILE_LIMITS } from "./languages.mjs";
import { assertIsolation, nsjailArgs, NOBODY } from "./sandbox.mjs";
import { jailed } from "./execute.mjs";
import { startPostgres, sqlRefusal, validateSql } from "./sql.mjs";

/**
 * Interactive terminal (contracts/v1/schemas/terminal.schema.json). The first message is the start
 * request the control plane validated; after it, stdin chunks go to the sandboxed process and its
 * stdout/stderr come back as chunks. The process runs under the same isolation as any run, with the
 * session's own wall-clock limit, output cap and input cap.
 */
export const SESSION = { maxMs: 10 * 60_000, inputBytes: 64_000, outputBytes: 1_000_000 };

export function handleTerminal(ws, startText) {
  const send = (m) => { if (ws.readyState === 1) ws.send(JSON.stringify(m)); };
  let child, dir, pg, done = false, output = 0, input = 0;
  const started = Date.now();
  const finish = async (reason) => {
    if (done) return;
    done = true;
    if (reason) send({ type: "killed", reason });
    child?.kill("SIGKILL");
    pg?.stop();
    clearTimeout(timer);
    ws.close();
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  };
  const timer = setTimeout(() => finish("session_limit"), SESSION.maxMs);
  ws.on("close", () => finish());
  ws.on("message", (data) => {
    let m;
    try { m = JSON.parse(String(data)); } catch { return; }
    if (!child) return;
    if (m.type === "stdin" && typeof m.data === "string") {
      input += m.data.length;
      if (input > SESSION.inputBytes) { finish("input_limit"); return; }
      child.stdin.write(m.data);
    } else if (m.type === "eof") child.stdin.end();
    else if (m.type === "kill") finish("candidate");
  });
  (async () => {
    const start = JSON.parse(startText);
    dir = await workDir();
    let cmd, spec;
    if (start.kind === "sql") {
      validateSql({ ...start, query: "", limits: start.limits });
      if (sqlRefusal(start.setup) === "client commands are not allowed") throw new RequestError("setup");
      if (start.engine === "postgres") {
        pg = await startPostgres(dir);
        const { psqlInJail } = await import("./sql.mjs");
        const setup = await psqlInJail(dir, "owner", start.setup + "\nGRANT SELECT ON ALL TABLES IN SCHEMA public TO candidate;" +
          (start.readOnly ? "" : " GRANT INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO candidate;"), { timeMs: 10_000, csv: false });
        if (setup.status !== "ok") throw new Error("setup failed");
        // psql reads the candidate's lines from stdin, inside the sandbox; client commands are off (-v), the role is the restricted candidate.
        cmd = ["/usr/bin/psql", "-X", "-h", "/work", "-U", "candidate", "-d", "exam", "-v", "ON_ERROR_STOP=0", "-c", `SET statement_timeout = ${start.limits.timeMs}`, "-f", "-"];
      } else {
        await writeFile(path.join(dir, "setup.sql"), start.setup);
        await jailed({ workDir: dir, timeMs: 10_000, memoryMb: 256, cmd: ["/bin/sh", "-c", "/usr/bin/sqlite3 -bail /work/db.sqlite < /work/setup.sql"] }, "", 100_000);
        cmd = ["/usr/bin/sqlite3", "-safe", "-interactive", "/work/db.sqlite"];
      }
      spec = { workDir: dir, cmd, timeMs: SESSION.maxMs, memoryMb: 256, pids: 8, unlimitedAddressSpace: true };
    } else {
      validateProgram({ ...start, tests: [], limits: start.limits });
      const lang = LANGUAGES[start.language];
      for (const f of start.files) {
        const file = path.join(dir, f.path);
        await mkdir(path.dirname(file), { recursive: true });
        await writeFile(file, f.content);
        if (process.getuid?.() === 0) await chown(file, NOBODY, NOBODY);
      }
      await mkdir(path.join(dir, ".bin"), { recursive: true });
      if (process.getuid?.() === 0) await chown(path.join(dir, ".bin"), NOBODY, NOBODY);
      if (lang.compile) {
        const built = await jailed({ workDir: dir, cmd: lang.compile(start.entry), ...COMPILE_LIMITS, unlimitedAddressSpace: start.language === "java", fileMb: 64 }, "", 200_000);
        send({ type: "compile", ok: built.status === "ok", output: (built.stderr + built.stdout).slice(0, 20_000) });
        if (built.status !== "ok") { await finish(); return; }
      }
      spec = { workDir: dir, cmd: lang.run(start.entry, start.limits.memoryMb), timeMs: Math.min(SESSION.maxMs, 10 * 60_000),
        memoryMb: start.limits.memoryMb + (lang.overheadMb ?? 0), pids: lang.pids ?? 16, unlimitedAddressSpace: lang.unlimitedAddressSpace };
    }
    const args = nsjailArgs({ ...spec, readOnly: mounts() });
    assertIsolation(args);
    child = config.unsafeLocal ? spawn(spec.cmd[0], spec.cmd.slice(1), { cwd: dir }) : spawn(config.nsjail, args, { stdio: "pipe" });
    send({ type: "ready", session: path.basename(dir), limits: { sessionMs: SESSION.maxMs, inputBytes: SESSION.inputBytes, outputBytes: SESSION.outputBytes } });
    const pipe = (type) => (chunk) => {
      output += chunk.length;
      if (output > SESSION.outputBytes) { finish("output_limit"); return; }
      send({ type, data: chunk.toString("utf8").replace(/^\[[A-Z]\]\[[^\]]*\].*\n/gm, "") });
    };
    child.stdout.on("data", pipe("stdout"));
    child.stderr.on("data", pipe("stderr"));
    child.stdin.on("error", () => undefined);
    child.on("close", (code, signal) => {
      send(signal === "SIGKILL" && !done ? { type: "killed", reason: "memory_limit" } : { type: "exit", code, timeMs: Date.now() - started, memoryKb: 0 });
      finish();
    });
  })().catch((error) => { send({ type: "error", message: error instanceof RequestError ? error.message : "the terminal could not start" }); finish(); });
}
