import http from "node:http";
import { loadConfig, mediaEnabled } from "./config.js";
import { createLogger } from "./log.js";
import { globalStore, type Store } from "./store.js";
import { isMain } from "./entrypoint.js";
import { gatewayDropEnded, OUTAGE_GAP_MS, settleAssessments, settleDue } from "./assessment.js";
import { triageDue, triageTick } from "./triage.js";
import { evidenceStorage, retentionDue, runRetention } from "./retention.js";
import { checksDue, checksTick } from "./prechecks.js";
import { baselinesDue, sweepBaselines } from "./worker-baselines.js";
import { grantsDue, liveKitRoomService, processRevocations, reconcileGrants, revocationsDue, type RoomService } from "./media-revoke.js";
import { clipProcessDue, clipSettings, clipsDue, EGRESS_SWEEP_MS, liveKitEgress, planClips, processClips, sweepEgressOutput, type ClipSettings,
  type EgressService } from "./clips.js";
import { evidenceServices } from "./evidence.js";
import { processMediaReconcile } from "./media-reconcile.js";

export interface WorkerOptions {
  listen?: boolean;
  available?: () => boolean;
  mutate?: <T>(work: () => T | Promise<T>) => Promise<T>;
  /** Consistent read used to decide whether a tick has anything to change. */
  inspect?: <T>(work: () => T) => Promise<T>;
  /** Extra durable work outside the store (for example audit rows awaiting their checkpoint). */
  pending?: () => boolean;
  /** Record that the server is alive (durable heartbeat used to measure outages after a restart). */
  alive?: (at: number) => void | Promise<void>;
  /** LiveKit RoomService used to evict participants whose access ended (default: from the config). */
  roomService?: RoomService;
  /** LiveKit egress for evidence clips (default: from the config when CLIPS_ENABLED=true). */
  egress?: EgressService;
}

/** A tick still waiting in the write queue after this long counts as stalled for readiness. */
export const TICK_STALL_MS = 60_000;
/** A tick that credited a stall but took this long to commit credits the rest of the stall in the next tick (#147). */
const STALL_TAIL_MS = 1_000;

/** How often the durable liveness heartbeat is written. */
export const ALIVE_INTERVAL_MS = 5_000;

/** True when tick() would change durable state. Must not mutate anything. */
export function tickDue(store: Store, now = Date.now(), spotCheckMs = 0, clips?: ClipSettings): boolean {
  // Evidence clips to request for new queue alerts and recorded checks (clips.ts).
  if (clips && clipsDue(store, clips, now)) return true;
  // Risk scores that decayed since their last refresh, and random spot checks (triage.ts).
  if (triageDue(store, now, spotCheckMs)) return true;
  // Pre-exam checks the AI worker never answered go to staff review (prechecks.ts).
  if (checksDue(store, now)) return true;
  // AI worker baselines of ended sessions and closed exams are deleted at once (worker-baselines.ts).
  if (baselinesDue(store)) return true;
  // LiveKit grants whose holder lost access must be queued for removal (media-revoke.ts).
  if (grantsDue(store)) return true;
  // Auto-submit (time limit, ended or removed session), a pause, disconnect, phone gate or recovery
  // not yet reflected in the exam clock, or a clock queue item owed to staff (assessment.ts).
  // A paused attempt past its deadline is not due every tick: staff hold it (#118).
  for (const attempt of store.examAttempts.values()) if (settleDue(store, attempt, now)) return true;
  // A gateway-wide drop that confirmed outages is over: the laptops still down get the reconnect window (#148).
  if (gatewayDropEnded(store)) return true;
  if (store.presenceExpired(now)) return true;
  for (const m of store.media.values()) if (m.status === "pending_verification") return true;
  // A paired phone that stopped polling must be flagged even when nothing else is due.
  if (!store.phonesLost(now).next().done) return true;
  return store.maintenanceDue(now);
}

export function startWorker(store = globalStore, opts?: WorkerOptions) {
  const cfg = loadConfig();
  const log = createLogger("worker", cfg.LOG_LEVEL);
  const spotCheckMs = cfg.TRIAGE_SPOT_CHECK_MINUTES * 60_000;
  const clips = clipSettings(cfg);
  let lastSuccessfulTick = 0;
  /**
   * A stalled or slow database with no restart (#144 C3): answer saves fail while the exam clock
   * runs. `lastGoodTick` is when durable work last completed: with a durable store, a committed
   * tick or heartbeat (an idle tick is an in-memory read, which also succeeds while the database
   * is stalled); without one, any completed tick. It is not reset by a failure, so the first durable
   * success after a stall sees the whole gap. A gap of at least OUTAGE_GAP_MS is `stalledSince`
   * until a tick has credited it, from the last good tick, as after a restart.
   *
   * #147 item 1: a tick that starts at least OUTAGE_GAP_MS after the last good tick credits that gap
   * itself, inside its own write (a failed write rolls the credit back with it): due work (a deadline
   * or a review in the stall) may be what ends the stall, before any durable success has revealed it.
   * `store.lastDurableAt` publishes the same point to every other clock check (API and gateway
   * mutations, accrueClock), so none of them accrues past an uncredited gap either.
   */
  let lastGoodTick = 0;
  let stalledSince: number | undefined;
  const publish = () => { if (lastGoodTick > 0) store.lastDurableAt = stalledSince ?? lastGoodTick; };
  /**
   * #153 item 1: `stalledSince` is being kept only so the next tick credits the tail of a stall
   * already credited (its write waited out the rest of the stall). The tail is credited once:
   * after that tick commits, the stall is over, however long its own commit took, unless that
   * commit is itself a new gap of at least OUTAGE_GAP_MS (durableSuccess then starts a new stall).
   */
  let tailing = false;
  const durableSuccess = (at: number) => {
    if (stalledSince === undefined && lastGoodTick > 0 && at - lastGoodTick >= OUTAGE_GAP_MS) { stalledSince = lastGoodTick; tailing = false; }
    lastGoodTick = Math.max(lastGoodTick, at);
    publish();
  };
  /** The start of a gap of at least OUTAGE_GAP_MS with no durable work, credited or not yet known, at `now`. */
  const gapSince = (now: number) => stalledSince ?? (lastGoodTick > 0 && now - lastGoodTick >= OUTAGE_GAP_MS ? lastGoodTick : undefined);
  let failed = false;
  let workingSince = 0;
  /**
   * Ready while ticks complete, or while the current tick is still waiting its turn in the write
   * queue (bounded by TICK_STALL_MS): a busy queue is load, not a broken worker, and must not make
   * a load balancer pull a healthy instance. A tick that failed keeps it unready until one succeeds.
   */
  const isReady = () => (opts?.available?.() ?? !cfg.production) && !failed &&
    (Date.now() - lastSuccessfulTick < 5000 || (working && Date.now() - workingSince < TICK_STALL_MS));
  const server = http.createServer((req, res) => {
    if (req.url === "/health/live") {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ status: "live", service: "worker" }));
      return;
    }
    if (req.url === "/health/ready") {
      res.setHeader("content-type", "application/json");
      const ready = isReady();
      res.statusCode = ready ? 200 : 503;
      res.end(JSON.stringify({ status: ready ? "ready" : "unavailable", service: "worker", checks: store.health() }));
      return;
    }
    res.statusCode = 404;
    res.end();
  });

  let working = false;
  let aliveAt = 0;
  /** The stall the running tick credits (cleared once its write commits), up to `creditedAt`. */
  let crediting: number | undefined;
  let creditedAt = 0;
  const tick = () => {
    // Heartbeat timeouts first, so the exam clock stops in this same mutation.
    store.expirePresence();
    // A gap with no durable work (a stalled database, no restart) is the server's outage (#144 C3),
    // credited in this tick even when this tick is the first durable work after it (#147 item 1).
    const now = Date.now();
    crediting = gapSince(now);
    creditedAt = now;
    settleAssessments(store, now, crediting);
    store.expireStaleCommands();
    store.pruneSettledCommands();
    store.pruneStaffSessions();
    triageTick(store, Date.now(), spotCheckMs);
    checksTick(store, Date.now());
    sweepBaselines(store, Date.now());
    reconcileGrants(store);
    planClips(store, clips, Date.now());
    for (const m of store.media.values()) {
      if (m.status === "pending_verification") {
        m.attempts += 1;
        if (m.attempts >= 10) {
          m.status = "dead_letter";
          store.deadLetter.push({ assetId: m.id, reason: "timeout" });
        }
      }
    }
    if (store.redisDown) {
      log.warn({ degraded: "fanout" }, "redis down; durable writes continue");
    }
  };
  const timer = setInterval(() => {
    if (working) return;
    working = true;
    workingSince = Date.now();
    // Idle ticks are reads: only a tick with due work enters the checkpoint queue. A stall not yet
    // credited (#144 C3) makes the tick a write.
    const inspect = opts?.inspect || (async <T>(work: () => T) => work());
    let wrote = false;
    crediting = undefined;
    Promise.resolve().then(() => inspect(() => stalledSince !== undefined || tickDue(store, Date.now(), spotCheckMs, clips) || opts?.pending?.() === true))
      .then((due) => { if (due) return Promise.resolve(opts?.mutate ? opts.mutate(tick) : tick()).then(() => { wrote = true; }); })
      .then(async () => {
        const now = Date.now();
        lastSuccessfulTick = now;
        failed = false;
        // In-process liveness: a later clock check never mistakes healthy time for an outage.
        store.serverAliveAt = now;
        // The stall this tick credited is committed; then this write (or, without a durable store, the
        // tick) is the proof the store works again, which reveals any new gap.
        if (wrote && crediting !== undefined && (stalledSince === undefined || stalledSince === crediting)) {
          // Credited up to when the tick ran. If its write then waited out the rest of the stall, the
          // stall goes on to the next tick, which credits that tail (#147 item 1); else it is over.
          // A tail is credited once (#153 item 1): after the tail tick, the stall is over even if its
          // commit was slow too, so slow but working commits never keep the clock crediting. A tail
          // commit of OUTAGE_GAP_MS or more is a new stall, from where this credit ended (durableSuccess).
          if (!tailing && now - creditedAt >= STALL_TAIL_MS) { stalledSince = crediting; tailing = true; }
          else { stalledSince = undefined; tailing = false; lastGoodTick = Math.max(lastGoodTick, creditedAt); }
          publish();
        }
        if (wrote || !opts?.alive) durableSuccess(now);
        if (opts?.alive && now - aliveAt >= ALIVE_INTERVAL_MS) { aliveAt = now; await opts.alive(now); durableSuccess(Date.now()); }
      })
      .catch((error) => {
        // A full write queue is overload: the tick simply runs again next second.
        if (!/queue is full/.test(String((error as Error)?.message))) { failed = true; lastSuccessfulTick = 0; }
        log.error({ error }, "worker mutation failed");
      })
      .finally(() => { working = false; });
  }, 1000);
  timer.unref?.();

  // LiveKit evictions run beside the tick: a slow or unreachable media server never delays it.
  const roomService = opts?.roomService ?? (mediaEnabled(cfg) ? liveKitRoomService(cfg) : undefined);
  let revoking = false;
  const revoker = roomService && setInterval(() => {
    if (revoking) return;
    const inspect = opts?.inspect || (async <T>(work: () => T) => work());
    revoking = true;
    Promise.resolve().then(() => inspect(() => revocationsDue(store)))
      .then((due) => due ? processRevocations(store, roomService, opts?.mutate) : undefined)
      .catch((error) => log.warn({ error }, "media revocation pass failed"))
      .finally(() => { revoking = false; });
  }, 1000);
  if (revoker) revoker.unref?.();

  // Missed LiveKit webhooks (#127): list open exams' rooms and repair track state, beside the tick.
  let reconciling = false;
  const reconciler = roomService && cfg.MEDIA_RECONCILE_SECONDS > 0 && setInterval(() => {
    if (reconciling || (opts?.available && !opts.available())) return;
    reconciling = true;
    processMediaReconcile(store, roomService, opts?.mutate)
      .then((pass) => { if (pass.repaired || pass.failed) log.info({ ...pass }, "media reconcile pass"); })
      .catch((error) => log.warn({ error }, "media reconcile pass failed"))
      .finally(() => { reconciling = false; });
  }, cfg.MEDIA_RECONCILE_SECONDS * 1000);
  if (reconciler) reconciler.unref?.();

  // Evidence clips (#107): LiveKit egress calls and file handling run beside the tick, never inside it.
  const egress = clips.enabled ? opts?.egress ?? liveKitEgress(cfg) : undefined;
  let clipping = false;
  const clipper = egress && setInterval(() => {
    if (clipping) return;
    const inspect = opts?.inspect || (async <T>(work: () => T) => work());
    clipping = true;
    Promise.resolve().then(() => inspect(() => clipProcessDue(store)))
      .then((due) => {
        if (!due) return;
        const { storage, quotas } = evidenceServices(cfg, store);
        return processClips(store, { egress, storage, quotas, outputDir: cfg.EGRESS_OUTPUT_DIR!.trim(), filePrefix: cfg.EGRESS_FILE_PREFIX, mutate: opts?.mutate });
      })
      .catch((error) => log.warn({ error }, "clip pass failed"))
      .finally(() => { clipping = false; });
  }, 1000);
  if (clipper) clipper.unref?.();
  // Egress output that no clip job owns (an egress that outlived its job): deleted once it is old enough (#129).
  let sweeping = false;
  const egressSweep = egress && setInterval(() => {
    if (sweeping) return;
    const inspect = opts?.inspect || (async <T>(work: () => T) => work());
    sweeping = true;
    Promise.resolve().then(() => inspect(() => new Set(Object.keys(store.clips.jobs))))
      .then((ids) => sweepEgressOutput(ids, cfg.EGRESS_OUTPUT_DIR!.trim()))
      .then((deleted) => { if (deleted) log.warn({ deleted }, "orphaned egress output deleted"); })
      .catch((error) => log.warn({ error }, "egress output sweep failed"))
      .finally(() => { sweeping = false; });
  }, EGRESS_SWEEP_MS);
  if (egressSweep) egressSweep.unref?.();

  // Evidence retention (#104): at most hourly, beside the tick. Each batch is its own durable
  // transaction with one audit entry; files are deleted only after their rows are committed.
  let retaining = false;
  const retention = cfg.RETENTION_JOB_ENABLED === "true" && setInterval(() => {
    if (retaining || (opts?.available && !opts.available())) return;
    const inspect = opts?.inspect || (async <T>(work: () => T) => work());
    retaining = true;
    Promise.resolve().then(() => inspect(() => retentionDue(store)))
      .then((due) => due ? runRetention(store, { mutate: opts?.mutate, inspect, storage: evidenceStorage(store),
        orphanGraceMs: cfg.RETENTION_ORPHAN_GRACE_MINUTES * 60_000 }) : undefined)
      .then((run) => {
        if (!run) return;
        const { id, batches, sessions, media_assets, files_deleted, file_errors, orphans_deleted, audit_rows, error } = run;
        (error ? log.error.bind(log) : log.info.bind(log))({ run: id, batches, sessions, media_assets, files_deleted, file_errors, orphans_deleted, audit_rows, error },
          "retention run finished");
      })
      .catch((error) => log.warn({ error }, "retention run failed"))
      .finally(() => { retaining = false; });
  }, 60_000);
  if (retention) retention.unref?.();

  if (opts?.listen !== false) {
    server.listen(cfg.WORKER_PORT, cfg.WORKER_HOST, () => {
      log.info({ host: cfg.WORKER_HOST, port: cfg.WORKER_PORT }, "worker listening");
    });
  }
  const close = server.close.bind(server);
  server.close = ((callback?: (error?: Error) => void) => {
    clearInterval(timer);
    if (revoker) clearInterval(revoker);
    if (reconciler) clearInterval(reconciler);
    if (clipper) clearInterval(clipper);
    if (egressSweep) clearInterval(egressSweep);
    if (retention) clearInterval(retention);
    return close(callback);
  }) as typeof server.close;
  return Object.assign(server, { isReady });
}

if (isMain(import.meta.url)) {
  startWorker();
}
