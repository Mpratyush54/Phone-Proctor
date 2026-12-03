/**
 * Control plane for the LiveKit integration test (tests/test_livekit_integration.py).
 * Seeds one in-exam candidate whose policy selects LiveKit media, serves the API on a
 * free loopback port, and prints the details the test needs as one JSON line.
 * Development and test use only: it runs on the in-memory store.
 */
import http from "node:http";
import { once } from "node:events";
import { createApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { Store } from "../src/store.js";
import { grantConsent } from "../tests/helpers/consent.js";
import { liveKitRoomService, processRevocations, reconcileGrants } from "../src/media-revoke.js";
import { mintWorkerCredential } from "../src/triage.js";

const cfg = loadConfig({ ...process.env, NODE_ENV: "test" });
const store = new Store();
const { orgId, userId } = store.seedDev();
const staff = store.createStaffSession(orgId, userId);
const ctx = store.lookupStaff(staff.raw)!;
const exam = store.createExam(ctx, "LIVEKIT", "LiveKit integration", { camera: true, screen: true, microphone: true, media_transport: "livekit" });
store.importRoster(ctx, exam.id, [{ student_external_id: "lk-1", display_name: "Candidate" }]);
store.openExam(ctx, exam.id);
const enrollment = [...store.enrollments.values()][0];
const laptop = store.redeemEnrollment(store.issueToken(ctx, enrollment.id).token, "livekit-test");
const session = store.sessions.get(laptop.session_id)!;
// The candidate consented to every laptop notice: the server refuses media without it (#123).
grantConsent(store, session.id, laptop.device_credential_id);
session.connectivity = "online";
session.desired = session.observed = "IN_EXAM";

// A second sign-in of the same staff member watches the room; the test revokes it (#111).
const viewer = store.createStaffSession(orgId, userId);
// An AI worker credential, revoked by the rejoin test (#129).
const worker = mintWorkerCredential(store, exam);

const server = http.createServer(createApp(cfg, store));
server.listen(Number(process.env.HARNESS_PORT || 0), "127.0.0.1");
await once(server, "listening");
const port = (server.address() as import("node:net").AddressInfo).port;
process.stdout.write(JSON.stringify({ api: `http://127.0.0.1:${port}`, exam_id: exam.id, session_id: session.id,
  credentials: { session_id: session.id, device_credential_id: laptop.device_credential_id, refresh_token: laptop.refresh_token },
  staff: { cookie: `pp_session=${staff.raw}`, csrf: staff.csrf }, viewer: { cookie: `pp_session=${viewer.raw}`, csrf: viewer.csrf },
  worker: { credential: worker.credential } }) + "\n");
process.on("SIGTERM", () => server.close(() => process.exit(0)));
process.stdin.on("end", () => server.close(() => process.exit(0)));
// "revoke-viewer": sign the viewer out and evict it from LiveKit as the worker would.
// "revoke-worker": revoke the worker credential and evict its subscriber (#129).
// "process": one pass of the worker's eviction loop, reporting what it queued and removed (#129).
let input = "";
process.stdin.on("data", async (chunk) => {
  input += chunk;
  while (input.includes("\n")) {
    const line = input.slice(0, input.indexOf("\n")).trim();
    input = input.slice(input.indexOf("\n") + 1);
    if (!["revoke-viewer", "revoke-worker", "process"].includes(line)) continue;
    if (line === "revoke-viewer") store.logout(viewer.raw);
    if (line === "revoke-worker") store.workerCredentials.get(worker.claims.id)!.revokedAt = Date.now();
    const pending = [...store.mediaRevocations.values()].map((row) => ({ identity: row.identity, reason: row.reason }));
    const queued = [...pending, ...reconcileGrants(store).map((row) => ({ identity: row.identity, reason: row.reason }))];
    const result = await processRevocations(store, liveKitRoomService(cfg));
    process.stdout.write(JSON.stringify({ queued, ...result }) + "\n");
  }
});
process.stdin.resume();
