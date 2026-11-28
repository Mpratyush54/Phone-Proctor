# Pre-exam checks contract (v1) — shared by server, laptop app, console and phone app

Steps, in order (server decides which are required from exam policy `prechecks`, default all except `voice_sample` when the exam has no audio):

| step | performed on | evidence | auto-verified by server/worker |
|---|---|---|---|
| `pair_phone` | phone | pairing redeemed + phone attestation status | yes (pairing exists, phone media live) |
| `id_face` | laptop webcam | still of ID card + 3 s live selfie clip window | worker Tier 0 face count = 1 (the ID photo not counted); Tier 1 compares the ID photo with the selfie (SFace cosine ≥ 0.363 + margin, else `review`; never `fail`). **Never auto-passes** (#114): the still is chosen by the client and nothing yet matches the face to a genuine ID, so a worker `pass` becomes `needs_review` (reason `id_review_required`, plus `no_id_still` without a photo) and staff approve. The worker's face-count and identity reasons are kept. Liveness later |
| `room_scan` | phone back camera | LiveKit track window (start/end) while the student turns 360° | worker: coverage estimate from gyroscope-free frame-to-frame panning (optical flow) ≥ 300°, person count ≤ 1 |
| `desk_sweep` | phone back camera | track window | worker: object detection later (Tier 1); for now staff review |
| `ear_check` | phone back camera | track window (left turn, right turn) | staff review (Tier 1 later) |
| `placement` | phone back camera | track window + a still | worker: screen code QR decoded AND a face visible in the same frame |
| `gaze_calibration` | laptop | 9 points x ~1 s, webcam track window | stored as calibration window; the worker uses it as the head-pose baseline (Tier 1). Window (server times) must be ≥ 8 s, else `needs_review` |
| `voice_sample` | laptop mic | 4 s window | stored as window only (voiceprint later). Window (server times) must be ≥ 3 s, else `needs_review` |

Minimum windows (#114): the server cannot see what a device showed for `gaze_calibration` and `voice_sample`, so it requires the evidence window, measured with its own receive times from `start` to `complete`, to be long enough for the task: 8 s for the 9 calibration dots (about 1 s each) and 3 s for the 4 s sentence, each allowing about 1 s of network jitter. A shorter window is not refused; it goes to `needs_review` with reasons `window_too_short` and `window_ms:<n>`, so a person approves it or asks for a redo.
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
- `POST /api/v1/sessions/:id/checks/:step/approve` `{ note? }`, `POST /api/v1/sessions/:id/checks/:step/redo` `{ reason }` — audited. The note and reason are personal data: they are stored on the check attempt (`precheck_step.staff_note`, `precheck_step.message`) and erased with it; the audit entry only has `note_sha256`/`note_length` or `reason_sha256`/`reason_length`.

Worker side (exam-scoped worker credential):
- `POST /api/v1/exams/:id/worker/check-results` `{ session_id, step, verdict: "pass"|"review"|"fail", reasons: string[], detector_version, attempt, started_at }` → moves `submitted` → passed / needs_review / failed (fail allows a retry while attempts < 3). `attempt` and `started_at` (server ms, exactly as listed in `/worker/state`) bind the verdict to one window: when they do not match the step's current attempt the server answers `409 STALE_VERDICT` and changes nothing, so a late retry for attempt 1 can never decide attempt 2. The worker treats every 409 as final (no retry).
- `GET /api/v1/exams/:id/worker/check-still?session_id=&step=id_face` → the ID still (JPEG, `Cache-Control: no-store`) while the step is `submitted`; 404 otherwise. Audited (`checks.worker_still_read`). Identity reasons: `id_match_ok|id_match_marginal|id_match_low`, `id_match:<cosine>`, `id_emb:<12-hex hash>`, `selfie_frames:<n>`, `identity_unchecked`.
- `GET /api/v1/exams/:id/worker/state` lists `gaze_calibration` (`in_progress` / `passed`) among a session's `checks` until the exam starts, each session's `risk`, and `baselines`: the slots the control plane holds for it (below: the kind, and `placement_reference:front` for the front camera's reference).
- Worker baselines (#113), so a restarted worker recovers what the checks produced. `PUT /api/v1/exams/:id/worker/baselines` `{ session_id, kind, data, detector_version, accepted_at?, camera? }` with
  - `identity_template`: `data` = base64 of 128 little-endian float32 (L2-normalised SFace template); accepted once `id_face` is `submitted` / `passed` / `needs_review`;
  - `head_pose`: `data` = `{ yaw, pitch, yaw_std, pitch_std, samples }`; accepted once `gaze_calibration` is `submitted` / `passed`;
  - `placement_reference`: `data` = `{ png_base64 (grayscale, ≤ 64 KB), frame_width, ignore_box: [x0,y0,x1,y1] | null }` and `accepted_at` = the session's current `placement_accepted_at` (0 before any acceptance); `camera` = `back` (default: the `phone-back` desk view) or `front` (the `phone-front` room view, #115); one per acceptance and camera (`409` otherwise).
  Template and pose are fixed once the exam started for the session (`409`). `GET /api/v1/exams/:id/worker/baselines?session_id=` → `{ session_id, baselines: [{ kind, camera?, data, detector_version, stored_at, attempt?, accepted_at? }], unreadable: [slot] }` (placement references always carry `camera`) (`Cache-Control: no-store`, audited `worker.baselines_read`). Both answer `409 SESSION_CLOSED` for an ended or blocked session. Stored encrypted (keyring purpose `worker-baseline`), never in console views; deleted when the session ends or the exam closes, on a redo of the source step and on erasure; listed in the candidate export.

Server events on the session timeline: `CHECK_STARTED`, `CHECK_SUBMITTED`, `CHECK_PASSED`, `CHECK_NEEDS_REVIEW`, `CHECK_FAILED`, `CHECK_APPROVED`, `CHECK_REDO`.
Check videos (#107): with clips enabled (`docs/clips-egress.md`), the control plane records the camera of the device doing `room_scan`, `desk_sweep`, `ear_check`, `placement` (phone) and `id_face` (laptop) with LiveKit Track Egress, from when the track is seen in the window until 2 s after the window closes (at most `CHECK_CLIP_MAX_SECONDS`); each attempt is recorded separately. Devices change nothing for this. Staff see the videos in the candidate page's "Recorded evidence" panel (`GET /api/v1/sessions/:id/evidence`).
Retention: evidence windows and videos of checks are kept like flag clips (`docs/privacy.md`). A candidate's export includes `prechecks.json` (every attempt: state, window, reasons, device notes, staff note, message); erasure deletes the session's check records and every `precheck_step` row (and legacy `precheck_result` rows).
