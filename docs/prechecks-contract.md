# Pre-exam checks contract (v1) — shared by server, laptop app, console and phone app

Steps, in order (server decides which are required from exam policy `prechecks`, default all except `voice_sample` when the exam has no audio):

| step | performed on | evidence | auto-verified by server/worker |
|---|---|---|---|
| `pair_phone` | phone | pairing redeemed + phone attestation status | yes (pairing exists, phone media live) |
| `id_face` | laptop webcam | still of ID card + 3 s live selfie clip window | worker Tier 0 face count = 1 (the ID photo not counted); Tier 1 compares the ID photo with the selfie (SFace cosine ≥ 0.363 + margin, else `review`; never `fail`). Liveness later |
| `room_scan` | phone back camera | LiveKit track window (start/end) while the student turns 360° | worker: coverage estimate from gyroscope-free frame-to-frame panning (optical flow) ≥ 300°, person count ≤ 1 |
| `desk_sweep` | phone back camera | track window | worker: object detection later (Tier 1); for now staff review |
| `ear_check` | phone back camera | track window (left turn, right turn) | staff review (Tier 1 later) |
| `placement` | phone back camera | track window + a still | worker: screen code QR decoded AND a face visible in the same frame |
| `gaze_calibration` | laptop | 9 points x ~1 s, webcam track window | stored as calibration window; the worker uses it as the head-pose baseline (Tier 1) |
| `voice_sample` | laptop mic | 4 s window | stored as window only (voiceprint later) |
| `beacon_sync` | laptop speaker + phone/laptop mics | first beacon played_at | server: BEACON_PLAYED received |

Each step has state: `pending` → `in_progress` → `submitted` → (`passed` | `needs_review` | `failed`) ; staff can `approve` (→ passed) or `redo` (→ pending, attempt+1). The exam cannot start (EXAM_START refused with code PRECHECK_INCOMPLETE) until every required step is `passed`. Max 3 attempts per step before it can only be approved by staff.

## HTTP (all JSON)

Device side (laptop uses its desktop-proof/device credential path under `/api/v1/desktop/:sessionId/...`; phone uses its phone credential: `Authorization: Bearer <refresh_token>` + `x-device-credential-id`):
- `GET  /api/v1/sessions/:id/checks` → `{ steps: [{ step, required, state, attempt, performed_on, instructions, message? }], ready: boolean }` (phone credential). Laptop: `GET /api/v1/desktop/:id/checks` (same shape).
- `POST /api/v1/sessions/:id/checks/:step/start` → `{ step, state: "in_progress", started_at }` (phone); laptop: `POST /api/v1/desktop/:id/checks/:step/start`.
- `POST /api/v1/sessions/:id/checks/:step/complete` body `{ ended_at?: number, still_base64?: string (JPEG ≤ 300 KB, only for steps with a still), notes?: string }` → `{ step, state }` (phone); laptop: `POST /api/v1/desktop/:id/checks/:step/complete`.
  Server records the evidence window [started_at, ended_at] as server-side times (client times are ignored for evidence; only used as hints).
- A device may only start/complete steps whose `performed_on` matches its kind.

Staff side (exam scope + `session.command` or a new `checks.review` for lead_invigilator/invigilator):
- `GET  /api/v1/exams/:id/checks` → per session summary `{ session_id, candidate, ready, steps: [{step,state,attempt}] }` (paged 100).
- `POST /api/v1/sessions/:id/checks/:step/approve` `{ note? }`, `POST /api/v1/sessions/:id/checks/:step/redo` `{ reason }` — audited.

Worker side (exam-scoped worker credential):
- `POST /api/v1/exams/:id/worker/check-results` `{ session_id, step, verdict: "pass"|"review"|"fail", reasons: string[], detector_version }` → moves `submitted` → passed / needs_review / failed (fail allows a retry while attempts < 3).
- `GET /api/v1/exams/:id/worker/check-still?session_id=&step=id_face` → the ID still (JPEG, `Cache-Control: no-store`) while the step is `submitted`; 404 otherwise. Audited (`checks.worker_still_read`). Identity reasons: `id_match_ok|id_match_marginal|id_match_low`, `id_match:<cosine>`, `id_emb:<12-hex hash>`, `selfie_frames:<n>`, `identity_unchecked`.
- `GET /api/v1/exams/:id/worker/state` lists `gaze_calibration` (`in_progress` / `passed`) among a session's `checks` until the exam starts, each session's `risk`, and `baselines`: the kinds the control plane holds for it (below).
- Worker baselines (#113), so a restarted worker recovers what the checks produced. `PUT /api/v1/exams/:id/worker/baselines` `{ session_id, kind, data, detector_version, accepted_at? }` with
  - `identity_template`: `data` = base64 of 128 little-endian float32 (L2-normalised SFace template); accepted once `id_face` is `submitted` / `passed` / `needs_review`;
  - `head_pose`: `data` = `{ yaw, pitch, yaw_std, pitch_std, samples }`; accepted once `gaze_calibration` is `submitted` / `passed`;
  - `placement_reference`: `data` = `{ png_base64 (grayscale, ≤ 64 KB), frame_width, ignore_box: [x0,y0,x1,y1] | null }` and `accepted_at` = the session's current `placement_accepted_at` (0 before any acceptance); one per acceptance (`409` otherwise).
  Template and pose are fixed once the exam started for the session (`409`). `GET /api/v1/exams/:id/worker/baselines?session_id=` → `{ session_id, baselines: [{ kind, data, detector_version, stored_at, attempt?, accepted_at? }], unreadable: [kind] }` (`Cache-Control: no-store`, audited `worker.baselines_read`). Both answer `409 SESSION_CLOSED` for an ended or blocked session. Stored encrypted (keyring purpose `worker-baseline`), never in console views; deleted when the session ends or the exam closes, on a redo of the source step and on erasure; listed in the candidate export.

Server events on the session timeline: `CHECK_STARTED`, `CHECK_SUBMITTED`, `CHECK_PASSED`, `CHECK_NEEDS_REVIEW`, `CHECK_FAILED`, `CHECK_APPROVED`, `CHECK_REDO`.
Retention: evidence windows of checks are kept like flag clips (see privacy work).
