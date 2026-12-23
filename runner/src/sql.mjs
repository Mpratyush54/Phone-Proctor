import { spawn } from "node:child_process";
import { chown, cp, mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { config, jailed, RequestError, workDir } from "./execute.mjs";
import { NOBODY } from "./sandbox.mjs";

/**
 * SQL runs. Every run gets a brand-new throwaway database that only it ever sees:
 * - PostgreSQL: a copy of a template cluster (built into the image, see deploy/docker/runner.Dockerfile)
 *   on the run's tmpfs, a server started inside the sandbox with no TCP listener (a Unix socket in the
 *   run directory only), fsync off, and deleted with the run. The schema and data are loaded by the
 *   cluster's owner; the candidate's SQL runs as `candidate`, a role with no superuser, no CREATEDB or
 *   CREATEROLE, no CREATE on the database or schema (so no extensions, functions or languages), no
 *   pg_read_server_files / pg_write_server_files (so no COPY to or from files) and a statement
 *   timeout; SELECT tasks also run read-only. psql itself runs inside the sandbox, so even a client
 *   command could not reach the runner.
 * - SQLite: a database file in the run directory, sqlite3 in -safe mode (no ATTACH of other files,
 *   no load_extension, no shell or file dot-commands), inside the sandbox.
 * Statements the server already refuses (COPY, LISTEN/NOTIFY, client commands…) are refused here too.
 */

export const SQL_LIMITS = { timeMs: 20_000, rows: 10_000, outputBytes: 1_000_000, text: 400_000 };
const FORBIDDEN = /\b(COPY|LISTEN|NOTIFY|UNLISTEN|LOAD|ATTACH|DETACH|pg_read_file|pg_read_binary_file|pg_ls_dir|pg_stat_file|lo_import|lo_export|dblink\w*|pg_sleep\w*|set_config|ALTER\s+SYSTEM|CREATE\s+(EXTENSION|FUNCTION|PROCEDURE|LANGUAGE|SERVER|SUBSCRIPTION|PUBLICATION|ROLE|USER|DATABASE)|readfile|writefile|load_extension)\b/i;
export function sqlRefusal(sql) {
  const code = sql.replace(/--[^\n]*/g, " ").replace(/\/\*[\s\S]*?\*\//g, " ").replace(/'(?:''|[^'])*'/g, "''");
  if (/^\s*[\\.]/m.test(code)) return "client commands are not allowed";
  const m = FORBIDDEN.exec(code);
  return m ? `${m[0].split(/\s+/)[0].toUpperCase()} is not allowed` : undefined;
}

export function validateSql(req) {
  if (!req || req.kind !== "sql" || !["postgres", "sqlite"].includes(req.engine)) throw new RequestError("engine");
  for (const k of ["setup", "query"]) if (typeof req[k] !== "string" || req[k].length > SQL_LIMITS.text) throw new RequestError(k);
  if (req.check !== undefined && (typeof req.check !== "string" || req.check.length > SQL_LIMITS.text)) throw new RequestError("check");
  const l = req.limits ?? {};
  if (!(l.timeMs >= 100 && l.timeMs <= SQL_LIMITS.timeMs) || !(l.rows >= 1 && l.rows <= SQL_LIMITS.rows) || !(l.outputBytes >= 1 && l.outputBytes <= SQL_LIMITS.outputBytes)) throw new RequestError("limits");
  return req;
}

const PG = process.env.PG_BIN ?? "/usr/lib/postgresql/15/bin";
const TEMPLATE = process.env.PG_TEMPLATE ?? "/opt/pg-template";

/** Start a throwaway PostgreSQL in the sandbox; returns its socket directory and a stop function. */
async function startPostgres(dir, { timeMs = 60_000 } = {}) {
  const data = path.join(dir, "pg");
  await cp(TEMPLATE, data, { recursive: true });
  await chownTree(data);
  const server = spawn(config.nsjail, (await import("./sandbox.mjs")).nsjailArgs({
    workDir: dir, timeMs, memoryMb: 512, pids: 32, fileMb: 256, unlimitedAddressSpace: true, readOnly: (await import("./execute.mjs")).mounts(),
    cmd: [`${PG}/postgres`, "-D", "/work/pg", "-k", "/work", "-c", "listen_addresses=", "-c", "fsync=off", "-c", "full_page_writes=off",
      "-c", "synchronous_commit=off", "-c", "shared_buffers=16MB", "-c", "max_connections=6", "-c", "log_min_messages=fatal", "-c", "temp_file_limit=64MB",
      "-c", "dynamic_shared_memory_type=mmap", "-c", "huge_pages=off"],
  }), { stdio: "ignore" });
  for (let i = 0; i < 100; i++) {
    if (await psqlOk(dir)) return { stop: () => server.kill("SIGKILL"), exited: () => server.exitCode !== null };
    if (server.exitCode !== null) break;
    await delay(50);
  }
  server.kill("SIGKILL");
  throw new Error("postgres did not start");
}
async function chownTree(dir) {
  if (process.getuid?.() !== 0) return;
  const { readdir } = await import("node:fs/promises");
  await chown(dir, NOBODY, NOBODY);
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) await chownTree(p); else await chown(p, NOBODY, NOBODY);
  }
}
async function psqlOk(dir) {
  const r = await psql(dir, "owner", "SELECT 1", { timeMs: 2000, csv: false });
  return r.status === "ok";
}
/** psql inside the sandbox against the run's socket. */
function psql(dir, role, sql, { timeMs, csv = true, readOnly = false, outputBytes = 1_000_000 }) {
  const settings = [`SET statement_timeout = ${Math.round(timeMs)};`, readOnly ? "SET default_transaction_read_only = on;" : ""].join(" ");
  return writeFile(path.join(dir, "q.sql"), settings + "\n" + sql, { mode: 0o644 }).then(() => jailed({
    workDir: dir, timeMs: timeMs + 2000, memoryMb: 256, pids: 8, unlimitedAddressSpace: true,
    cmd: [`/usr/bin/psql`, "-X", "-q", "-v", "ON_ERROR_STOP=1", ...(csv ? ["--csv"] : ["-A", "-t"]), "-h", "/work", "-U", role, "-d", "exam", "-f", "/work/q.sql"],
  }, "", outputBytes));
}

async function sqlite(dir, sql, { timeMs, outputBytes, setup = false }) {
  await writeFile(path.join(dir, "q.sql"), sql, { mode: 0o644 });
  if (process.getuid?.() === 0) await chown(path.join(dir, "q.sql"), NOBODY, NOBODY);
  return jailed({ workDir: dir, timeMs, memoryMb: 256, pids: 4,
    cmd: ["/bin/sh", "-c", `/usr/bin/sqlite3 -bail ${setup ? "" : "-safe -csv -header"} /work/db.sqlite < /work/q.sql`] }, "", outputBytes);
}

/** Keep only the last result set of psql --csv output for a multi-statement SELECT task is refused instead (one statement). */
function statements(sql) {
  return sql.replace(/--[^\n]*/g, " ").replace(/\/\*[\s\S]*?\*\//g, " ").replace(/'(?:''|[^'])*'/g, "''").split(";").filter((s) => s.trim()).length;
}

/** Run a SQL request on a fresh database. */
export async function runSql(req) {
  validateSql(req);
  const refused = sqlRefusal(req.query);
  if (refused) return { status: "error", error: refused, output: "", timeMs: 0 };
  if (req.readOnly && statements(req.query) > 1) return { status: "error", error: "write one query", output: "", timeMs: 0 };
  const dir = await workDir();
  let pg;
  try {
    const limits = { timeMs: req.limits.timeMs, outputBytes: req.limits.outputBytes };
    let run, check;
    if (req.engine === "postgres") {
      pg = await startPostgres(dir);
      const setup = await psql(dir, "owner", req.setup + "\nGRANT SELECT ON ALL TABLES IN SCHEMA public TO candidate;" +
        (req.readOnly ? "" : "\nGRANT INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO candidate; GRANT USAGE ON ALL SEQUENCES IN SCHEMA public TO candidate;"), { timeMs: 10_000, csv: false });
      if (setup.status !== "ok") return { status: "internal", error: "the question's schema or data could not be loaded: " + setup.stderr.slice(0, 2000), output: "", timeMs: 0 };
      run = await psql(dir, "candidate", req.query, { ...limits, readOnly: req.readOnly });
      if (req.check !== undefined && run.status === "ok") check = await psql(dir, "owner", req.check, { ...limits, readOnly: true });
    } else {
      const setup = await sqlite(dir, req.setup, { timeMs: 10_000, outputBytes: 100_000, setup: true });
      if (setup.status !== "ok") return { status: "internal", error: "the question's schema or data could not be loaded: " + setup.stderr.slice(0, 2000), output: "", timeMs: 0 };
      run = await sqlite(dir, (req.readOnly ? "PRAGMA query_only = ON;\n" : "") + req.query, limits);
      if (req.check !== undefined && run.status === "ok") check = await sqlite(dir, req.check, limits);
    }
    const rows = run.stdout.split("\n").length - 2;
    const status = run.status === "ok" ? (rows > req.limits.rows ? "output_limit" : "ok") : run.status === "runtime_error" ? (/statement timeout/i.test(run.stderr) ? "time_limit" : "error") : run.status;
    return { status, ...(run.status !== "ok" ? { error: run.stderr.replace(/^psql:[^:]*:\d+: /gm, "").slice(0, 4000) } : {}),
      output: status === "ok" ? run.stdout : "", ...(check ? { check: check.status === "ok" ? check.stdout : "" } : {}), timeMs: run.timeMs };
  } finally {
    pg?.stop();
    await delay(20);
    await rm(dir, { recursive: true, force: true });
  }
}

export { startPostgres, psql as psqlInJail };
