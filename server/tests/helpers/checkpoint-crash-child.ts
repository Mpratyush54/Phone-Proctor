// Child process for the crash-injection test (checkpoint-crash.test.ts). Writes forever in
// concurrent bursts and prints `ack <n>` once write n is acknowledged (after COMMIT). With a fault
// point it kills itself (SIGKILL: no cleanup, no ROLLBACK) the `hits`-th time a commit reaches it;
// otherwise the parent kills it at a random moment.
//
//   node --import tsx tests/helpers/checkpoint-crash-child.ts <database url> <point|none> <hits>
import { Store } from "../../src/store.js";
import { DurableStore } from "../../src/db/checkpoint.js";

const [url, point, hits] = process.argv.slice(2);
let reached = 0;
let armed = false;
const store = new Store("test-pepper");
const durable = new DurableStore(store, url, "test-encryption-key", {
  groupCommitMs: 2, reconnectMs: 0, watchdogMs: 0,
  onFatal: () => process.exit(3),
  fault: (at) => { if (armed && at === point && ++reached >= Number(hits)) process.kill(process.pid, "SIGKILL"); },
});
await durable.initialize();
armed = true;
process.stdout.write(`ready ${store.cursors.get("crash") ?? 0}\n`);
let attempt = 0;
const write = () => durable.run(() => {
  const n = (store.cursors.get("crash") ?? 0) + 1;
  store.cursors.set("crash", n);
  store.rawOutbox.push({ eventId: n, offset: n, payload: { n, pad: "x".repeat(200) } });
  if (store.rawOutbox.length > 300) store.rawOutbox.splice(0, 100);
  store.streamCursors.set(`crash-${n}`, n);
  store.streamCursors.delete(`crash-${n - 20}`);
  const org = store.orgs.get("crash-org");
  if (org) org.name = `n${n}`; else store.orgs.set("crash-org", { id: "crash-org", name: `n${n}`, slug: "crash" });
  store.audit.push({ orgId: "00000000-0000-0000-0000-000000000001", action: "crash.write", payload: { n } });
  // Every fifth job fails after changing everything above: it must leave no trace.
  if (++attempt % 5 === 0) throw new Error("planned failure");
  return n;
});
for (;;) {
  await Promise.all(Array.from({ length: 6 }, () => write().then((n) => { process.stdout.write(`ack ${n}\n`); }, () => undefined)));
}
