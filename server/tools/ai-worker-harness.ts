/**
 * Control plane for the AI worker integration test (tests/test_ai_worker_livekit.py).
 * Seeds one in-exam candidate with a laptop and a paired phone under a LiveKit policy (and a
 * second candidate still doing pre-exam checks, #101),
 * configures the worker service credential, serves the API on a free loopback port and
 * prints what the test needs as one JSON line. Development and test use only (in-memory
 * store); /harness/screen-code exists only here so the fake phone can film the right code.
 */
import http from "node:http";
import { once } from "node:events";
import { randomBytes } from "node:crypto";
import { createApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { Store } from "../src/store.js";
import { screenCode } from "../src/media.js";
import { grantConsent } from "../tests/helpers/consent.js";

const workerToken = randomBytes(24).toString("hex");
const cfg = loadConfig({ ...process.env, NODE_ENV: "test", WORKER_SERVICE_TOKEN: workerToken });
const store = new Store();
const { orgId, userId } = store.seedDev();
const staff = store.createStaffSession(orgId, userId);
const ctx = store.lookupStaff(staff.raw)!;
const exam = store.createExam(ctx, "AIWORKER", "AI worker integration", { camera: true, screen: true, phone_evidence: true, media_transport: "livekit", prechecks: true });
store.importRoster(ctx, exam.id, [{ student_external_id: "ai-1", display_name: "Candidate" }, { student_external_id: "ai-2", display_name: "Before the exam" }]);
store.openExam(ctx, exam.id);
const [enrollment, preEnrollment] = [...store.enrollments.values()];
const laptop = store.redeemEnrollment(store.issueToken(ctx, enrollment.id).token, "ai-worker-test");
const session = store.sessions.get(laptop.session_id)!;
session.connectivity = "online";
session.desired = session.observed = "IN_EXAM";
const phone = store.redeemPhonePairing(session.id, store.issuePairingToken(ctx, session.id).token);
// Pre-exam candidate: enrolled and online, still READY (doing its checks).
const preLaptop = store.redeemEnrollment(store.issueToken(ctx, preEnrollment.id).token, "ai-worker-test-2");
const preSession = store.sessions.get(preLaptop.session_id)!;
preSession.connectivity = "online";
const prePhone = store.redeemPhonePairing(preSession.id, store.issuePairingToken(ctx, preSession.id).token);
// Both candidates consented to every laptop and phone notice: the server refuses media without it (#123).
for (const [id, devices] of [[session.id, [laptop, phone]], [preSession.id, [preLaptop, prePhone]]] as const) {
  for (const device of devices) grantConsent(store, id, device.device_credential_id);
}

const api = createApp(cfg, store);
const server = http.createServer((req, res) => {
  if (req.url?.startsWith("/harness/screen-code")) {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify(screenCode(store, req.url.endsWith("?session=pre") ? preSession.id : session.id)));
    return;
  }
  api(req, res);
});
server.listen(Number(process.env.HARNESS_PORT || 0), "127.0.0.1");
await once(server, "listening");
const port = (server.address() as import("node:net").AddressInfo).port;
process.stdout.write(JSON.stringify({ api: `http://127.0.0.1:${port}`, exam_id: exam.id, session_id: session.id, worker_token: workerToken,
  laptop: { session_id: session.id, device_credential_id: laptop.device_credential_id, refresh_token: laptop.refresh_token },
  phone: { session_id: session.id, device_credential_id: phone.device_credential_id, refresh_token: phone.refresh_token },
  pre: { session_id: preSession.id,
    laptop: { session_id: preSession.id, device_credential_id: preLaptop.device_credential_id, refresh_token: preLaptop.refresh_token },
    phone: { session_id: preSession.id, device_credential_id: prePhone.device_credential_id, refresh_token: prePhone.refresh_token } },
  staff: { cookie: `pp_session=${staff.raw}`, csrf: staff.csrf } }) + "\n");
process.on("SIGTERM", () => server.close(() => process.exit(0)));
process.stdin.on("end", () => server.close(() => process.exit(0)));
process.stdin.resume();
