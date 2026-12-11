import express, { type Express, type NextFunction, type Request, type RequestHandler, type Response } from "express";
import cookieParser from "cookie-parser";
import { randomBytes, createHash, randomUUID } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ApiError, Store, type StaffContext } from "./store.js";
import { isLoopbackHost, mediaEnabled, type AppConfig } from "./config.js";
import { createLogger, requestId } from "./log.js";
import { OidcLogin } from "./oidc.js";
import { evidenceServices, installPhoneEvidence } from "./evidence.js";
import { installPhoneSensors } from "./phone-sensors.js";
import { installStills } from "./stills.js";
import { installClips } from "./clips.js";
import { finalizeForExamClose, installAssessments } from "./assessment.js";
import { installSupervision } from "./supervision.js";
import { installResults } from "./results.js";
import { installCoding, runnerFromEnv, type RunnerClient } from "./coding.js";
import { installAnswerSheets } from "./answer-sheets.js";
import { installPhonePairing } from "./phone-pairing.js";
import { installDesktop, managedFingerprint, readDesktop, requireDesktop, safeEqual } from "./desktop.js";
import { CANDIDATE_APP_PAGE } from "./candidate-page.js";
import { AttemptLimiter } from "./rate-limit.js";
import { credentialPrework, installCandidateLogin, SIGN_IN_PATH, signInGuard, signInStatus } from "./candidate-login.js";
import { installLiveDesk, LiveDesk } from "./live-desk.js";
import { installMedia } from "./media.js";
import { aiSummary, installTriage } from "./triage.js";
import { installPrivacy } from "./privacy.js";
import { installPrechecks } from "./prechecks.js";
import { installConsoleViews } from "./console-views.js";
import { installNetwork, networkSummary } from "./network.js";
import { installWorkerBaselines } from "./worker-baselines.js";
import { ping as pingPostgres, listSessionEvents } from "./db/persist.js";
import { examCreateSchema, parseBody, policySchema, SECURE_DEFAULT_POLICY } from "./validation.js";
import { QUEUE_MAX_WAIT_MS, routeKey, shedRetryAfterS, type Lane, type RunOptions } from "./db/checkpoint.js";
import { Keyring } from "./keyring.js";
import { requireConsent } from "./consent-gate.js";

const OPENAPI = {
  openapi: "3.1.0",
  info: { title: "Phone-Proctor Control API", version: "1.0.0" },
  servers: [{ url: "http://127.0.0.1:8080" }],
  paths: {
    "/api/v1/auth/login": { get: { summary: "Start OIDC" } },
    "/api/v1/auth/callback": { get: { summary: "OIDC callback" } },
    "/api/v1/auth/logout": { post: { summary: "Logout" } },
    "/api/v1/auth/step-up": { post: { summary: "OIDC step-up proof" } },
    "/api/v1/permissions": { get: { summary: "Staff permissions" } },
    "/api/v1/exams": { get: { summary: "List exams" }, post: { summary: "Create exam" } },
    "/api/v1/exams/{id}/open": { post: { summary: "Open exam" } },
    "/api/v1/exams/{id}/close": { post: { summary: "Close exam (exam_admin, recent step-up; force ends active sessions)" } },
    "/api/v1/exams/{id}/policy": { patch: { summary: "Update policy" } },
    "/api/v1/exams/{id}/roster": { post: { summary: "Import roster" } },
    "/api/v1/exams/{id}/staff": { get: { summary: "List exam staff assignments" }, post: { summary: "Assign staff" } },
    "/api/v1/exams/{id}/staff/{userId}": { delete: { summary: "Unassign staff (role query parameter)" } },
    "/api/v1/exams/{id}/readiness": { get: { summary: "Readiness summary" } },
    "/api/v1/exams/{id}/commands/bulk": { post: { summary: "Bulk commands" } },
    "/api/v1/enrollments/{id}/token": { post: { summary: "Issue enrollment token" } },
    "/api/v1/enroll": { post: { summary: "Redeem enrollment" } },
    "/api/v1/candidate/sign-in": { post: { summary: "Candidate signs in on the laptop with User ID and password (enrolls the laptop)" } },
    "/api/v1/desktop/{id}/candidate-handoff": { post: { summary: "Signed-in laptop gets a one-time handoff that authorises its exam page" } },
    "/api/v1/desktop/{id}/phone-pairing": { post: { summary: "Laptop gets a phone pairing code and QR deep link for its own session (rate-limited per session)" } },
    "/api/v1/desktop/{id}/phone": { get: { summary: "Laptop reads its phone's state: paired, connected, lost" } },
    "/api/v1/exams/{id}/candidate-credentials": { post: { summary: "Generate sign-in credentials for candidates without one (passwords shown once)" } },
    "/api/v1/exams/{id}/candidate-credentials/{enrollmentId}/reset": { post: { summary: "Reset one candidate's password (shown once) and clear a lockout" } },
    "/api/v1/sessions/{id}": { get: { summary: "Student drawer" } },
    "/api/v1/sessions/{id}/commands": { post: { summary: "Dispatch command" } },
    "/api/v1/sessions/{id}/claim": { post: { summary: "Claim lease" } },
    "/api/v1/sessions/{id}/handoff": { post: { summary: "Handoff lease" } },
    "/api/v1/sessions/{id}/pairing-token": { post: { summary: "Phone pairing token" } },
    "/api/v1/sessions/{id}/phone-pair": { post: { summary: "Redeem phone pairing" } },
    "/api/v1/sessions/{id}/phone-pair/revoke": { post: { summary: "Revoke phone pairing credential" } },
    "/api/v1/console/snapshot": { get: { summary: "Console snapshot" } },
    "/api/v1/console/deltas": { get: { summary: "Console deltas after stream_seq" } },
    "/api/v1/sessions/{id}/media/uploads": { post: { summary: "Constrained media upload" } },
    "/api/v1/media/{id}/verify": { post: { summary: "Verify uploaded object" } },
    "/api/v1/sessions/{id}/thumbnail": { get: { summary: "Short-lived thumbnail" } },
    "/api/v1/sessions/{id}/livekit": { post: { summary: "LiveKit token" } },
    "/api/v1/sessions/{id}/live/start": { post: { summary: "Start live publish" } },
    "/api/v1/sessions/{id}/live/stop": { post: { summary: "Stop live when last viewer leaves" } },
    "/api/v1/sessions/{id}/legal-hold": { post: { summary: "Freeze legal hold" } },
    "/api/v1/sessions/{id}/findings": { post: { summary: "Add finding" } },
    "/api/v1/findings/{id}/reviewers": { post: { summary: "Assign two reviewers (exam admin or lead on the exam; not yourself or the author)" } },
    "/api/v1/findings/{id}/appeal": { post: { summary: "Appeal finding (exam admin or lead on the exam; appeal reviewer is not yourself)" } },
    "/api/v1/findings/{id}/decision": { post: { summary: "Confirm or clear a provisional finding (assigned reviewers only, never the author)" } },
    "/api/v1/appeals/{id}/decision": { post: { summary: "Record an appeal outcome" } },
    "/api/v1/staff": { get: { summary: "List organization staff with a role" } },
    "/api/v1/sessions/{id}/phone-unpair": { post: { summary: "Phone ends its own pairing" } },
    "/api/v1/sessions/{id}/phone-network": { post: { summary: "Phone reports its hotspot (tethering, SSID, BSSID; stored hashed) for exams that require it" } },
    "/api/v1/sessions/{id}/phone-sensors": { post: { summary: "Phone sends sensor telemetry (lockdown mode: per-second features in sequenced batches)" } },
    "/api/v1/sessions/{id}/checks": { get: { summary: "Pre-exam checks (phone credential)" } },
    "/api/v1/sessions/{id}/checks/{step}/start": { post: { summary: "Phone starts a pre-exam check step" } },
    "/api/v1/sessions/{id}/checks/{step}/complete": { post: { summary: "Phone completes a pre-exam check step" } },
    "/api/v1/sessions/{id}/checks/{step}/cancel": { post: { summary: "Phone abandons an open pre-exam check window (back to pending, same attempt)" } },
    "/api/v1/desktop/{id}/checks": { get: { summary: "Pre-exam checks (laptop credential)" } },
    "/api/v1/desktop/{id}/checks/{step}/start": { post: { summary: "Laptop starts a pre-exam check step" } },
    "/api/v1/desktop/{id}/checks/{step}/complete": { post: { summary: "Laptop completes a pre-exam check step" } },
    "/api/v1/desktop/{id}/checks/{step}/cancel": { post: { summary: "Laptop abandons an open pre-exam check window (back to pending, same attempt)" } },
    "/api/v1/exams/{id}/checks": { get: { summary: "Pre-exam checks per session, needing review first" } },
    "/api/v1/sessions/{id}/checks/{step}/approve": { post: { summary: "Staff approve a pre-exam check step" } },
    "/api/v1/sessions/{id}/checks/{step}/redo": { post: { summary: "Staff ask for a pre-exam check step to be redone" } },
    "/api/v1/exams/{id}/worker-credentials": { get: { summary: "Live AI worker credentials (exam.end or platform.ops, recent step-up)" } },
    "/api/v1/exams/{id}/worker-credentials/revoke": { post: { summary: "Revoke a worker credential chain, or all of the exam's (audited)" } },
    "/api/v1/exams/{id}/worker/check-results": { post: { summary: "AI worker verdict on a pre-exam check" } },
    "/api/v1/exams/{id}/worker/stills": { post: { summary: "AI worker sends the frame that triggered a finding (JPEG ≤ 300 KB, stored encrypted, rate-limited per session)" } },
    "/api/v1/media/{id}/clip": { get: { summary: "Play an evidence clip (Range supported; live-view staff while the exam is open, media.read after; audited)" } },
    "/api/v1/sessions/{id}/evidence": { get: { summary: "Flag stills, flag clips and recorded pre-exam checks of one session" } },
    "/api/v1/exams/{id}/worker/baselines": { get: { summary: "AI worker reads a session's baselines after a restart (audited)" },
      put: { summary: "AI worker stores a baseline derived from pre-exam checks (encrypted at rest)" } },
    "/api/v1/console/exams": { get: { summary: "Exams list for the console: candidate counts, flags waiting and exam-wide alarms per exam" } },
    "/api/v1/exams/{id}/workspace": { get: { summary: "Exam workspace header: status, tab counts, the caller's permissions on the exam and setup progress" } },
    "/api/v1/exams/{id}/candidates": { get: { summary: "Candidates tab: one row per enrolled candidate (status, phone, checks, flags), filtered and paged" } },
    "/api/v1/exams/{id}/queue": { get: { summary: "Invigilator triage queue, with each item's findings and the AI worker's status" } },
    "/api/v1/candidate/signal": { post: { summary: "Exam-page signal (hidden, visible, fullscreen_left, fullscreen_entered, focus_lost, focus_returned, clipboard_blocked, state, focus_brief; optional occurred_at and sent_at)" } },
    "/api/v1/candidate/open": { post: { summary: "Open a question (Next question): a checkpointed write recording the furthest question reached" } },
    "/api/v1/sessions/{id}/exam-clock": { post: { summary: "Staff decision on a candidate's exam clock: approve or deny unconfirmed offline or interrupted time, release a gate" } },
    "/api/v1/exams/{id}/results": { get: { summary: "Results per candidate (results.mark)" } },
    "/api/v1/exams/{id}/results.csv": { get: { summary: "Export results as CSV (results.export)" } },
    "/api/v1/exams/{id}/results/{enrollmentId}": { get: { summary: "One candidate's answers and marks (results.mark)" } },
    "/api/v1/exams/{id}/results/{enrollmentId}/marks/{questionIndex}": { put: { summary: "Mark a written answer (results.mark, optimistic version)" } },
    "/api/v1/exams/{id}/results/release": { post: { summary: "Release marked results (results.release, recent step-up)" } },
    "/api/v1/exams/{id}/results/grade": { post: { summary: "Run hidden tests and hidden SQL variants on submitted answers (results.mark)" } },
    "/api/v1/exams/{id}/results/similarity": { post: { summary: "Code similarity across candidates: review items, never a verdict (results.mark)" } },
    "/api/v1/exams/{id}/results/{enrollmentId}/runs": { get: { summary: "A candidate's code runs and terminal sessions (results.mark)" } },
    "/api/v1/exams/{id}/results/{enrollmentId}/sheets/{assetId}": { get: { summary: "A handwritten answer-sheet photo for marking (results.mark, audited)" } },
    "/api/v1/candidate/section": { post: { summary: "Move to another section (v2 papers)" } },
    "/api/v1/candidate/run": { post: { summary: "Run code or SQL on the visible samples (limited per attempt)" } },
    "/api/v1/candidate/terminal": { post: { summary: "One-time ticket for the coding terminal WebSocket" } },
    "/api/v1/sessions/{id}/answer-sheets": { get: { summary: "Handwritten questions the phone may photograph" }, post: { summary: "Phone uploads an answer-sheet photo" } },
    "/api/v1/exams/{id}/results/{enrollmentId}/reopen": { post: { summary: "Reopen a released result with a reason (results.release, recent step-up)" } },
    "/api/v1/models/{alias}": { put: { summary: "Model registry alias rollback" } },
    "/api/v1/media/inventory": { get: { summary: "Reconcile media inventory" } },
    "/api/v1/health/aggregate": { get: { summary: "Health aggregator" } },
    "/api/v1/platform/view": { get: { summary: "Tenant-blind platform view" } },
    "/health/live": { get: { summary: "Liveness" } },
    "/health/ready": { get: { summary: "Readiness" } },
    "/metrics": { get: { summary: "Prometheus metrics" } },
  },
};

declare global {
  namespace Express {
    interface Request {
      staff?: StaffContext;
      requestId?: string;
      rawSession?: string;
    }
  }
}

export interface AppOptions {
  /**
   * Durable write path for routes that perform network I/O before changing state. They are not admitted
   * by the queue middleware, so they name their own lane and queue wait (#137 F3).
   */
  mutate?: <T>(work: () => T | Promise<T>, lane?: Lane, options?: RunOptions) => Promise<T>;
  /** Consistent read of the in-memory state (never waits behind queued writes; see DurableStore.read). */
  inspect?: <T>(work: () => T) => Promise<T>;
  /** The code runner (coding.ts); null disables runs; undefined reads RUNNER_URL / RUNNER_SECRET. */
  runner?: RunnerClient | null;
  /** Set when the caller already mounted this guard before queue admission (see createAttemptGuard). */
  attemptGuard?: RequestHandler;
}

/**
 * Failed-attempt limits for credential routes. Only 4xx outcomes count, so a busy campus NAT
 * sharing one address is not locked out by its own successful sign-ins. A per-target bucket
 * (session or enrollment) limits guessing against one candidate without letting one client
 * lock out a whole exam, and a separate per-address cap bounds OIDC sign-in starts.
 *
 * Mount it before the write-queue admission gate: a refused request then never takes a
 * queue slot, and admission denials (unknown or used tokens) count as failures. Paths are
 * classified the way Express routes them, so aliases such as `/api/v1/enroll/` count too.
 */
export function createAttemptGuard(store: Store): RequestHandler {
  const failures = new AttemptLimiter();
  const PER_ADDRESS_FAILURES = 100, PER_TARGET_FAILURES = 10, PER_ADDRESS_LOGIN_STARTS = 60;
  // Candidate sign-in (candidate-login.ts) verifies the password here, before the write queue, and is
  // limited per User ID only: a whole room signs in from one address, so no per-address limit applies.
  const signIn = signInGuard(store);
  const prework = credentialPrework(store);
  return (req, res, next) => {
    const path = routeKey(req.path);
    if (path === SIGN_IN_PATH) return req.method === "POST" ? signIn(req, res, next) : next();
    if (req.method === "POST" && path.includes("/candidate-credentials")) return prework(req, res, next);
    const staffAuth = path.startsWith("/api/v1/auth/") && path !== "/api/v1/auth/config";
    const phonePair = /^\/api\/v1\/sessions\/[^/]+\/phone-pair$/.test(path);
    const deviceAuth = path === "/api/v1/enroll" || path === "/api/v1/candidate/join" || phonePair;
    if (!staffAuth && !deviceAuth) return next();
    const route = staffAuth ? "staff" : phonePair ? "phone" : path === "/api/v1/enroll" ? "enroll" : "join";
    const address = req.ip || req.socket.remoteAddress || "unknown";
    const addressKey = `ip:${address}:${route}`;
    let targetKey: string | undefined;
    if (phonePair) targetKey = `target:phone:${path.split("/")[4]}`;
    else if (route === "join") {
      const desktop = readDesktop(store, req.get("X-Exam-Desktop"));
      if (desktop) targetKey = `target:join:${desktop.session.id}`;
    } else if (route === "enroll") {
      const enrollmentId = store.tokenEnrollment(req.body?.token);
      if (enrollmentId) targetKey = `target:enroll:${enrollmentId}`;
    }
    const startKey = req.method === "GET" && path === "/api/v1/auth/login" ? `start:${address}` : undefined;
    if (failures.blocked(addressKey, PER_ADDRESS_FAILURES) || (targetKey && failures.blocked(targetKey, PER_TARGET_FAILURES)) ||
        (startKey && failures.blocked(startKey, PER_ADDRESS_LOGIN_STARTS))) {
      // Answered here (not via next(err)) so it works ahead of any app's error handler.
      res.status(429).json({ code: "QUOTA", error: "Too many attempts. Wait a minute and try again." });
      return;
    }
    if (startKey) failures.hit(startKey);
    res.once("finish", () => {
      const failed = res.statusCode >= 400 && res.statusCode < 500 && res.statusCode !== 429;
      if (!failed) {
        if (targetKey && res.statusCode < 400) failures.reset(targetKey);
        return;
      }
      failures.hit(addressKey);
      if (targetKey) failures.hit(targetKey);
    });
    next();
  };
}

/**
 * connect-src for the console: the API itself plus, when live media is configured, the LiveKit
 * server's signalling WebSocket and its HTTP(S) twin (the client's connection diagnostics).
 */
export function mediaConnectSources(cfg: Pick<AppConfig, "LIVEKIT_URL" | "LIVEKIT_API_KEY" | "LIVEKIT_API_SECRET">) {
  if (!mediaEnabled(cfg)) return "'self'";
  try {
    const url = new URL(cfg.LIVEKIT_URL!.trim());
    const http = `${url.protocol === "wss:" ? "https:" : "http:"}//${url.host}`;
    return `'self' ${url.protocol}//${url.host} ${http}`;
  } catch { return "'self'"; }
}

export function createApp(cfg: AppConfig, store: Store, live = new LiveDesk(store), opts: AppOptions = {}): Express {
  const log = createLogger("api", cfg.LOG_LEVEL);
  const mutate = opts.mutate || (async <T>(work: () => T | Promise<T>, _lane?: Lane, _options?: RunOptions) => work());
  // Per-purpose keys from SESSION_SECRET and the optional dedicated keys (see keyring.ts).
  store.keyring = Keyring.fromEnv(cfg as unknown as Parameters<typeof Keyring.fromEnv>[0]);
  const app = express();
  // Exact route matching (#116): before the first route or middleware creates the router.
  // `/API/v1/...` or `/api/v1/x/` never reaches a handler, so a path the exam-scope check
  // below does not recognise cannot reach one either.
  app.set("case sensitive routing", true);
  app.set("strict routing", true);
  const oidc = new OidcLogin(cfg, store);
  const developmentLogin = !cfg.production && cfg.DEV_LOGIN_ENABLED === "true";
  const proxyHeaders = ["forwarded", "x-forwarded-for", "x-forwarded-host", "x-forwarded-proto", "x-real-ip", "via"];
  function directLoopback(req: Request) {
    let host = "";
    try { host = new URL("http://" + (req.headers.host || "")).hostname; } catch { return false; }
    return isLoopbackHost(req.socket.remoteAddress || "") && isLoopbackHost(host) && !proxyHeaders.some((name) => req.headers[name] !== undefined);
  }
  function localDevelopmentRequest(req: Request) {
    if (cfg.NODE_ENV !== "development" || !directLoopback(req)) return false;
    const origin = req.headers.origin;
    if (!origin) return true;
    try { return isLoopbackHost(new URL(origin).hostname); } catch { return false; }
  }
  app.disable("x-powered-by");
  // Papers carry embedded images (up to 8 MB in all); answer-sheet photos are up to 1.5 MB. Everything else: 512 KB.
  const bigBodies: [RegExp, string][] = [[/^\/api\/v1\/exams\/[^/]+\/assessment$/, "8mb"], [/^\/api\/v1\/sessions\/[^/]+\/answer-sheets$/, "2mb"]];
  const parsers = new Map(["512kb", ...bigBodies.map(([, limit]) => limit)].map((limit) => [limit, express.json({ limit })]));
  app.use((req, res, next) => parsers.get(bigBodies.find(([re]) => re.test(req.path))?.[1] ?? "512kb")!(req, res, next));
  app.use((req, _res, next) => {
    if (["POST", "PUT", "PATCH", "DELETE"].includes(req.method) && req.body === undefined) req.body = {};
    next();
  });
  app.use(cookieParser());
  const csp = `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src ${mediaConnectSources(cfg)}; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'`;
  app.use((req, res, next) => {
    req.requestId = requestId();
    res.setHeader("x-request-id", req.requestId);
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "same-origin");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Content-Security-Policy", csp);
    res.setHeader("Cache-Control", "no-store");
    const origin = req.headers.origin;
    if (origin && !cfg.origins.includes(origin)) {
      if (req.headers.upgrade === "websocket" || req.path.startsWith("/api") || req.path.startsWith("/console")) {
        return res.status(403).json({ code: "CSRF_DENIED", error: "origin" });
      }
    }
    if (origin && cfg.origins.includes(origin)) {
      res.setHeader("Access-Control-Allow-Origin", origin);
      res.setHeader("Access-Control-Allow-Credentials", "true");
      res.setHeader("Vary", "Origin");
      res.setHeader("Access-Control-Allow-Headers", "Content-Type, X-CSRF-Token, X-Candidate-CSRF, Authorization, X-Device-Credential-Id, Idempotency-Key, If-Match");
      res.setHeader("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS");
    }
    if (req.method === "OPTIONS") return res.sendStatus(204);
    next();
  });

  app.set("trust proxy", cfg.trustProxy);
  // The runtime mounts the guard ahead of the write-queue admission gate; standalone apps install their own.
  if (!opts.attemptGuard) app.use(createAttemptGuard(store));
  app.use((req, _res, next) => {
    log.info({ requestId: req.requestId, method: req.method, path: req.path }, "request");
    next();
  });

  const insecureLegacy = ["/api/exams", "/exam"];
  app.use((req, res, next) => {
    if (cfg.production && insecureLegacy.some((p) => req.path === p || req.path.startsWith(p + "/"))) {
      return res.status(404).json({ code: "NOT_FOUND" });
    }
    next();
  });

  function staffFrom(req: Request): StaffContext {
    const raw = req.cookies?.pp_session;
    if (!raw) throw new ApiError("AUTH_DENIED", "authentication required", 401);
    const ctx = store.lookupStaff(raw);
    if (!ctx) throw new ApiError("AUTH_DENIED", "authentication required", 401);
    req.rawSession = raw;
    if (["POST", "PUT", "PATCH", "DELETE"].includes(req.method)) {
      const csrf = req.headers["x-csrf-token"];
      if (typeof csrf !== "string" || !ctx.csrf || !safeEqual(csrf, ctx.csrf)) throw new ApiError("CSRF_DENIED", "csrf", 403);
    }
    return ctx;
  }

  app.get("/health/live", (_req, res) => res.json({ status: "live", service: "api" }));
  app.get("/health/ready", async (_req, res) => {
    const database = await pingPostgres();
    const ready = !cfg.DATABASE_URL || database === "ok";
    res.status(ready ? 200 : 503).json({ status: ready ? "ready" : "unavailable", service: "api", checks: store.health() });
  });
  app.get("/api/v1/openapi.json", (_req, res) => res.json(OPENAPI));

  // idpOrigin lets the console check that an RP-initiated logout_url points at the identity provider.
  const idpOrigin = (() => { try { return cfg.oidcEnabled ? new URL(cfg.OIDC_ISSUER).origin : undefined; } catch { return undefined; } })();
  app.get("/api/v1/auth/config", (req, res) => res.json({ developmentLogin: developmentLogin && localDevelopmentRequest(req), oidcEnabled: cfg.oidcEnabled,
    ...(idpOrigin ? { idpOrigin } : {}) }));

  app.get("/api/v1/auth/login", async (req, res, next) => {
    try {
      if (!cfg.oidcEnabled) throw new ApiError("UNAVAILABLE", "Institution sign-in is not configured.", 503);
      if (req.query.step_up === "true") staffFrom(req);
      const tx = await oidc.begin(req.query.step_up === "true" ? req.rawSession : undefined, req.query.return_to);
      res.cookie("pp_oidc", tx.binding, { httpOnly: true, sameSite: "lax", secure: cfg.production, maxAge: 300_000, path: "/api/v1/auth" });
      res.json({ url: tx.url, state: tx.state });
    } catch (err) { next(err instanceof ApiError ? err : new ApiError("UNAVAILABLE", "identity provider unavailable", 503)); }
  });

  app.get("/api/v1/auth/callback", async (req, res, next) => {
    try {
      const callback = new URL(cfg.OIDC_REDIRECT_URL);
      callback.search = new URL(req.originalUrl, "http://local").search;
      // The identity provider exchange runs outside the serialized write queue.
      const verified = await oidc.verify(callback, req.cookies?.pp_oidc);
      const result = await mutate(() => {
        const outcome = oidc.finish(verified, req.cookies?.pp_session);
        if (!outcome.stepUp && req.cookies?.pp_session) store.logout(req.cookies.pp_session);
        return outcome;
      }).catch((err) => { throw shedError(err) ?? err; });
      res.clearCookie("pp_oidc", { path: "/api/v1/auth", secure: cfg.production, sameSite: "lax" });
      if (!result.stepUp) {
        res.cookie("pp_session", result.session.raw, { httpOnly: true, sameSite: "lax", secure: cfg.production, maxAge: 8 * 3600_000, path: "/" });
      }
      res.redirect(303, result.stepUp ? "/exams" : result.destination);
    } catch (err) { next(err instanceof ApiError ? err : new ApiError("AUTH_DENIED", "identity verification failed", 401)); }
  });

  // Development login is never available in production (config refuses to start). Otherwise a caller
  // must present DEV_LOGIN_SECRET in x-dev-login-secret, or (NODE_ENV=development only) talk to the
  // API directly on loopback: loopback socket, loopback Host and Origin, and no proxy headers.
  app.post("/api/v1/auth/dev-login", (req, res) => {
    const presented = req.get("x-dev-login-secret");
    const allowed = developmentLogin && (presented !== undefined
      ? !!cfg.DEV_LOGIN_SECRET && safeEqual(presented, cfg.DEV_LOGIN_SECRET)
      : localDevelopmentRequest(req));
    if (!allowed) throw new ApiError("AUTH_DENIED", "authentication failed", 401);
    const { orgId, userId } = store.seedDev();
    const sess = store.createStaffSession(orgId, userId);
    res.cookie("pp_session", sess.raw, { httpOnly: true, sameSite: "lax", secure: false });
    res.json({ ok: true, csrf: sess.csrf, org_id: orgId });
  });

  app.post("/api/v1/auth/logout", async (req, res, next) => {
    try {
      // Self-managed (db/checkpoint.ts SELF_MANAGED, #135): revoke server-side first, in a short write
      // of its own; the cookie is only a handle to the revoked row. The provider's logout URL is
      // worked out after it, outside the write queue, so a slow identity provider holds no write.
      // Not admitted by the queue middleware: the caller is checked first, so an anonymous request takes
      // no write slot (#137 F3), and again inside the write (the session may have ended meanwhile).
      staffFrom(req);
      await mutate(() => {
        staffFrom(req);
        store.logout(req.rawSession!);
      }, "normal", { maxWaitMs: QUEUE_MAX_WAIT_MS }).catch((err) => { throw shedError(err) ?? err; });
      res.clearCookie("pp_session", { path: "/", httpOnly: true, sameSite: "lax", secure: cfg.production });
      // RP-initiated logout: the console may send the browser here to end the provider session too.
      const logoutUrl = await oidc.logoutUrl();
      res.json({ ok: true, ...(logoutUrl ? { logout_url: logoutUrl } : {}) });
    } catch (err) { next(err); }
  });

  app.post("/api/v1/auth/step-up", async (req, res, next) => {
    try {
      staffFrom(req);
      if (developmentLogin) {
        await mutate(() => store.markStepUp(req.rawSession!)).catch((err) => { throw shedError(err) ?? err; });
        return res.json({ ok: true, acr: "development-only" });
      }
      if (!cfg.oidcEnabled) throw new ApiError("UNAVAILABLE", "Institution sign-in is not configured.", 503);
      const tx = await oidc.begin(req.rawSession);
      res.cookie("pp_oidc", tx.binding, { httpOnly: true, sameSite: "lax", secure: cfg.production, maxAge: 300_000, path: "/api/v1/auth" });
      res.json({ url: tx.url });
    } catch (err) { next(err instanceof ApiError ? err : new ApiError("UNAVAILABLE", "identity provider unavailable", 503)); }
  });

  // Exam scope for every staff route that names a resource in its path (or exam_id on console reads).
  // exam_admin sees every exam in the organisation; other roles only exams they are assigned to.
  // Handlers still authenticate, check CSRF and permissions; this resolves the owning exam only.
  // Matched case-insensitively as a second line of defence; the routes themselves are exact.
  const scopedResource = /^\/api\/v1\/(exams|sessions|enrollments|findings|appeals|commands|media)\/([^/]+)/i;
  const deviceRoute = /^\/api\/v1\/sessions\/[^/]+\/(?:phone-(?:pair|unpair|status|snapshots|sensors)|media\/uploads|answer-sheets)$/i;
  function owningExam(kind: string, id: string): string | undefined {
    const sessionExam = (sessionId?: string) => sessionId ? store.sessions.get(sessionId)?.examId : undefined;
    const findingExam = (findingId?: string) => findingId ? sessionExam(store.findings.get(findingId)?.sessionId) : undefined;
    switch (kind) {
      case "exams": return store.exams.has(id) ? id : undefined;
      case "sessions": return sessionExam(id);
      case "enrollments": return store.enrollments.get(id)?.examId;
      case "findings": return findingExam(id);
      case "appeals": return findingExam(store.appeals.get(id)?.findingId);
      case "commands": return sessionExam(store.commands.get(id)?.sessionId);
      case "media": return sessionExam(store.media.get(id)?.sessionId);
    }
    return undefined;
  }
  app.use((req, _res, next) => {
    const raw = req.cookies?.pp_session;
    if (typeof raw !== "string" || !/^\/api\/v1\//i.test(req.path) || deviceRoute.test(req.path)) return next();
    let examId: string | undefined;
    const match = scopedResource.exec(req.path);
    if (match) {
      try { examId = owningExam(match[1].toLowerCase(), decodeURIComponent(match[2])); } catch { return next(); }
    } else if (/^\/api\/v1\/console\//i.test(req.path) && typeof req.query.exam_id === "string") examId = req.query.exam_id;
    if (!examId) return next();
    const ctx = store.lookupStaff(raw);
    if (!ctx) return next();
    try { store.assertExamScope(ctx, examId); next(); } catch (error) { next(error); }
  });

  installDesktop(app, store, cfg);
  installPhonePairing(app, store, cfg);
  installCandidateLogin(app, store, cfg, staffFrom);
  const covered = (id: string) => !cfg.production || live.hasCoverage(id);
  // After an attempt starts, a coverage gap only stops the clock once its grace runs out (supervision.ts).
  installSupervision(store, covered);
  const candidateRoutes = installAssessments(app, store, cfg, staffFrom, covered);
  // Code and SQL runs, terminals, hidden-test grading and similarity (coding.ts); the runtime routes terminal upgrades here.
  app.locals.terminalUpgrade = installCoding(app, store, cfg, staffFrom, candidateRoutes,
    { runner: opts.runner === undefined ? runnerFromEnv() : opts.runner ?? undefined, mutate }).upgrade;
  installResults(app, store, staffFrom);
  installLiveDesk(app, store, live, staffFrom);
  installMedia(app, store, cfg, staffFrom, { staffMedia: (identity, examId, joined) => live.staffMedia(identity, examId, joined) });
  installTriage(app, store, cfg, staffFrom);
  installPrivacy(app, store, cfg, staffFrom, { mutate, inspect: opts.inspect });
  installPrechecks(app, store, cfg, staffFrom);
  installConsoleViews(app, store, staffFrom);
  installWorkerBaselines(app, store);
  installStills(app, store, cfg);
  installClips(app, store, cfg, staffFrom, () => evidenceServices(cfg, store));

  // All remaining API routes default to staff authentication.
  app.use("/api", (req, _res, next) => {
    try {
      const publicTokenRoute = (req.method === "POST" && (req.path === "/v1/enroll" || /^\/v1\/sessions\/[^/]+\/phone-(?:pair|unpair)$/.test(req.path)));
      const deviceUpload = req.method === "POST" && /^\/v1\/sessions\/[^/]+\/(?:media\/uploads|phone-snapshots|phone-network|phone-sensors|answer-sheets)$/.test(req.path);
      const phoneStatus = req.method === "GET" && /^\/v1\/sessions\/[^/]+\/(?:phone-status|answer-sheets)$/.test(req.path);
      if (!publicTokenRoute && !deviceUpload && !phoneStatus) req.staff = staffFrom(req);
      // GET /v1/findings uses an opaque keyset cursor and checks it (and its limit) itself.
      const keyset = req.method === "GET" && req.path === "/v1/findings";
      for (const key of keyset ? ["after_seq"] : ["cursor", "after_seq", "limit"]) {
        if (req.query[key] !== undefined && (typeof req.query[key] !== "string" || !/^\d+$/.test(req.query[key] as string) || !Number.isSafeInteger(Number(req.query[key])) || (key === "limit" && (Number(req.query[key]) < 1 || Number(req.query[key]) > 500)))) throw new ApiError("VALIDATION", `invalid ${key}`, 400);
      }
      next();
    } catch (err) { next(err); }
  });

  installPhoneEvidence(app, cfg, store);
  // The phone reports its hotspot (network.ts); a development server accepts a development laptop's lock bypass.
  store.networkDevelopment = !cfg.production;
  installNetwork(app, store);
  installPhoneSensors(app, store);
  installAnswerSheets(app, store, cfg);

  function examFrom(req: Request, id: string, permission = "exam.read") {
    const ctx = req.staff || staffFrom(req);
    store.require(ctx, permission);
    const exam = store.exams.get(id);
    if (!exam) throw new ApiError("NOT_FOUND", "not found", 404);
    store.assertOrg(ctx, exam.orgId);
    // The roles assigned on this exam, not the organisation roles, decide (#116).
    store.requireOnExam(ctx, permission, exam.id);
    return exam;
  }

  function sessionFrom(req: Request, id: string, permission = "session.read") {
    const ctx = req.staff || staffFrom(req);
    store.require(ctx, permission);
    const session = store.sessions.get(id);
    if (!session) throw new ApiError("NOT_FOUND", "not found", 404);
    store.assertOrg(ctx, session.orgId);
    store.requireOnExam(ctx, permission, session.examId);
    return session;
  }

  /** Whether a session-linked row (finding, appeal, command) is in the caller's exams with `permission` there. */
  function sessionInScope(ctx: StaffContext, sessionId: string | undefined, permission: string) {
    const session = sessionId ? store.sessions.get(sessionId) : undefined;
    return !!session && store.hasExamScope(ctx, session.examId) && store.examContext(ctx, session.examId).permissions.has(permission);
  }

  function requireLiveProctor(type: unknown, sessionIds: string[]) {
    if (!cfg.production || !["EXAM_START", "START", "EXAM_RESUME", "RESUME", "RECOVER"].includes(String(type))) return;
    for (const id of sessionIds) {
      const session = store.sessions.get(id);
      if (session && store.assessments.has(session.examId) && !live.hasCoverage(id)) {
        throw new ApiError("CONFLICT", "Start live viewing for the selected candidates before starting or resuming their assessments.", 409);
      }
    }
  }

  app.get("/api/v1/me", (req, res) => {
    const ctx = staffFrom(req);
    res.json({ user_id: ctx.userId, org_id: ctx.orgId, roles: ctx.roles, permissions: [...ctx.permissions], csrf: ctx.csrf });
  });

  app.get("/api/v1/permissions", (req, res) => {
    const ctx = staffFrom(req);
    res.json({ permissions: [...ctx.permissions], roles: ctx.roles });
  });

  app.post("/api/v1/exams", (req, res) => {
    const ctx = staffFrom(req);
    store.require(ctx, "exam.write");
    const body = parseBody(examCreateSchema, req.body, "exam");
    const exam = store.createExam(ctx, body.code, body.title, body.policy || { ...SECURE_DEFAULT_POLICY });
    // A non-admin creator (lead invigilator) is assigned to the exam so it stays within their scope.
    if (!ctx.roles.includes("exam_admin")) {
      const role = ctx.roles.find((r) => r === "lead_invigilator") || ctx.roles[0];
      store.staffAssignments.push({ examId: exam.id, userId: ctx.userId, role });
    }
    res.status(201).json(exam);
  });

  app.get("/api/v1/exams", (req, res) => {
    const ctx = staffFrom(req);
    store.require(ctx, "exam.read");
    const cursor = Number(req.query.cursor || 0);
    const items = [...store.exams.values()].filter((e) => e.orgId === ctx.orgId && store.hasExamScope(ctx, e.id)).slice(cursor, cursor + 50);
    res.json({ items, next_cursor: cursor + items.length });
  });

  app.get("/api/v1/exams/:id", (req, res) => {
    const ctx = staffFrom(req);
    store.require(ctx, "exam.read");
    const exam = store.exams.get(req.params.id);
    if (!exam) throw new ApiError("NOT_FOUND", "not found", 404);
    store.assertOrg(ctx, exam.orgId);
    store.requireOnExam(ctx, "exam.read", exam.id);
    res.json({ ...exam, policy: [...store.policies.values()].find((p) => p.examId === exam.id),
      start_requires_live_viewing: cfg.production && store.assessments.has(exam.id),
      // Lets Exam setup warn before opening an exam without a question paper (#120); no paper content.
      has_question_paper: store.assessments.has(exam.id),
      media_transport: store.capturePolicy(exam.id).livekit ? "livekit" : "preview", media_available: mediaEnabled(cfg) });
  });

  app.get("/api/v1/exams/:id/enrollments", (req, res) => {
    const exam = examFrom(req, req.params.id);
    // Explicit fields (#142). The guardian consent reference (often a parent's name and ID) is shown
    // only to roles that record or manage it; everyone else sees whether one is recorded, as on the
    // consents route.
    const scoped = store.examContext(req.staff || staffFrom(req), exam.id).permissions;
    const guardian = scoped.has("roster.import") || scoped.has("privacy.manage");
    res.json({ items: [...store.enrollments.values()].filter((e) => e.examId === exam.id).map((e) => ({
      id: e.id, examId: e.examId, studentExternalId: e.studentExternalId, displayName: e.displayName, minor: !!e.minor,
      guardian_consent_recorded: !!e.guardianConsentRef, erasedAt: e.erasedAt ?? null,
      // Roster managers (who issue and reset them) see whether a sign-in credential exists and any lockout; never the password.
      ...(scoped.has("roster.import") ? { sign_in: signInStatus(store, e) } : {}),
      ...(guardian && e.guardianConsentRef ? { guardianConsentRef: e.guardianConsentRef, guardianConsentAt: e.guardianConsentAt ?? null } : {}),
    })) });
  });

  app.post("/api/v1/exams/:id/open", (req, res) => {
    const exam = examFrom(req, req.params.id, "exam.write");
    const policy = store.capturePolicy(exam.id);
    if (store.assessments.has(exam.id) && !policy.camera) {
      throw new ApiError("CONFLICT", "Enable camera observation before opening this assessment.", 409);
    }
    if (cfg.production && policy.phoneEvidence && !process.env.EVIDENCE_DIR) {
      throw new ApiError("UNAVAILABLE", "Private phone evidence storage must be configured before opening enrollment.", 503);
    }
    res.json(store.openExam(req.staff!, exam.id));
  });

  app.post("/api/v1/exams/:id/close", (req, res) => {
    const exam = examFrom(req, req.params.id, "exam.end");
    if (req.body.force !== undefined && typeof req.body.force !== "boolean") throw new ApiError("VALIDATION", "force must be true or false", 400);
    const closed = store.closeExam(req.staff!, exam.id, req.body.force === true);
    // Same transaction: every started attempt has its receipt before the close is reported.
    const receipts = finalizeForExamClose(store, exam.id);
    res.json({ ...closed, finalized_attempts: receipts.length });
  });

  app.patch("/api/v1/exams/:id/policy", (req, res) => {
    const exam = examFrom(req, req.params.id, "exam.write");
    if (exam.status === "DRAFT") {
      const version = req.headers["if-match"];
      if (typeof version !== "string") throw new ApiError("PRECONDITION_REQUIRED", "policy version is required", 428);
      const policy = [...store.policies.values()].find((p) => p.examId === exam.id);
      if (!policy || version.replace(/^"|"$/g, "") !== String(policy.version)) throw new ApiError("CONFLICT", "policy has changed; reload before saving", 409);
    }
    res.json(store.updatePolicy(staffFrom(req), req.params.id, parseBody(policySchema, req.body, "policy")));
  });

  app.post("/api/v1/exams/:id/roster", (req, res) => {
    examFrom(req, req.params.id, "roster.import");
    const rows = Array.isArray(req.body.rows) ? req.body.rows : [];
    res.json({ results: store.importRoster(staffFrom(req), req.params.id, rows) });
  });

  app.post("/api/v1/enrollments/:id/token", (req, res) => {
    res.json(store.issueToken(staffFrom(req), req.params.id));
  });

  app.post("/api/v1/enroll", (req, res) => {
    const fingerprint = managedFingerprint(cfg, req);
    const credentials = store.redeemEnrollment(req.body.token, req.body.fingerprint || "fp", req.body.kind || "laptop");
    if (fingerprint) store.devices.get(credentials.device_credential_id)!.managedFingerprint = fingerprint;
    res.json(credentials);
  });

  app.post("/api/v1/sessions/:id/pairing-token", (req, res) => {
    const session = sessionFrom(req, req.params.id, "session.command");
    const policy = store.capturePolicy(session.examId);
    if (store.exams.get(session.examId)?.status === "CLOSED") throw new ApiError("CONFLICT", "This exam is closed.", 409);
    if (!policy.open || !policy.camera || !policy.phoneEvidence) throw new ApiError("CONFLICT", "phone evidence is disabled by the exam policy", 409);
    res.json(store.issuePairingToken(req.staff!, req.params.id));
  });

  app.post("/api/v1/sessions/:id/phone-pair", (req, res) => {
    res.json(store.redeemPhonePairing(req.params.id, req.body.token));
  });

  app.post("/api/v1/sessions/:id/phone-pair/revoke", (req, res) => {
    sessionFrom(req, req.params.id, "session.command");
    res.json(store.revokePhonePairing(staffFrom(req), req.params.id, req.body.device_credential_id));
  });

  app.get("/api/v1/exams/:id/readiness", (req, res) => {
    examFrom(req, req.params.id);
    const ctx = staffFrom(req);
    store.require(ctx, "exam.read");
    res.json({ exam_id: req.params.id, readiness: store.readiness(req.params.id), causes: [] });
  });

  app.get("/api/v1/exams/:id/sessions", (req, res) => {
    examFrom(req, req.params.id, "session.read");
    const ctx = staffFrom(req);
    store.require(ctx, "session.read");
    const cursor = Number(req.query.cursor || 0);
    const limit = Math.min(Number(req.query.limit || 200), 500);
    const snap = store.snapshot(req.params.id, { cursor, limit });
    res.json({ items: snap.sessions, next_cursor: snap.next_cursor, total: snap.total });
  });

  app.get("/api/v1/sessions/:id/events", async (req, res, next) => {
    try {
      const ctx = staffFrom(req);
      store.require(ctx, "session.read");
      const s = store.sessions.get(req.params.id);
      if (!s) throw new ApiError("NOT_FOUND", "not found", 404);
      store.assertOrg(ctx, s.orgId);
      store.requireOnExam(ctx, "session.read", s.examId);
      const cursor = Number(req.query.cursor || 0);
      // Memory keeps a recent window only; PostgreSQL holds the full history.
      const items = (process.env.DATABASE_URL ? await listSessionEvents(s.orgId, s.id, cursor, 100) : undefined)
        ?? store.recentEvents(s.id, Number.MAX_SAFE_INTEGER).slice(cursor, cursor + 100);
      res.json({ items, next_cursor: cursor + items.length });
    } catch (error) { next(error instanceof ApiError ? error : new ApiError("UNAVAILABLE", "event history is unavailable", 503)); }
  });

  app.get("/api/v1/commands/:id", (req, res) => {
    const ctx = staffFrom(req);
    store.require(ctx, "session.read");
    const cmd = store.commands.get(req.params.id);
    if (!cmd) throw new ApiError("NOT_FOUND", "not found", 404);
    store.assertOrg(ctx, cmd.orgId);
    if (!sessionInScope(ctx, cmd.sessionId, "session.read")) throw new ApiError("NOT_FOUND", "not found", 404);
    res.json(cmd);
  });

  app.post("/api/v1/exams/:id/commands", (req, res) => {
    examFrom(req, req.params.id);
    const ids = Array.isArray(req.body.session_ids) ? req.body.session_ids : [];
    for (const id of ids) if (sessionFrom(req, id).examId !== req.params.id) throw new ApiError("TENANT_DENIED", "session outside exam", 403);
    requireLiveProctor(req.body.type, ids);
    res.json(store.bulkCommands(staffFrom(req), ids, req.body.type, req.body.idempotency_key || randomUUID()));
  });

  app.get("/api/v1/console/snapshot", (req, res) => {
    examFrom(req, String(req.query.exam_id), "session.read");
    const ctx = staffFrom(req);
    store.require(ctx, "session.read");
    res.json(store.snapshot(String(req.query.exam_id), {
      cursor: Number(req.query.cursor || 0),
      limit: Number(req.query.limit || 200),
    }));
  });

  app.get("/api/v1/console/deltas", (req, res) => {
    examFrom(req, String(req.query.exam_id), "session.read");
    const ctx = staffFrom(req);
    store.require(ctx, "session.read");
    res.json({ items: store.deltas(String(req.query.exam_id), Number(req.query.after_seq || 0)) });
  });

  app.post("/api/v1/sessions/:id/commands", (req, res) => {
    const ctx = staffFrom(req);
    sessionFrom(req, req.params.id);
    requireLiveProctor(req.body.type, [req.params.id]);
    const cmd = store.acceptCommand(ctx, req.params.id, req.body.type, req.body.idempotency_key, req.body.body || {});
    res.json(cmd);
  });

  app.post("/api/v1/sessions/:id/claim", (req, res) => {
    sessionFrom(req, req.params.id, "assignment.claim");
    res.json(store.claim(staffFrom(req), req.params.id));
  });

  app.post("/api/v1/sessions/:id/handoff", (req, res) => {
    sessionFrom(req, req.params.id, "assignment.claim");
    res.json(store.handoff(staffFrom(req), req.params.id, req.body.to_user_id));
  });

  app.get("/api/v1/sessions/:id", (req, res) => {
    const ctx = staffFrom(req);
    store.require(ctx, "session.read");
    const s = store.sessions.get(req.params.id);
    if (!s) throw new ApiError("NOT_FOUND", "not found", 404);
    store.assertOrg(ctx, s.orgId);
    store.requireOnExam(ctx, "session.read", s.examId);
    const cmds = store.sessionCommands(s.id);
    const events = store.recentEvents(s.id, 50);
    const policy = store.capturePolicy(s.examId);
    const enrollment = store.enrollments.get(s.enrollmentId);
    const { timeline, ...session } = s;
    res.json({ session, commands: cmds, events, server_events: (timeline || []).slice(-50), assessment_ready: store.assessmentReady(s.id),
      // What the caller may do on this session's exam (its assigned roles), so the console shows only those actions.
      my_permissions: [...store.examContext(ctx, s.examId).permissions],
      legal_hold: store.legalHold.has(s.id),
      candidate: { display_name: enrollment?.displayName, student_external_id: enrollment?.studentExternalId },
      phone_evidence_enabled: policy.open && policy.camera && policy.phoneEvidence,
      network: networkSummary(store, s.id),
      // The session's automatic-check summary (master FINAL_REPORT): per finding type, counts, time and confidence.
      ai_summary: aiSummary(s.ai?.episodes ?? [], Date.now()),
      health:{ connectivity: s.connectivity, attention: s.attention } });
  });

  app.post("/api/v1/sessions/:id/media/uploads", (req, res) => {
    if (req.headers.authorization) {
      const credential = req.headers["x-device-credential-id"];
      const secret = /^Bearer (\S+)$/.exec(String(req.headers.authorization))?.[1];
      if (typeof credential !== "string" || !secret || !store.authenticateDevice(req.params.id, credential, secret)) throw new ApiError("AUTH_DENIED", "invalid device credential", 401);
      // A device upload is capture: the guardian rule and the device's own notice apply (#123).
      store.requireGuardianConsent(store.sessions.get(req.params.id)!.enrollmentId);
      const kind = store.devices.get(credential)!.kind;
      requireConsent(store, req.params.id, kind, kind === "phone" ? "snapshot" : "camera");
    } else sessionFrom(req, req.params.id, "session.command");
    if (cfg.production) throw new ApiError("UNAVAILABLE", "object storage upload integration is not configured", 503);
    res.json(store.presignUpload(req.params.id, req.body.content_type, req.body.bytes, req.body.sha256, req.body.kind || "snapshot"));
  });

  app.post("/api/v1/media/:id/verify", (req, res) => {
    const ctx = req.staff!;
    store.require(ctx, "platform.ops");
    const asset = store.media.get(req.params.id);
    if (!asset) throw new ApiError("NOT_FOUND", "not found", 404);
    store.assertOrg(ctx, asset.orgId);
    if (cfg.production) throw new ApiError("UNAVAILABLE", "server-side object verification is not configured", 503);
    res.json(store.verifyMedia(req.params.id, !!req.body.head_ok, req.body.sha256, !!req.body.decodable));
  });

  app.get("/api/v1/sessions/:id/thumbnail", (req, res) => {
    sessionFrom(req, req.params.id);
    res.json(store.signedThumbnail(staffFrom(req), req.params.id));
  });

  app.post("/api/v1/sessions/:id/livekit", (req, res) => {
    if (cfg.production) throw new ApiError("UNAVAILABLE", "live media integration is not configured", 503);
    res.json(store.livekitToken(staffFrom(req), req.params.id, req.body.role || "subscribe"));
  });

  app.post("/api/v1/sessions/:id/live-token", (req, res) => {
    if (cfg.production) throw new ApiError("UNAVAILABLE", "live media integration is not configured", 503);
    res.json(store.livekitToken(staffFrom(req), req.params.id, req.body.role || "subscribe"));
  });

  app.post("/api/v1/sessions/:id/findings", (req, res) => {
    sessionFrom(req, req.params.id, "review.annotate");
    res.json(store.addFinding(staffFrom(req), req.params.id, req.body.label, req.body.event_seq));
  });

  // Paged review queue: ?exam_id=&status=provisional,confirmed,cleared,appealed&cursor=&limit=
  // Keyset paging on (created_at, id): the cursor names the last row returned, so rows that
  // leave or join the filter between pages never shift the next page (an offset skipped rows).
  const FINDINGS_PAGE = 50;
  const FINDING_FILTERS = new Set(["provisional", "confirmed", "cleared", "appealed"]);
  type FindingKey = [number, string];
  const findingKey = (f: { id: string; createdAt?: number }): FindingKey => [f.createdAt ?? 0, f.id];
  const compareKeys = (a: FindingKey, b: FindingKey) => a[0] - b[0] || (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0);
  const encodeFindingCursor = (key: FindingKey) => Buffer.from(JSON.stringify(key)).toString("base64url");
  const decodeFindingCursor = (raw: unknown): FindingKey | undefined => {
    if (raw === undefined || raw === "") return undefined;
    const invalid = () => new ApiError("VALIDATION", "invalid cursor", 400);
    if (typeof raw !== "string" || raw.length > 200 || !/^[A-Za-z0-9_-]+$/.test(raw)) throw invalid();
    let value: unknown;
    try { value = JSON.parse(Buffer.from(raw, "base64url").toString("utf8")); } catch { throw invalid(); }
    if (!Array.isArray(value) || value.length !== 2 || !Number.isSafeInteger(value[0]) || value[0] < 0 ||
        typeof value[1] !== "string" || !value[1] || value[1].length > 100) throw invalid();
    return [value[0], value[1]];
  };
  app.get("/api/v1/findings", (req, res) => {
    const ctx = req.staff!;
    store.require(ctx, "review.annotate");
    const examId = req.query.exam_id;
    if (examId !== undefined) {
      if (typeof examId !== "string" || !examId) throw new ApiError("VALIDATION", "invalid exam_id", 400);
      const exam = store.exams.get(examId);
      if (!exam) throw new ApiError("NOT_FOUND", "not found", 404);
      store.assertOrg(ctx, exam.orgId);
      store.requireOnExam(ctx, "review.annotate", exam.id);
    }
    const rawStatus = req.query.status;
    if (rawStatus !== undefined && typeof rawStatus !== "string") throw new ApiError("VALIDATION", "invalid status", 400);
    const statuses = rawStatus ? rawStatus.split(",").map((value) => value.trim()).filter(Boolean) : [];
    if (statuses.some((value) => !FINDING_FILTERS.has(value))) throw new ApiError("VALIDATION", "invalid status", 400);
    const appealed = new Set([...store.appeals.values()].map((a) => a.findingId));
    const matches = (f: { id: string; status: string }) => !statuses.length || statuses.some((value) =>
      value === "appealed" ? appealed.has(f.id) || ["upheld", "overturned", "modified"].includes(f.status) : f.status === value);
    const all = [...store.findings.values()].filter((f) => f.orgId === ctx.orgId && sessionInScope(ctx, f.sessionId, "review.annotate")
      && (examId === undefined || store.sessions.get(f.sessionId)?.examId === examId) && matches(f));
    const after = decodeFindingCursor(req.query.cursor);
    const rawLimit = req.query.limit === undefined ? FINDINGS_PAGE : Number(req.query.limit);
    if (!Number.isInteger(rawLimit) || rawLimit < 1 || rawLimit > FINDINGS_PAGE) throw new ApiError("VALIDATION", `limit must be 1 to ${FINDINGS_PAGE}`, 400);
    all.sort((a, b) => compareKeys(findingKey(a), findingKey(b)));
    const start = after ? all.findIndex((f) => compareKeys(findingKey(f), after) > 0) : 0;
    const offset = start < 0 ? all.length : start;
    const page = all.slice(offset, offset + rawLimit);
    const more = offset + page.length < all.length;
    res.json({ offset, items: page.map((f) => {
      const session = store.sessions.get(f.sessionId);
      const { original, assigned } = store.findingReviewers(f.id);
      const lead = !!session && store.isReviewLead(ctx, session.examId);
      return { ...f, original_reviewer_id: original, reviewer_ids: assigned, appealed: appealed.has(f.id),
        candidate_name: session ? store.enrollments.get(session.enrollmentId)?.displayName : undefined, exam_id: session?.examId,
        // The server's rules (#116), so the console offers only actions that will be accepted.
        can_assign_reviewers: f.status === "provisional" && lead,
        can_decide: f.status === "provisional" && assigned.includes(ctx.userId) && ctx.userId !== original && ctx.userId !== f.actorId,
        can_appeal: lead };
    }), total: all.length, next_cursor: more && page.length ? encodeFindingCursor(findingKey(page[page.length - 1])) : null });
  });

  app.post("/api/v1/findings/:id/decision", (req, res) => {
    res.json(store.decideFinding(req.staff!, req.params.id, req.body.decision, req.body.note));
  });

  app.post("/api/v1/appeals/:id/decision", (req, res) => {
    res.json(store.decideAppeal(req.staff!, req.params.id, req.body.outcome, req.body.rationale));
  });

  app.get("/api/v1/staff", (req, res) => {
    const ctx = req.staff!;
    if (!["review.annotate", "exam.write"].some((permission) => ctx.permissions.has(permission))) store.require(ctx, "review.annotate");
    const role = String(req.query.role || "reviewer");
    if (!["invigilator", "lead_invigilator", "exam_admin", "reviewer"].includes(role)) throw new ApiError("VALIDATION", "unknown role", 400);
    const items = store.staffWithRole(ctx.orgId, role as "reviewer");
    // ?exam_id= narrows to staff who hold that role's permissions on the exam (reviewers who can review it).
    const examId = req.query.exam_id;
    if (examId === undefined) return res.json({ items });
    if (typeof examId !== "string" || !store.exams.has(examId)) throw new ApiError("NOT_FOUND", "not found", 404);
    store.assertOrg(ctx, store.exams.get(examId)!.orgId);
    store.requireOnExam(ctx, "exam.read", examId);
    const permission = role === "reviewer" ? "review.annotate" : role === "invigilator" ? "assignment.claim" : role === "lead_invigilator" ? "session.command" : "exam.end";
    res.json({ items: items.filter((row) => store.canOnExam(ctx.orgId, row.user_id, permission, examId)) });
  });

  app.get("/api/v1/appeals", (req, res) => {
    store.require(req.staff!, "review.annotate");
    res.json({ items: [...store.appeals.values()].filter((a) => {
      const finding = store.findings.get(a.findingId);
      return finding?.orgId === req.staff!.orgId && sessionInScope(req.staff!, finding.sessionId, "review.annotate");
    }) });
  });

  // An exam admin or lead invigilator on the finding's exam picks its reviewers (never themselves or the author).
  app.post("/api/v1/findings/:id/reviewers", (req, res) => {
    res.json(store.assignFindingReviewers(req.staff!, req.params.id, req.body.a, req.body.b));
  });

  // The original decision-makers come from server records; a supplied id is only a hint that must agree.
  app.post("/api/v1/findings/:id/appeal", (req, res) => {
    res.json(store.openAppeal(req.staff!, req.params.id, req.body.original_reviewer_id, req.body.appeal_reviewer_id));
  });

  app.put("/api/v1/models/:alias", (req, res) => {
    const ctx = staffFrom(req);
    store.require(ctx, "platform.ops");
    store.setAlias(req.params.alias, req.body.version, req.body.body || {});
    res.json({ alias: req.params.alias, version: req.body.version });
  });

  app.get("/api/v1/exams/:id/staff", (req, res) => {
    const exam = examFrom(req, req.params.id);
    res.json({ items: store.examStaff(exam.id) });
  });

  app.post("/api/v1/exams/:id/staff", (req, res) => {
    res.json(store.assignStaff(staffFrom(req), req.params.id, req.body.user_id, req.body.role ?? "invigilator"));
  });

  app.delete("/api/v1/exams/:id/staff/:userId", (req, res) => {
    res.json(store.unassignStaff(staffFrom(req), req.params.id, req.params.userId, req.query.role ?? "invigilator"));
  });

  app.post("/api/v1/exams/:id/commands/bulk", (req, res) => {
    examFrom(req, req.params.id);
    const ids = Array.isArray(req.body.session_ids) ? req.body.session_ids : [];
    if (ids.length === 0 || ids.length > 200 || new Set(ids).size !== ids.length) {
      throw new ApiError("VALIDATION", "Provide 1 to 200 distinct candidate sessions.", 400);
    }
    const message = req.body.message;
    if (message !== undefined && (req.body.type !== "WARN" || typeof message !== "string" || message.length > 500)) throw new ApiError("VALIDATION", "A message of at most 500 characters can be sent with a warning.", 400);
    for (const id of ids) if (sessionFrom(req, id).examId !== req.params.id) throw new ApiError("TENANT_DENIED", "session outside exam", 403);
    requireLiveProctor(req.body.type, ids);
    if (["EXAM_START", "START"].includes(req.body.type)) {
      for (const id of ids) {
        const session = store.sessions.get(id)!;
        if (session.connectivity !== "online" || !["READY", "DEGRADED"].includes(session.observed) ||
          !store.agentCapabilities.get(id)?.allowed.includes("camera") || !store.assessmentReady(id)) {
          throw new ApiError("CONFLICT", "A candidate is no longer ready. Refresh and select a new batch.", 409);
        }
      }
    }
    res.json(store.bulkCommands(staffFrom(req), ids, req.body.type, req.body.idempotency_key || randomUUID(),
      typeof message === "string" && message.trim() ? { message: message.trim() } : {}));
  });

  app.get("/api/v1/sessions/:id/legal-hold", (req, res) => {
    const session = sessionFrom(req, req.params.id);
    res.json({ hold: store.legalHold.has(session.id) });
  });

  // Exam admins and reviewers can preserve a session's evidence (recent identity verification required).
  app.post("/api/v1/sessions/:id/legal-hold", (req, res) => {
    const session = sessionFrom(req, req.params.id, "evidence.hold");
    store.freezeLegalHold(session.id, staffFrom(req).userId);
    res.json({ ok: true, hold: true });
  });

  app.get("/api/v1/media/inventory", (req, res) => {
    const ctx = staffFrom(req);
    store.require(ctx, "platform.ops");
    res.json(store.reconcileInventory());
  });

  app.post("/api/v1/sessions/:id/live/start", (req, res) => {
    sessionFrom(req, req.params.id, "session.live_view");
    if (cfg.production) throw new ApiError("UNAVAILABLE", "live media integration is not configured", 503);
    const ctx = staffFrom(req);
    store.require(ctx, "session.live_view");
    res.json(store.startLive(req.params.id, ctx.userId));
  });

  app.post("/api/v1/sessions/:id/live/stop", (req, res) => {
    sessionFrom(req, req.params.id, "session.live_view");
    const ctx = staffFrom(req);
    res.json(store.stopLive(req.params.id, ctx.userId));
  });

  app.get("/api/v1/health/aggregate", (req, res) => {
    store.require(req.staff!, "platform.ops");
    res.json(store.pollHealth());
  });

  app.get("/api/v1/health/exams/:id", (req, res) => {
    examFrom(req, req.params.id);
    const ctx = staffFrom(req);
    store.require(ctx, "exam.read");
    res.json({ exam_id: req.params.id, readiness: store.readiness(req.params.id), checks: store.pollHealth() });
  });

  app.get("/api/v1/platform/health", (req, res) => {
    const ctx = staffFrom(req);
    store.require(ctx, "platform.ops");
    res.json(store.platformView());
  });

  app.get("/api/v1/platform/view", (req, res) => {
    const ctx = staffFrom(req);
    store.require(ctx, "platform.ops");
    res.json(store.platformView());
  });

  app.post("/api/v1/dev/ingest", (req, res) => {
    if (cfg.production) throw new ApiError("NOT_FOUND", "not found", 404);
    sessionFrom(req, req.body.session_id, "session.command");
    res.json(
      store.ingestEvent(
        req.body.session_id,
        Number(req.body.seq),
        req.body.batch_id || randomUUID(),
        req.body.hash || "a".repeat(64),
        req.body.payload || {},
      ),
    );
  });

  // Metrics: bearer METRICS_TOKEN when configured. Without a token, production serves metrics only
  // to direct, unproxied loopback scrapers; development and test keep the open local endpoint.
  app.get("/metrics", (req, res, next) => {
    if (cfg.METRICS_TOKEN) {
      const presented = /^Bearer (\S{1,512})$/.exec(req.get("authorization") || "")?.[1];
      if (!presented || !safeEqual(presented, cfg.METRICS_TOKEN)) return next(new ApiError("AUTH_DENIED", "authentication required", 401));
    } else if (cfg.production && !directLoopback(req)) {
      return next(new ApiError("NOT_FOUND", "route not found", 404));
    }
    res.type("text/plain").send(
      [
        "# HELP phoneproctor_events_ingested_total Events ingested",
        "# TYPE phoneproctor_events_ingested_total counter",
        `phoneproctor_events_ingested_total ${store.eventsIngested}`,
        "# HELP phoneproctor_commands_total Commands accepted",
        "# TYPE phoneproctor_commands_total counter",
        `phoneproctor_commands_total ${store.commands.size}`,
        "# HELP phoneproctor_auth_denials_total Auth denials",
        "# TYPE phoneproctor_auth_denials_total counter",
        `phoneproctor_auth_denials_total ${store.audit.filter((a) => a.action.startsWith("deny")).length}`,
        "# HELP phoneproctor_exam_stream_rows Durable console stream rows",
        "# TYPE phoneproctor_exam_stream_rows gauge",
        `phoneproctor_exam_stream_rows ${store.examStream.length}`,
      ].join("\n"),
    );
  });

  const adminDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../public");
  app.get("/candidate", (req, res, next) => {
    try { requireDesktop(store, req, cfg); }
    catch {
      // A browser gets a page explaining where to go instead (#120); other clients keep the short text.
      if (req.accepts(["text", "html"]) === "html") res.status(403).type("html").send(CANDIDATE_APP_PAGE);
      else res.status(403).type("text").send("Open your exam in the installed Phone-Proctor app and sign in with your User ID and password. Ask your invigilator for the app and your sign-in details.");
      return;
    }
    res.sendFile(path.join(adminDir, "index.html"), (error) => { if (error) next(error); });
  });
  app.use(express.static(adminDir));
  // Any spelling of an API path (`/API/...`, a trailing slash) is a missing route, never the console page.
  app.use((req, res, next) => /^\/(?:api|health|metrics)(?:\/|$)/i.test(req.path) ? res.status(404).json({ code: "NOT_FOUND", error: "route not found" }) : next());
  app.get("*", (req, res, next) => {
    if (!req.accepts("html")) return next();
    res.sendFile(path.join(adminDir, "index.html"), (error) => { if (error) next(); });
  });
  app.use((_req, res) => res.status(404).json({ code: "NOT_FOUND", error: "route not found" }));

  app.use((err: unknown, req: Request, res: Response, _next: NextFunction) => {
    // A write shed by the queue (outside the queue middleware: logout, step-up, sign-in callback) is
    // "busy, retry", never an internal error (#139 J7-4).
    err = shedError(err) ?? err;
    if (err instanceof ApiError) {
      log.warn({ requestId: req.requestId, code: err.code }, err.message);
      const retryAfterS = (err as ApiError & { retryAfterS?: number }).retryAfterS;
      if (retryAfterS !== undefined) res.setHeader("Retry-After", String(retryAfterS));
      return res.status(err.status).json({ code: err.code, error: err.message });
    }
    if (err && typeof err === "object" && "type" in err && (err.type === "entity.parse.failed" || err.type === "entity.too.large")) {
      return res.status(err.type === "entity.too.large" ? 413 : 400).json({ code: "VALIDATION", error: "invalid JSON request body" });
    }
    log.error({ err, requestId: req.requestId }, "unhandled");
    res.status(500).json({ code: "UNAVAILABLE", error: "internal" });
  });

  return app;
}

/**
 * A write the queue refused (db/checkpoint.ts): shed after waiting too long (`OVERLOADED`) or a full
 * queue. As 503 `OVERLOADED` with Retry-After, the same answer the queue middleware gives (#139 J7-4).
 */
export function shedError(err: unknown): ApiError | undefined {
  if (err instanceof ApiError) return undefined;
  const retryAfterS = shedRetryAfterS(err);
  if (retryAfterS === undefined) return undefined;
  return Object.assign(new ApiError("OVERLOADED", "The service is busy and did not save this change. Retry in a moment.", 503), { retryAfterS });
}

export function hashPayload(payload: unknown) {
  return createHash("sha256").update(JSON.stringify(payload)).digest("hex");
}
