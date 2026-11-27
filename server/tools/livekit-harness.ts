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
session.connectivity = "online";
session.desired = session.observed = "IN_EXAM";

const server = http.createServer(createApp(cfg, store));
server.listen(Number(process.env.HARNESS_PORT || 0), "127.0.0.1");
await once(server, "listening");
const port = (server.address() as import("node:net").AddressInfo).port;
process.stdout.write(JSON.stringify({ api: `http://127.0.0.1:${port}`, exam_id: exam.id, session_id: session.id,
  credentials: { session_id: session.id, device_credential_id: laptop.device_credential_id, refresh_token: laptop.refresh_token },
  staff: { cookie: `pp_session=${staff.raw}`, csrf: staff.csrf } }) + "\n");
process.on("SIGTERM", () => server.close(() => process.exit(0)));
process.stdin.on("end", () => server.close(() => process.exit(0)));
process.stdin.resume();
