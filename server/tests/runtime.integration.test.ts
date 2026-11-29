import assert from "node:assert/strict";
import test from "node:test";
import { once } from "node:events";
import net from "node:net";
import { WebSocket } from "ws";
import { startRuntime } from "../src/runtime.js";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createHash } from "node:crypto";
import sharp from "sharp";
// Unique per run: DB-backed suites share one database, and exam codes are unique per organisation.
const RUN = Date.now().toString(36);

async function port(): Promise<number> {
  const server = net.createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address() as net.AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return address.port;
}

test("unified API and gateway commit events and retain staff, credentials, commands and receipts across restart", async (t) => {
  if (!process.env.TEST_DATABASE_URL) return t.skip("Run npm run test:integration");
  process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
  process.env.NODE_ENV = "test";
  process.env.TOKEN_PEPPER = "test-pepper";
  process.env.SESSION_SECRET = "test-encryption-key";
  process.env.DEV_LOGIN_ENABLED = "true";
  process.env.DEV_LOGIN_SECRET = "integration-dev-login-secret";
  process.env.API_PORT = String(await port());
  const base = `http://127.0.0.1:${process.env.API_PORT}`;
  process.env.ORIGIN_ALLOWLIST = base;
  process.env.GATEWAY_PORT = String(await port());
  process.env.WORKER_PORT = String(await port());
  const files = await mkdtemp(path.join(tmpdir(), "phone-proctor-integration-"));
  process.env.EVIDENCE_DIR = path.join(files, "evidence");
  let runtime = await startRuntime();
  let cookies = "";
  let csrf = "";
  async function api(path: string, body?: unknown, method = body === undefined ? "GET" : "POST", headers: Record<string, string> = {}) {
    const response = await fetch(base + path, { method, headers: {
      cookie: cookies, "content-type": "application/json", "x-csrf-token": csrf, ...headers,
    }, body: body === undefined ? undefined : JSON.stringify(body) });
    const data = response.status === 204 ? null : await response.json();
    assert.ok(response.ok, `${path} failed: ${JSON.stringify(data)}`);
    return { response, data };
  }
  async function desktopProof(credential: { session_id: string; device_credential_id: string; refresh_token: string }) {
    const response = await fetch(`${base}/api/v1/desktop/${credential.session_id}/open`, { method: "POST", headers: {
      authorization: `Bearer ${credential.refresh_token}`, "x-device-credential-id": credential.device_credential_id,
    } });
    assert.equal(response.status, 200);
    return (await response.json()).desktop_proof as string;
  }
  let socket: WebSocket | undefined;
  let agent: ChildProcess | undefined;
  async function connect(credential: Record<string, string>) {
    const ws = new WebSocket(`ws://127.0.0.1:${process.env.GATEWAY_PORT}/agent`);
    await once(ws, "open");
    const receive = () => new Promise<Record<string, any>>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error("gateway response timed out")), 5000);
      ws.once("message", (data) => { clearTimeout(timeout); resolve(JSON.parse(String(data))); });
    });
    let reply = receive();
    ws.send(JSON.stringify({ v: 1, type: "hello" }));
    assert.equal((await reply).type, "hello-ok");
    reply = receive();
    ws.send(JSON.stringify({ v: 1, type: "resume", payload: credential }));
    assert.equal((await reply).type, "resumed");
    return { ws, receive };
  }
  try {
    const login = await api("/api/v1/auth/dev-login", {}, "POST", { "x-dev-login-secret": process.env.DEV_LOGIN_SECRET! });
    cookies = login.response.headers.get("set-cookie")!.split(";")[0];
    csrf = login.data.csrf;
    const exam = (await api("/api/v1/exams", { code: `INTEGRATION-${RUN}`, title: "Recovery gate", policy: { camera: true, prechecks: false } })).data;
    await api(`/api/v1/exams/${exam.id}/roster`, { rows: [{ student_external_id: "one", display_name: "Integration candidate" }] });
    await api(`/api/v1/exams/${exam.id}/open`, {});
    const enrollment = (await api(`/api/v1/exams/${exam.id}/enrollments`)).data.items[0];
    const token = (await api(`/api/v1/enrollments/${enrollment.id}/token`, {})).data.token;
    const credential = (await api("/api/v1/enroll", { token, fingerprint: "integration-test" })).data;
    const connected = await connect(credential);
    socket = connected.ws;
    const receive = connected.receive;
    const precheck = receive();
    socket.send(JSON.stringify({ v: 1, type: "agent-status", payload: { observed_lifecycle_state: "READY", allowed_capabilities: ["camera"], observation_mode: "integration" } }));
    assert.equal((await precheck).type, "agent-status-ok");
    const message = receive();
    const cmd = (await api(`/api/v1/sessions/${credential.session_id}/commands`, { type: "EXAM_START", idempotency_key: "start" })).data;
    assert.equal((await message).payload.command_id, cmd.id);
    const receipt = receive();
    socket.send(JSON.stringify({ v: 1, type: "command-result", payload: { command_id: cmd.id, ok: true, observed_lifecycle_state: "IN_EXAM" } }));
    assert.equal((await receipt).type, "command-result-ok");
    const ack = receive();
    socket.send(JSON.stringify({ v: 1, type: "event", seq_no: 1, batch_id: "integration-event", payload_hash: "a".repeat(64), payload: { event_type: "METRICS", n: 1 } }));
    assert.equal((await ack).payload.acked_through, 1);
    socket.close();
    await once(socket, "close");
    socket = undefined;
    await runtime.close();
    runtime = await startRuntime();
    const me = (await api("/api/v1/me")).data;
    assert.ok(me.user_id, "staff session survived restart");
    const details = (await api(`/api/v1/sessions/${credential.session_id}`)).data;
    assert.equal(details.events.length, 1);
    assert.equal(details.commands[0].status, "acked");
    assert.equal(details.session.observed, "IN_EXAM");
    const resumed = await connect(credential);
    socket = resumed.ws;
    const replay = resumed.receive();
    socket.send(JSON.stringify({ v: 1, type: "event", seq_no: 1, batch_id: "replay", payload_hash: "a".repeat(64), payload: { event_type: "METRICS", n: 1 } }));
    assert.equal((await replay).payload.acked_through, 1);
    assert.equal(runtime.store.events.filter((e) => e.sessionId === credential.session_id).length, 1, "replay is a duplicate, not a second event");

    const cohort = (await api("/api/v1/exams", { code: `COHORT-${RUN}`, title: "Shared network enrollment", policy: { camera: true, prechecks: false } })).data;
    const count = 100;
    await api(`/api/v1/exams/${cohort.id}/assessment`, { durationMinutes: 30, instructions: "", restrictClipboard: false,
      questions: [{ type: "written", prompt: "Show your work." }] }, "PUT", { "if-match": "0" });
    await api(`/api/v1/exams/${cohort.id}/roster`, { rows: Array.from({ length: count }, (_, i) => ({
      student_external_id: `cohort-${i}`, display_name: `Cohort candidate ${i}`,
    })) });
    await api(`/api/v1/exams/${cohort.id}/open`, {});
    const cohortRows = (await api(`/api/v1/exams/${cohort.id}/enrollments?limit=${count}`)).data.items as { id: string }[];
    assert.equal(cohortRows.length, count);
    const cohortCodes = await Promise.all(cohortRows.map(async ({ id }) =>
      (await api(`/api/v1/exams/${cohort.id}/candidate-codes`, { enrollmentId: id })).data.code));
    const deviceTokens = await Promise.all(cohortRows.map(async ({ id }) => (await api(`/api/v1/enrollments/${id}/token`, {})).data.token));
    const devices = await Promise.all(deviceTokens.map(async (token) => (await api("/api/v1/enroll", { token, fingerprint: "cohort" })).data));
    const proofs = await Promise.all(devices.map(desktopProof));
    const joinFrom = (code: string, proof = "") => fetch(base + "/api/v1/candidate/join", { method: "POST",
      headers: { "content-type": "application/json", "x-exam-desktop": proof }, body: JSON.stringify({ code }) });
    assert.equal((await fetch(`${base}/candidate`)).status, 403);
    assert.equal((await joinFrom(cohortCodes[0])).status, 403);
    assert.equal((await joinFrom(cohortCodes[0], proofs[1])).status, 401);
    await Promise.all(cohortCodes.map(async (code, index) => {
      const joined = await joinFrom(code, proofs[index]);
      const view = await joined.json();
      assert.equal(joined.status, 200, JSON.stringify(view));
      assert.equal(view.state, "setup");
      assert.equal(view.question, undefined);
    }));
    const roomPath = `/api/v1/exams/${cohort.id}/live-desk`;
    const roomIds = devices.map((device) => device.session_id).reverse();
    const room = (await api(roomPath, { sessionIds: roomIds, mode: "room" })).data;
    const roomView = (await api(roomPath, undefined, "GET", { "x-live-desk": room.lease })).data;
    assert.deepEqual(roomView.items.map((item: { sessionId: string }) => item.sessionId), roomIds);
    assert.ok(roomView.items.every((item: { screen: { data?: string } }) => !item.screen.data));
    await api(roomPath, undefined, "DELETE", { "x-live-desk": room.lease });

    // Phone pairing from the candidate's laptop, through the durable write queue (phone-pairing.ts).
    {
      const phoneExam = (await api("/api/v1/exams", { code: `PHONE-${RUN}`, title: "Phone pairing", policy: { camera: true, phone_evidence: true, prechecks: false } })).data;
      await api(`/api/v1/exams/${phoneExam.id}/roster`, { rows: [{ student_external_id: "phone-one", display_name: "Phone candidate" }] });
      await api(`/api/v1/exams/${phoneExam.id}/open`, {});
      const phoneEnrollment = (await api(`/api/v1/exams/${phoneExam.id}/enrollments`)).data.items[0];
      const laptop = (await api("/api/v1/enroll", { token: (await api(`/api/v1/enrollments/${phoneEnrollment.id}/token`, {})).data.token, fingerprint: "integration-phone" })).data;
      const laptopHeaders = { authorization: `Bearer ${laptop.refresh_token}`, "x-device-credential-id": laptop.device_credential_id, "content-type": "application/json" };
      const phoneState = async () => (await fetch(`${base}/api/v1/desktop/${laptop.session_id}/phone`, { headers: laptopHeaders })).json();
      const start = (key: string) => fetch(`${base}/api/v1/sessions/${laptop.session_id}/commands`, { method: "POST",
        headers: { cookie: cookies, "content-type": "application/json", "x-csrf-token": csrf }, body: JSON.stringify({ type: "EXAM_START", idempotency_key: key }) });
      assert.equal((await phoneState()).state, "not_paired");
      const refused = await start("phone-start-1");
      assert.equal(refused.status, 409);
      assert.equal((await refused.json()).code, "PHONE_NOT_PAIRED");
      const issued = await fetch(`${base}/api/v1/desktop/${laptop.session_id}/phone-pairing`, { method: "POST", headers: laptopHeaders, body: "{}" });
      assert.equal(issued.status, 201);
      const code = await issued.json();
      assert.match(code.pairing_uri, new RegExp(`^phoneproctor://pair\\?v=1&o=[^&]+&s=${laptop.session_id}&c=${code.code}$`));
      await runtime.close();
      runtime = await startRuntime();
      // The code was committed before the answer: it still redeems after a restart.
      const phone = (await api(`/api/v1/sessions/${laptop.session_id}/phone-pair`, { token: code.code })).data;
      assert.equal((await fetch(`${base}/api/v1/sessions/${laptop.session_id}/phone-status`, { headers: { authorization: `Bearer ${phone.refresh_token}`, "x-device-credential-id": phone.device_credential_id } })).status, 200);
      assert.equal((await phoneState()).state, "connected");
      assert.equal((await start("phone-start-2")).status, 200);
    }

    if (process.env.PROCTOR_TEST_PYTHON) {
      const realExam = (await api("/api/v1/exams", { code: `PYTHON-${RUN}`, title: "Practice assessment · QA only", policy: { camera: true, screen: true, phone_evidence: true, prechecks: false } })).data;
      const assessment = { durationMinutes: 30, instructions: "Work independently.", restrictClipboard: true,
        questions: [{ type: "choice", prompt: "What is 6 × 7?", options: ["42", "36", "48", "49"], correct: 0 }] };
      await api(`/api/v1/exams/${realExam.id}/assessment`, assessment, "PUT", { "if-match": "0" });
      await api(`/api/v1/exams/${realExam.id}/roster`, { rows: [{ student_external_id: "fixture", display_name: "Integration fixture" }] });
      await api(`/api/v1/exams/${realExam.id}/open`, {});
      // The candidate signs in with User ID and password (the cohort above keeps the laptop token and candidate code path).
      const signInDetails = (await api(`/api/v1/exams/${realExam.id}/candidate-credentials`, {})).data.items[0];
      assert.equal(signInDetails.user_id, "fixture");
      let candidateCookie = "";
      let candidateCsrf = "";
      let proof = "";
      async function candidateRequest(route: string, method = "GET", body?: unknown, suppliedCsrf = candidateCsrf) {
        return fetch(base + "/api/v1/candidate/" + route, { method, headers: {
          cookie: candidateCookie, "content-type": "application/json", "x-candidate-csrf": suppliedCsrf, "x-exam-desktop": proof,
        }, body: body === undefined ? undefined : JSON.stringify(body) });
      }
      const root = path.resolve("..");
      const proofPath = path.join(files, "fixture-proof.txt");
      const handoffPath = path.join(files, "fixture-handoff.txt");
      const secondDisplay = path.join(files, "fixture-second-display");
      const background = path.join(files, "fixture-background");
      const placeholder = (label: string) => Buffer.from(`<svg width="640" height="360" xmlns="http://www.w3.org/2000/svg"><rect width="640" height="360" fill="#233a55"/><rect x="30" y="30" width="580" height="300" rx="12" fill="#345274"/><text x="320" y="178" fill="#fff" font-family="sans-serif" font-size="30" text-anchor="middle">${label}</text><text x="320" y="215" fill="#dce7f4" font-family="sans-serif" font-size="17" text-anchor="middle">Synthetic integration test</text></svg>`);
      const cameraImage = (await sharp(placeholder("QA camera frame")).jpeg().toBuffer()).toString("base64");
      const output = process.env.PROCTOR_TEST_CAPTURE;
      const screenSource = output ? await readFile(path.join(output, "candidate-assessment.png")).catch(() => placeholder("QA display frame")) : placeholder("QA display frame");
      const screenImage = (await sharp(screenSource).resize({ width: 768, height: 432, fit: "inside" }).jpeg({ quality: 66 }).toBuffer()).toString("base64");
      let agentError = "";
      function startAgent(signIn = false) {
        const child = spawn(process.env.PROCTOR_TEST_PYTHON!, ["tests/fixtures/remote_agent.py", "--mode", "local", "--api", base, "--gateway", `ws://127.0.0.1:${process.env.GATEWAY_PORT}/agent`], {
          cwd: root, env: { ...process.env, PYTHONPATH: root, PYTHONDONTWRITEBYTECODE: "1",
            PHONE_PROCTOR_DATA_DIR: path.join(files, "candidate"), PHONE_PROCTOR_CONSENT_CAMERA: "1", PHONE_PROCTOR_CONSENT_SCREEN: "1",
            PHONE_PROCTOR_ENROLL_TOKEN: "", PROCTOR_FIXTURE_PROOF: proofPath,
            ...(signIn ? { PROCTOR_FIXTURE_USER_ID: " FIXTURE ", PROCTOR_FIXTURE_PASSWORD: signInDetails.password.toLowerCase(), PROCTOR_FIXTURE_HANDOFF: handoffPath } : {}), PROCTOR_FIXTURE_CAMERA: cameraImage, PROCTOR_FIXTURE_SCREEN: screenImage,
            PROCTOR_FIXTURE_EXTRA_DISPLAY: secondDisplay, PROCTOR_FIXTURE_BACKGROUND: background },
        });
        child.stderr?.on("data", (data) => { agentError += String(data); });
        child.stdout?.resume();
        return child;
      }
      async function until<T>(label: string, predicate: () => T | undefined | false | Promise<T | undefined | false>): Promise<T> {
        for (let i = 0; i < 120; i++) {
          const result = await predicate();
          if (result) return result;
          if (agent?.exitCode !== null && agent?.exitCode !== undefined) throw new Error(`Agent stopped while waiting for ${label}: ${agentError}`);
          await delay(100);
        }
        throw new Error(`Timed out waiting for ${label}: ${agentError}`);
      }
      agent = startAgent(true);
      const candidateId = await until("agent precheck", () => [...runtime.store.sessions.values()].find((candidate) =>
        candidate.examId === realExam.id && runtime.store.agentCapabilities.has(candidate.id))?.id);
      const candidate0 = () => runtime.store.sessions.get(candidateId)!;
      proof = await readFile(proofPath, "utf8");
      assert.equal((await fetch(`${base}/candidate`, { headers: { "x-exam-desktop": proof } })).status, 200);
      if (process.env.PROCTOR_TEST_NATIVE && process.env.PROCTOR_TEST_CAPTURE) {
        const desktop = spawn(process.env.PROCTOR_TEST_PYTHON!, ["tests/fixtures/desktop_preview.py"], {
          cwd: root, stdio: "inherit", env: { ...process.env, PYTHONPATH: root, QT_QPA_PLATFORM: "offscreen",
            PROCTOR_PREVIEW_ORIGIN: base, PROCTOR_PREVIEW_DESKTOP: proof, PHONE_PROCTOR_DATA_DIR: path.join(files, "native-preview") },
        });
        const [exitCode] = await once(desktop, "exit");
        assert.equal(exitCode, 0, "native restricted browser verification");
      }
      // The signed-in laptop handed its exam page a one-time sign-in: no candidate code anywhere.
      const handoff = await readFile(handoffPath, "utf8");
      assert.match(handoff, /^[a-f0-9]{64}$/);
      assert.equal([...runtime.store.devices.values()].find((d) => d.enrollmentId === candidate0().enrollmentId && !d.revoked)?.signIn, true);
      const joined = await candidateRequest("join", "POST", { handoff });
      assert.equal(joined.status, 200);
      candidateCookie = joined.headers.get("set-cookie")!.split(";")[0];
      const joinedData = await joined.json();
      candidateCsrf = joinedData.csrf;
      assert.equal(joinedData.state, "waiting");
      assert.equal(joinedData.question, undefined);
      assert.equal((await candidateRequest("join", "POST", { handoff })).status, 401, "a handoff works once");
      assert.equal((await fetch(`${base}/api/v1/candidate/assessment`, { headers: { cookie: candidateCookie } })).status, 403);
      assert.equal((await fetch(`${base}/api/v1/exams/${realExam.id}/assessment`, { headers: { cookie: candidateCookie } })).status, 401);
      const candidate = () => runtime.store.sessions.get(candidateId)!;
      const command = (type: string, body: unknown = {}) => api(`/api/v1/sessions/${candidateId}/commands`, { type, idempotency_key: `real-${type}`, body });
      const pairing = (await api(`/api/v1/sessions/${candidateId}/pairing-token`, {})).data;
      const phone = (await api(`/api/v1/sessions/${candidateId}/phone-pair`, { token: pairing.token })).data;
      const phoneHeaders = { authorization: `Bearer ${phone.refresh_token}`, "x-device-credential-id": phone.device_credential_id, "content-type": "application/json" };
      const phoneStatus = async () => (await fetch(`${base}/api/v1/sessions/${candidateId}/phone-status`, { headers: phoneHeaders })).json();
      assert.equal((await phoneStatus()).may_capture, false);
      // #123: the phone shows the published notices and records the answers, as the phone app does.
      const published = await (await fetch(`${base}/api/v1/consent/notices`)).json();
      const phoneConsents = published.notices.filter((n: { device: string }) => n.device === "phone")
        .map((n: { id: string; sha256: { en: string } }) => ({ notice_id: n.id, notice_sha256: n.sha256.en, granted: true, locale: "en" }));
      const consented = await fetch(`${base}/api/v1/sessions/${candidateId}/consent`, { method: "POST", headers: phoneHeaders, body: JSON.stringify({ consents: phoneConsents }) });
      assert.equal(consented.status, 201);
      assert.deepEqual((await phoneStatus()).consent, { snapshot: true, live_video: true });
      const batch = (await api(`/api/v1/exams/${realExam.id}/commands/bulk`, { session_ids: [candidateId], type: "EXAM_START", idempotency_key: "ready-batch" })).data;
      assert.equal(batch.all_ok, true);
      const started = await until("server timer after laptop acknowledgment", () => runtime.store.examAttempts.get(candidate().enrollmentId));
      await until("camera observation", () => runtime.store.events.find((event) => event.sessionId === candidateId && (event.payload as { method?: string }).method === "integration-fixture"));
      const activePaper = await (await candidateRequest("assessment")).json();
      assert.equal(activePaper.state, "active");
      assert.equal(activePaper.deadline, started.startedAt + assessment.durationMinutes * 60_000);
      assert.equal(activePaper.question.prompt, "What is 6 × 7?");
      assert.equal(activePaper.question.correct, undefined);
      assert.equal(activePaper.questions, undefined);
      const livePath = `/api/v1/exams/${realExam.id}/live-desk`;
      const { lease } = (await api(livePath, { sessionIds: [candidateId] })).data;
      const deskRows = async () => (await api(livePath, undefined, "GET", { "x-live-desk": lease })).data.items;
      const feeds = await until("both screen and camera feeds", async () => {
        const [item] = await deskRows();
        return item.screen.state === "live" && item.camera.state === "live" ? item : undefined;
      });
      assert.ok(feeds.screen.data && feeds.camera.data);
      const options = activePaper.question.options as { text: string; id: string }[];
      const correctChoice = options.find((option) => option.text === "42")!.id;
      const wrongChoice = options.find((option) => option.text === "36")!.id;
      assert.match(correctChoice, /^[a-f0-9]{32}$/);
      assert.equal((await candidateRequest("answer", "PATCH", { number: 0, value: correctChoice, version: 0 }, "wrong")).status, 403);
      assert.equal((await candidateRequest("answer", "PATCH", { number: 0, value: "0", version: 0 })).status, 400);
      assert.equal((await candidateRequest("answer", "PATCH", { number: 0, value: correctChoice, version: 0 })).status, 200);
      assert.equal((await candidateRequest("answer", "PATCH", { number: 0, value: wrongChoice, version: 0 })).status, 409);
      assert.equal((await candidateRequest("signal", "POST", { kind: "hidden" })).status, 204);
      assert.equal((await phoneStatus()).may_capture, true);
      const jpeg = await sharp({ create: { width: 10, height: 10, channels: 3, background: "white" } }).jpeg().toBuffer();
      const snapshot = await fetch(`${base}/api/v1/sessions/${candidateId}/phone-snapshots`, {
        method: "POST", headers: phoneHeaders, body: JSON.stringify({ content_type: "image/jpeg", sha256: createHash("sha256").update(jpeg).digest("hex"), data_base64: jpeg.toString("base64") }),
      });
      assert.equal(snapshot.status, 201);
      const thumbnail = (await api(`/api/v1/sessions/${candidateId}/thumbnail`)).data;
      assert.equal((await fetch(base + thumbnail.url, { headers: { cookie: cookies } })).status, 200);
      await command("EXAM_PAUSE");
      await until("agent pause receipt", () => candidate().observed === "PAUSED");
      const [pausedFeeds] = await deskRows();
      assert.equal(pausedFeeds.screen.state, "unavailable");
      assert.equal(pausedFeeds.camera.data, undefined);
      assert.equal((await fetch(base + livePath, { method: "DELETE", headers: { cookie: cookies, "x-csrf-token": csrf, "x-live-desk": lease } })).status, 204);
      assert.equal((await (await candidateRequest("assessment")).json()).question, undefined);
      assert.equal((await candidateRequest("answer", "PATCH", { number: 0, value: wrongChoice, version: 1 })).status, 409);
      assert.equal((await phoneStatus()).may_capture, false);
      await command("EXAM_RESUME");
      await until("agent resume receipt", () => candidate().observed === "IN_EXAM");
      await writeFile(secondDisplay, "attached");
      await until("observation suspended without a viewer when a display is attached", () => candidate().observed === "DEGRADED");
      assert.equal((await (await candidateRequest("assessment")).json()).question, undefined);
      await unlink(secondDisplay);
      await until("single display is available again", () => runtime.store.assessmentReady(candidateId));
      await api(`/api/v1/sessions/${candidateId}/commands`, { type: "EXAM_RESUME", idempotency_key: "display-recovered", body: { expected_control_generation: candidate().controlGen } });
      await until("display recovery receipt", () => candidate().observed === "IN_EXAM");
      await writeFile(background, "background");
      await until("workspace interruption closed the assessment", () => candidate().observed === "DEGRADED" && !runtime.store.assessmentReady(candidateId));
      await until("workspace interruption emitted an observation", () => runtime.store.events.find((event) => {
        const payload = event.payload as { event_type?: string; capability?: string };
        return event.sessionId === candidateId && payload.event_type === "OBSERVATION_UNAVAILABLE" && payload.capability === "workspace";
      }));
      assert.equal((await (await candidateRequest("assessment")).json()).question, undefined);
      assert.equal((await candidateRequest("answer", "PATCH", { number: 0, value: wrongChoice, version: 1 })).status, 409);
      await unlink(background);
      await until("restored workspace precheck", () => runtime.store.assessmentReady(candidateId));
      assert.equal((await (await candidateRequest("assessment")).json()).question, undefined);
      await api(`/api/v1/sessions/${candidateId}/commands`, { type: "EXAM_RESUME", idempotency_key: "workspace-recovered", body: { expected_control_generation: candidate().controlGen } });
      await until("workspace recovery authorized by staff", () => candidate().observed === "IN_EXAM");
      // Earlier interruptions in this test were already credited; measure only this outage.
      const deadlineBeforeOutage = (await (await candidateRequest("assessment")).json()).deadline as number;
      const outageStartedAt = Date.now();
      const terminated = once(agent, "exit");
      agent.kill();
      await terminated;
      agent = undefined;
      await until("agent disconnect", () => candidate().connectivity === "offline");
      assert.equal((await phoneStatus()).may_capture, false);
      agent = startAgent();
      await until("agent recovery precheck", () => candidate().observed === "DEGRADED" && candidate().connectivity === "online" && runtime.store.agentCapabilities.has(candidateId));
      assert.equal((await phoneStatus()).may_capture, false);
      await api(`/api/v1/sessions/${candidateId}/commands`, { type: "EXAM_RESUME", idempotency_key: "recovery", body: { expected_control_generation: candidate().controlGen } });
      await until("recovery receipt", () => candidate().observed === "IN_EXAM");
      const recoveredPaper = await (await candidateRequest("assessment")).json();
      assert.equal(recoveredPaper.question.answer, correctChoice);
      // Time lost while the laptop was away is credited back (#84, review finding 1): the deadline
      // may move forward, but never backward and never by more than the outage itself.
      const outageMs = Date.now() - outageStartedAt;
      const deadlineShift = recoveredPaper.deadline - deadlineBeforeOutage;
      assert.ok(deadlineShift >= 0, "the deadline never moves earlier after an interruption");
      assert.ok(recoveredPaper.deadline >= activePaper.deadline);
      assert.ok(deadlineShift <= outageMs + 1_000, `credit ${deadlineShift} ms exceeds the ${outageMs} ms outage`);
      if (process.env.PROCTOR_TEST_CAPTURE) {
        const browser = spawn(process.env.PROCTOR_TEST_PYTHON!, ["tests/fixtures/candidate_browser.py"], {
          cwd: root, stdio: "inherit", env: { ...process.env, PROCTOR_PREVIEW_ORIGIN: base, PROCTOR_PREVIEW_COOKIE: candidateCookie,
            PROCTOR_PREVIEW_DESKTOP: proof, PROCTOR_PREVIEW_STAFF: cookies, PROCTOR_PREVIEW_STAFF_CSRF: csrf,
            PROCTOR_PREVIEW_EXAM: realExam.id, PROCTOR_PREVIEW_COHORT: cohort.id },
        });
        const [exitCode] = await once(browser, "exit");
        assert.equal(exitCode, 0, "candidate browser verification");
      }
      const finalPaper = await (await candidateRequest("assessment")).json();
      const submitted = await candidateRequest("submit", "POST", { version: finalPaper.version });
      assert.equal(submitted.status, 200);
      const receipt = (await submitted.json()).receipt;
      assert.equal(receipt.reason, "submitted");
      assert.equal((await (await candidateRequest("submit", "POST", { version: finalPaper.version })).json()).receipt.id, receipt.id);
      await until("agent end receipt", () => candidate().observed === "ENDED");
      assert.equal((await phoneStatus()).may_capture, false);
      const submissions = (await api(`/api/v1/exams/${realExam.id}/submissions`)).data.items;
      assert.deepEqual(submissions[0].score, { correct: 1, total: 1 });
      assert.equal(submissions[0].signals.hidden, 1);
      if (process.env.PROCTOR_TEST_CAPTURE) assert.equal(submissions[0].signals.clipboard_blocked, 1);
      socket.close();
      await once(socket, "close");
      socket = undefined;
      await runtime.close();
      runtime = await startRuntime();
      const durableReceipt = (await (await candidateRequest("assessment")).json()).receipt;
      assert.equal(durableReceipt.id, receipt.id);
    }
  } finally {
    if (agent && agent.exitCode === null) {
      const terminated = once(agent, "exit");
      agent.kill();
      await terminated;
    }
    socket?.terminate();
    await runtime.close();
    // Windows can hold the agent journal lock briefly after the process exits.
    await rm(files, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    delete process.env.DATABASE_URL;
  }
});
