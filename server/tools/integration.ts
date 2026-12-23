import pg from "pg";
import { spawn } from "node:child_process";

// Always create and remove our own uniquely named disposable database.
const base = process.env.DATABASE_URL;
if (!base) throw new Error("DATABASE_URL required; run local setup first");
const databaseName = `proctor_test_${process.pid}_${Date.now()}`;
if (!/^proctor_test_\d+_\d+$/.test(databaseName)) throw new Error("unsafe test database name");
const adminUrl = new URL(base);
adminUrl.pathname = "/postgres";
const admin = new pg.Client({ connectionString: adminUrl.toString() });
await admin.connect();
try {
  await admin.query(`CREATE DATABASE "${databaseName}"`);
  const url = new URL(base);
  url.pathname = "/" + databaseName;
  const env = { ...process.env, TEST_DATABASE_URL: url.toString() };
  delete env.DATABASE_URL;
  const exitCode = await new Promise<number>((resolve, reject) => {
    const child = spawn(process.execPath, ["--import", "tsx", "--test", "--test-concurrency=1", "tests/checkpoint.test.ts", "tests/integrity.integration.test.ts", "tests/runtime.integration.test.ts"], { env, stdio: "inherit" });
    child.once("error", reject);
    child.once("exit", (code) => resolve(code ?? 1));
  });
  process.exitCode = exitCode;
} finally {
  await admin.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1", [databaseName]);
  await admin.query(`DROP DATABASE IF EXISTS "${databaseName}"`);
  await admin.end();
}
