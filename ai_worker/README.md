# AI worker

Server-side, subscribe-only participant in an exam's LiveKit room (`python -m ai_worker --exam <id>`,
environment in `__main__.py`). It reports findings with evidence pointers; a person decides.

* **Tier 0** (every sampled frame, ~1 fps): face count (`faces.py`), rotating screen code
  (`screen_code.py`), phone placement (`placement.py`), speech (`vad.py`), pre-exam check
  verdicts (`prechecks.py`), and a frame watchdog (`stall.py`): `STREAM_STALLED` when a watched
  stream is muted beyond its grace period (12 s on the phone's desk view, where room-view glances mute it;
  2 s on the laptop camera, screen share and microphone, #128), is muted more than 30 % of the
  last 2 minutes over repeated short mutes (`muted_often`), sends nothing for its arrival limit
  during the exam (`no_frames`: 3 s on the laptop camera, 2 s on the microphone, 15 s on the desk
  camera and screen share), or trickles in far below its usual rate (`low_rate`, #133: a frame every
  few seconds). Missing frames are the watchdog's finding only (#154): they are never fed to the face
  count or the screen code, so a stalled, muted, starting or ending stream, or a media-server outage, is
  never `FACE_ABSENT` or `SCREEN_CODE_MISSING` (face samples more than 8 s apart are not one run; a gap of
  more than 8 s pauses the 45 s screen-code count). The watchdog belongs to the session and stream, so a republish (new track
  SID) keeps its history. A laptop microphone sending only digital silence (OS mute, hardware
  switch) for 60 s is `silent`; a quiet room's noise floor is not.
  A required stream (desk view: state `phone_camera`; laptop camera, screen share, microphone:
  `laptop_camera`, `screen`, `microphone`) not in the room at all for 20 s is `STREAM_STALLED` with
  `reason: missing` (`desk_view.py`, #124, #128). A stream that was live and then went away is the
  server's `STREAM_LOST`; while state says `desk_view_lost` / lists it in `streams_lost` the worker
  stays quiet, so one loss is reported once.
  A separate content check raises `STREAM_STALLED` with reason `dark` after 10 s of dark frames on
  the laptop camera or the phone's desk view (#121), and on the laptop camera only `frozen` when
  the picture stays static for 20 s against both the previous sample and one from 5-10 s before
  (noise-robust: synthetic noise or a brightness blip on a still is still static; a gap between
  samples under 60 s counts as unchanged time, #133) and `looped` when the candidate's central area
  repeats at a fixed period, also through noise, JPEG, VP8 or a shift of a pixel or two (#128, #133,
  #134). The desk view is never "frozen": a static desk at a
  low bitrate cannot be told from a still, and its rotating screen code covers a replay.
  Black frames from a camera privacy toggle also raise `FACE_ABSENT` / `SCREEN_CODE_MISSING`.
  Sessions whose laptop reports itself DEGRADED stay in the exam for the worker (`in_exam`).
  Flag stills persist with the SQLite outbox, so findings restored after a restart keep them.
* **Tier 0, laptop camera, continuous looking away, eyes and lips** (`tier1.TrackTier1.tier0`): every
  Tier 0 sample of a session in the exam (camera not muted) feeds the looking-away monitors with the head
  pose from the face count's own YuNet landmarks (free), so `LOOKING_AWAY_PATTERN` and
  `GLANCE_TARGET_PATTERN` no longer wait for a Tier 1 trigger. When the session's baseline has gaze
  angles, or the laptop microphone heard speech in the last 10 s, the sample also runs the face mesh
  (`facemesh.py`, ~6 ms): the eyes for gaze, the lips for `SPEECH_NOT_CANDIDATE` (`lips.py`). The mesh
  is shed first: it stops while the load governor holds Tier 1 at 0 (`tier0.mesh_shed`), and the head
  pose goes on. `AI_WORKER_MESH=0` keeps head pose only.
* **Desk view routine object pass** (`tier1.py`): each phone desk view gets an object pass every
  `AI_WORKER_DESK_OBJECTS_S` (30 s) from the objects bucket even when nothing triggers Tier 1; a pass that
  sees a phone, a book, two people or an extra screen asks for closer samples for 20 s so the 3-of-5 rule
  decides in seconds. Its object episodes then end by that rule, not when a trigger ends. Never while the
  desk view is muted (room-view glances).
* **Tier 1** (triggered and budgeted, `tier1.py`, #100): objects and people (`objects.py`),
  identity (`identity.py`), head pose (`headpose.py`), and the face mesh on every pose frame.
* **Load** (`health.py`, #154): Tier 0 first. Each camera loop checks every watched frame against the
  base sampling schedule; when Tier 0 falls short (or its loop is held up), the governor halves Tier 1's
  budget share each second, down to off (open pre-exam windows excepted), and raises it again by 0.1 a
  second while Tier 0 keeps its rate. Tier 1 work inside a Tier 0 sample is not charged to the Tier 0
  pacer. A shard whose light checks fall under 70 % of their samples, that had to shed Tier 1, or whose
  watchdog runs 2 s late, for 15 s, is *behind*: it says so with each state poll
  (`/worker/state?...&behind=1&tier0=0.42&tier1=0.00`) and the console shows "Automatic checks behind"
  until it has kept up for 30 s.

## The phone's two cameras (#115)

The phone app publishes two camera tracks, named by role, and the worker treats them as two views.
Since the 2026-12-11 product decision the phone stands beside the candidate with its screen facing
them: the **front** camera is the main (desk) view, so the candidate sees the preview and can aim it,
and the **back** camera looks away from them into the room. Older apps had it the other way round
and named the tracks by lens (`phone-back`, `phone-front`); those names keep their old roles.

| Track | Stream label | Tier 0 checks |
| --- | --- | --- |
| `phone-main` (front camera; `phone-back` or an unnamed camera track from an older app) | `phone:camera`, the desk view: candidate, desk, laptop screen | screen code, placement against the main view's reference, pre-exam phone checks (the room scan and desk sweep carry the back camera on this track while they run); Tier 1 objects |
| `phone-room` (back camera; `phone-front` from an older app) | `phone:front` (a legacy key name), the room view | face count: the camera looks away from the candidate, so a face in ≥ 2 of the last 4 samples of one run is `SECOND_PERSON` (detector `room_faces`, `details.view = room`); placement against the room view's own reference. No screen code, no pre-exam checks |

Most phones cannot stream both cameras at once: they show the room camera in glances of 3-5 s
every 45-120 s and keep its track muted in between (and mute the main track during a glance).
A muted track is not judged (the desk view's screen-code timer keeps running; 45 s covers a
glance). `PHONE_VIEW_CHANGED` needs 10 s of observed change: gaps and mutes stop that clock
without resetting it, and the first second after one is not judged. It is also raised when the view
differed for more than 30 % of the last 2 minutes over at least 2 stretches (`details.reason =
changed_often`, `changed_share`, #151): turned away and back again and again. A `SECOND_PERSON` run ends at
a mute or gap, and an open episode then ends at the last observation. Each view's reference is
stored separately (`camera: back|front`, see below: legacy slot names, `back` = main view, `front` = room view).

## Tier 1: when it runs

A session's camera tracks get Tier 1 only while at least one trigger holds:

| Trigger | Holds while |
| --- | --- |
| `episode` | any episode (Tier 0 or Tier 1) is open for the session |
| `risk` | the control plane's risk score for the session (`/worker/state` `risk`) is ≥ `AI_WORKER_TIER1_RISK` (4, the medium queue threshold) |
| `audit` | a random audit picked it: every 5 min each session in the exam is picked with probability `AI_WORKER_AUDIT_RATE` (0.05, about 1 in 20) and watched for 60 s |
| `precheck` | its `id_face` or `gaze_calibration` window is open (before the exam) |

Identity re-checks run on their own schedule (first 30-90 s into the exam, then every 10-20 min,
30-60 s after a miss, and at once when a face reappears or the face count changes, at most once
per 15 s: a trigger inside that gap is deferred to its end, never dropped). A check embeds every
face in view (up to 3): the best match decides, and an unknown face brings the next check to 30-60 s. Tier 1 frames go through two budgets, each shared fairly (with n tracks asking, each gets
at most one frame every n / budget seconds, and at most 2 fps alone): `AI_WORKER_TIER1_FPS`
(default 4 frames/s) for the object detector on every camera, and a separate budget for faces,
head pose and identity on laptop webcams only, so head pose keeps closely spaced samples however
many phone tracks are triggered. That pose budget scales with the sessions in the state:
`AI_WORKER_POSE_FPS_PER_TRACK` (default 0.75) per session, at least `AI_WORKER_POSE_FPS` (4) and
at most `AI_WORKER_POSE_FPS_MAX` (48). An open `id_face` or `gaze_calibration` window has priority
over routine sampling; a calibration window short of 5 head poses keeps collecting for up to 30 s,
and a session that still has no baseline is calibrated from its first 3 minutes in the exam (its
check verdict says `no_pose_baseline`). Frames over budget are skipped, never queued.

## Tier 1 detectors

| Finding | Camera | Rule |
| --- | --- | --- |
| `SECOND_PERSON` | phone, webcam | ≥ 2 people (score ≥ 0.5) in ≥ 3 of the last 5 Tier 1 samples; ends after 3 clean samples |
| `PHONE_ON_DESK` | phone, webcam | a cell phone (score ≥ 0.45) in ≥ 3 of 5. The companion phone films the scene, so on the phone camera any phone counts. On the webcam the companion phone can stand behind the candidate: a phone counts only if it covers ≥ 1 % of the frame and overlaps the candidate's (enlarged) person box |
| `BOOK_OR_PAPER` | phone, webcam | a book (score ≥ 0.45) in ≥ 3 of 5. **Loose paper is not a COCO class and is not detected**; staff review the desk sweep |
| `IDENTITY_MISMATCH` | webcam | 3 consecutive random re-checks with cosine similarity < 0.363 to the enrolled selfie; a later match ends it. No face: retried after a minute, nothing counted |
| `LOOKING_AWAY_PATTERN` | webcam | ≥ 4 excursions towards the same side (left, right, down) within 2 min, each ≥ 1.5 s beyond baseline + 2.5 σ (σ ≥ 4°). A turn that loses the face counts if it was sustained first and the face returns within 10 s. Samples further apart than 2.5 sampling intervals (≥ 3 s) break an excursion. Single glances never flag. No calibration baseline: never flags. Fed by Tier 0 (every sample) and Tier 1. With an eye reading and a baseline that has gaze angles, the gaze (head pose + the iris's place in the eye, `facemesh.gaze_angles`, σ ≥ 5°) is judged instead of the head: eyes-only glances count (`details.cue = eyes`), a head turned while the eyes stay on the screen does not |
| `GLANCE_TARGET_PATTERN` | webcam | ≥ 6 glances (one sample beyond the baseline is enough) within 10 min whose peak offsets lie within 12° of each other, spread over ≥ 3 min: the candidate keeps looking at one spot off the screen (a phone beside the laptop, notes). Details: direction, glances, mean offset (`yaw_deg`, `pitch_deg`), `span_s`. No baseline: never |
| `SPEECH_NOT_CANDIDATE` | webcam + laptop mic | in the last 10 s: ≥ 3 s of speech on the laptop microphone (`vad.py`), ≥ 5 mouth samples taken during it (face yaw ≤ 35°), and their mouth opening (inner-lip gap / mouth width, face mesh) spread < 0.05: speech while the candidate's lips stay still (someone off camera, audio playing). Ends when the lips move with the speech (spread ≥ 0.08 over the last 5 speech samples), 3 s after the last speech, or 5 s without a face. Evidence: camera and microphone tracks. Lips moving without sound is **not** flagged (master had no such rule; chewing and mouthing words cannot be told from it) |
| `EXTRA_SCREEN` | phone desk view, webcam | ≥ 3 of 5 samples show more laptops/TVs (score ≥ 0.5, ≥ 1 % of the frame) than the view should: the desk view films the candidate's own laptop (one allowed), the webcam sits on it (none allowed). COCO has no tablet class: a tablet counts only when called a laptop or TV. A remote is not flagged |

When the trigger ends, open Tier 1 object episodes close at the last observation (the worker
stopped looking, so it cannot say more). Findings carry `detector.version` = worker version +
model tag (e.g. `0.1.0+nanodet-int8`) and a few plain `details` (people count, direction and
number of excursions, similarity). Weights and combination boosts: `server/src/triage.ts` (`RISK`).

The worker may only report the types in `WORKER_FINDING_TYPES`. The control plane adds its own
findings to the same queue (`server/src/signals.ts`): laptop integrity hints, exam-page signals,
stream and device loss, and, when this worker stops polling `/worker/state` for over 30 s during
a live exam, an exam-wide alarm. Polling `/worker/state` is the worker's heartbeat.

**Pre-exam `id_face`.** During the window the worker embeds the candidate's face in each Tier 1
frame (the ID card's printed photo, a face less than half the area of the largest one, is not
counted as a second person). When the step is submitted it fetches the ID still once
(`GET /worker/check-still`, audited), takes the card's face (the smaller one; a lone face only if
it is under 30 % of the frame height), and compares it with the selfie frames (median cosine).
`pass` needs ≥ 0.363 + 0.05; anything else is `review`; identity never turns a step into `fail`.
Reasons: `id_match_ok|id_match_marginal|id_match_low`, `id_match:<similarity>`,
`id_emb:<12-hex one-way hash>`, `selfie_frames:<n>`. Models missing: `identity_unchecked`.

**Head-pose baseline.** Yaw and pitch from YuNet's five landmarks with `cv2.solvePnP` (SQPnP)
against a generic 3D face; the per-session median and spread over the `gaze_calibration` window
(nine dots on the screen) is the baseline. A worker that missed the window has no baseline for
that session and does not flag looking away.

**Restarts and biometric data (#113, DPDP).** The baselines a session's checks produce (the
enrolled template, the head-pose baseline and each phone camera's placement reference, `baselines.py`) are
kept by the control plane, not by the worker: the worker PUTs each one to
`/api/v1/exams/:id/worker/baselines` as soon as it derives it, and before joining the room (and for
any session the state lists with baselines it lacks) GETs them back. So a restarted worker keeps
re-checking identity and looking-away against the same references, and compares the phone with
the view accepted before the restart instead of re-baselining on whatever the camera shows now (a
phone reconnect also reuses the stored reference). The control plane encrypts them at rest with
`WORKER_BASELINE_KEY` and deletes them when the session ends or the exam closes. In the worker they
live in memory only (never logged or written to disk) and are dropped when the session leaves
`/worker/state`, when the exam closes and when the worker stops. See `docs/privacy.md`.

## Models

Downloaded from [opencv_zoo](https://github.com/opencv/opencv_zoo) at commit
`f12e12798e8314f7c074a6656816c048dcc95b7a` (Git LFS) into `AI_WORKER_MODEL_DIR` or
`.local/models/`. Never committed. Each file is used only if its SHA-256 equals the LFS object id
pinned in `models.py`; a missing or altered file switches its detector off (logged once).

| File | SHA-256 | Used for |
| --- | --- | --- |
| `face_detection_yunet_2023mar.onnx` | `8f2383e4dd3cfbb4553ea8718107fc0423210dc964f9f4280604804ed2552fa4` | faces + landmarks (Tier 0, head pose, identity) |
| `face_recognition_sface_2021dec.onnx` | `0ba9fbfa01b5270c96627c4ef784da859931e02f04419c829e83484087c34e79` | identity (128-d features) |
| `object_detection_nanodet_2022nov_int8.onnx` | `8dd32b85f2d273e9047f1d6b59e0b2fd008b1076338107bb547ac28942cdf90b` | objects (default) |
| `object_detection_yolox_2022nov.onnx` | `c5c2d13e59ae883e6af3b45daea64af4833a4951c92d116ec270d9ddbe998063` | objects (`AI_WORKER_OBJECT_MODEL=yolox`) |
| `face_landmark.tflite` | `c603fa6149219a3e9487dc9abd7a0c24474c77263273d24868378cdf40aa26d1` | face mesh (468 points): lips and eyes (`facemesh.py`). MediaPipe (Apache-2.0), google-ai-edge/mediapipe commit `e6c19885c6d3c6f410c730952aeed2852790d306` (tag v0.8.9), read with `cv2.dnn.readNetFromTFLite` |

The face mesh is not from opencv_zoo (it has no face-landmark model): `tools/fetch-worker-models.py`
downloads it from the pinned MediaPipe commit (`models.MODELS["facemesh"].url`). MediaPipe's attention
variant, which adds iris points, uses custom TFLite ops OpenCV cannot load, so the iris is found as the
darkest part of the eye opening the mesh outlines.

The int8 YOLOX export loads in OpenCV 5.1 but returns all-zero scores, so the fp32 file is
pinned. Download (bash):

```bash
C=f12e12798e8314f7c074a6656816c048dcc95b7a
Z="https://media.githubusercontent.com/media/opencv/opencv_zoo/$C/models"
mkdir -p .local/models && cd .local/models
curl -fsSLO "$Z/face_detection_yunet/face_detection_yunet_2023mar.onnx"
curl -fsSLO "$Z/face_recognition_sface/face_recognition_sface_2021dec.onnx"
curl -fsSLO "$Z/object_detection_nanodet/object_detection_nanodet_2022nov_int8.onnx"
curl -fsSLO "$Z/object_detection_yolox/object_detection_yolox_2022nov.onnx"   # optional
curl -fsSLO "https://raw.githubusercontent.com/google-ai-edge/mediapipe/e6c19885c6d3c6f410c730952aeed2852790d306/mediapipe/modules/face_landmark/face_landmark.tflite"
sha256sum *.onnx   # compare with the table
```

Only OpenCV (`cv2.dnn`, `FaceDetectorYN`, `FaceRecognizerSF`) and numpy are needed.

## Benchmark

`python -m ai_worker.bench [--threads N]`: median time per 640x480 frame. Measured on an
Intel Core 11th gen (Tiger Lake, 4 cores / 8 threads), OpenCV 5.1.0:

| Detector | 8 threads | 1 thread |
| --- | --- | --- |
| Tier 0 face count (YuNet at 320 px) | 2.7 ms (368 fps) | 4.6 ms (218 fps) |
| YuNet 640x480 (landmarks) | 8.6 ms (117 fps) | 16.3 ms (62 fps) |
| SFace embedding | 7.5 ms (133 fps) | 23.1 ms (43 fps) |
| Head pose (solvePnP) | 0.09 ms | 0.09 ms |
| NanoDet-Plus int8 (416) | 22.6 ms (44 fps) | 31.5 ms (32 fps) |
| YOLOX-S fp32 (640) | 125 ms (8 fps) | 340 ms (2.9 fps) |
| Face mesh (192 px TFLite, rotated crop) | 3.0 ms | 3.5 ms |
| Eyes + mouth from the mesh | 0.75 ms | 0.35 ms |
| Tier 0 laptop sample: face count + head pose | 4.5 ms | 5.8 ms |
| Tier 0 laptop sample: + face mesh, eyes, lips | 8.4 ms | 15.9 ms |

Tier 0 looking away adds about 1 ms per laptop-camera sample (head pose from YuNet's own points):
for 50 sessions at one sample a second, about 50 ms of one core per second. The face mesh adds about
10 ms per sample on one core, only for sessions whose baseline has gaze angles or whose microphone
heard speech in the last 10 s; for all 50 at once that is half a core, which is why the load governor
sheds it first (`tier0.mesh_shed`). On a real 640x480 webcam (20 s, one thread, `cv2.CAP_DSHOW`) the
medians were: face count 6.7 ms, head pose 0.3 ms, mesh 5.0 ms, eyes and mouth 0.9 ms, the whole Tier 0
sample 10.2 ms (p90 21 ms), NanoDet 50 ms.

A webcam Tier 1 frame (NanoDet + YuNet + pose) costs about 30-50 ms on one core, so the default
budget of 4 frames/s uses roughly 15-20 % of one core whatever the number of candidates.
