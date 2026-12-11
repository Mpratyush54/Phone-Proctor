# Master parity: original app (`origin/master`) vs rebuild (`phase0/hardening`)

Audit date: 2026-12-11. Read-only. Sources: `origin/master` (Python app, `docs/Software_Design_Document.md`, `VISION.md`, master `server/`, `admin/`, `agent/`), `phase0/hardening` (`server/`, `ai_worker/`, `desktop/`, `admin/`), `exam-protector-mobile` `origin/master` vs `origin/phase0/hardening`, and the WIP branches `fix/lockdown-vdesktop-closeapps` and `feat/desktop-integrity-audit`.

I checked each "Present" row against the code that implements it, not against keyword hits. Rows marked (unverified) are inferred from file structure only.

Known intentional changes (marked **Changed**): detection moved to the server (`ai_worker`, laptop streams via LiveKit); the laptop app is now Rust and Tauri; the LAN TCP/UDP server is replaced by the cloud server; there is no full recording (clips around flags and pre-exam check videos only); AI never auto-fails (a person reviews). The user decided on 2026-12-01 to **restore** the phone microphone and the laptop-vs-phone audio comparison, so those rows are Missing, not Changed.

## Summary

83 feature rows: **38 Present** (several are stronger than master or new), **13 Partial**, **17 Missing**, **9 Changed** (on purpose), **6 WIP-only** (on an unmerged branch only).

Of the 17 Missing, 5 were never live on master either: they were standalone modules (isolation forest, cheat predictor, fusion baselines) or planned in the SDD (speaker diarization, blink). The Missing rows that hurt exam integrity most are:
- the phone microphone and the laptop-vs-phone audio comparison;
- iris gaze;
- lip movement and the "external voice" rule;
- phone-view head turn and 3D triangulation;
- extra laptop/TV detection.

The single most important finding: **the Tauri desktop app cannot perform the laptop pre-exam checks** (`id_face`, `gaze_calibration`, `voice_sample`). It also does not publish its webcam or microphone before the exam starts. Every exam that requires these steps (the default) is stuck at "Before your exam" until staff approve each step blind. Details are in [Prechecks chain findings](#prechecks-chain-findings).

## Feature table

Status values: Present / Partial / Missing / Changed / WIP-only (only on an unmerged branch). Size: S < 1 day, M a few days, L a week or more.

### Laptop vision (master `screen/proctor_thread.py` pipeline -> rebuild `ai_worker`)

| Feature (master) | Rebuild location | Status | What is missing | Size | Real device |
|---|---|---|---|---|---|
| Face count: no face / multiple faces (`face/face_detect.py:FaceDetector.detect`, `rules/rule_engine.py:evaluate_faces`) | `ai_worker/faces.py:FacePresenceMonitor` (FACE_ABSENT, MULTIPLE_FACES), YuNet, Tier 0 ~1 fps | Present | - | - | no |
| Head pose yaw/pitch (`gaze/head_pose.py`, solvePnP) | `ai_worker/headpose.py:head_pose` (5 YuNet landmarks, SQPnP) | Present | Only 5 landmarks instead of 468 mesh points, so less precise | - | no |
| Personal calibration baseline, look away beyond baseline (`proctor_thread.run` calib stages 0-7, YAW 35 / PITCH 30 deviation) | `headpose.py:Baseline` + `LookingAwayMonitor` (LOOKING_AWAY_PATTERN), baseline from `gaze_calibration` window; fed by every Tier 0 sample (`tier1.py:TrackTier1.tier0`, feat/worker-detectors) | Present (updated) | Continuous since feat/worker-detectors (Tier 0, YuNet-320 landmarks, governed by health.py). Still never flags without a baseline; with today's desktop there is no calibration window (see prechecks), only the in-exam 3-minute fallback | - | no |
| Iris gaze direction (`gaze/gaze_estimator.py:GazeEstimator.estimate`, iris ratio, GAZE_AWAY) | `ai_worker/facemesh.py` (MediaPipe Face Mesh, pinned TFLite; iris = darkest part of the eye opening), gaze = head pose + eyes, judged against a calibrated gaze baseline (`headpose.py`, `details.cue = eyes`) | Partial (feat/worker-detectors) | No iris model (the iris variant needs TFLite ops OpenCV cannot load); thresholds not yet tuned on real candidates; sessions calibrated without the mesh use the head only | S | yes |
| Eye aspect ratio / blink (`ai/cheat_predictor.py:_eye_aspect_ratio`; `eyes/ear.py` empty on master) | none | Missing | Only existed as a training feature on master; low priority | S | no |
| Lip movement / speaking (`ai/lip_reading.py:LipFeatureExtractor.process`, MAR heuristic + CNN-LSTM) | `ai_worker/facemesh.py:mouth_opening` (inner-lip gap / mouth width, 468-point mesh) + `ai_worker/lips.py` spread over speech samples (master's variance heuristic; no CNN-LSTM) | Partial (feat/worker-detectors) | No learned lip model; thresholds set on drawn faces, not real speakers | S | yes |
| Confidence engine VAD+lip+gaze (`ai/confidence_engine.py:evaluate`, EXTERNAL VOICE) | `ai_worker/lips.py:LipSyncMonitor` (SPEECH_NOT_CANDIDATE: laptop-mic speech while the lips stay still), `triage.ts` combo with SECOND_PERSON (queues) | Present (feat/worker-detectors) | "Lips moving without sound" not flagged (master had no such rule either) | - | yes |
| Object detection: phone, book (`ai/object_detector.py:ObjectDetector.detect`, YOLOv8n every 30 frames on the phone feed) | `ai_worker/objects.py:ObjectMonitor` (PHONE_ON_DESK, BOOK_OR_PAPER, SECOND_PERSON, EXTRA_SCREEN), NanoDet, phone and webcam; the desk view also gets a routine pass every 30 s (`AI_WORKER_DESK_OBJECTS_S`) with a 20 s confirmation burst on a hit | Present (feat/worker-detectors) | Webcam objects still Tier 1 only; master ran every 30th phone frame (~1 s), the routine pass is every 30 s by budget | - | no |
| Extra laptop / TV / remote (`object_detector.py` RESTRICTED_ITEMS, ALLOWED_ONE count >= 2) | `objects.py` EXTRA_SCREEN (laptop/tv beyond one on the desk view, any on the webcam) | Partial (feat/worker-detectors) | Remote not flagged (mostly a misnamed phone or pen); tablets only when detected as laptop/tv | - | no |
| Webcam frozen / tamper (`camera/webcam.py:check_tampering`) | `ai_worker/stall.py:ContentMonitor` (STREAM_STALLED frozen, looped) | Present | - | - | no |
| Camera covered / dark (SDD 11.1 brightness) | `stall.py:ContentMonitor` dark; FACE_ABSENT | Present | - | - | no |
| Choose a physical camera, refuse virtual ones (`camera/webcam.py:_select_physical_camera`, BLOCKED_KEYWORDS) | `desktop/src-tauri/src/platform.rs:95` opens `CameraIndex::Index(0)`; `pp-core/src/integrity.rs:match_virtual_cameras` reports VIRTUAL_CAMERA | Partial | Detection only; it still streams whatever camera is index 0, which may be OBS/DroidCam | S | yes |
| Continuous identity (SDD 12.4, planned) | `ai_worker/identity.py:IdentityMonitor` (SFace, IDENTITY_MISMATCH) | Present (new) | - | - | no |
| Violation stills (`utils/logger.py:EventLogger.log` frame) | `ai_worker/stills.py:StillSink`, server `stills.ts` | Present | - | - | no |
| METRICS stream ~2 Hz for training (`proctor_thread.run` "c0") | none | Missing | No per-frame metrics are kept for model training (privacy choice not documented) | M | no |
| Candidate-facing live dashboard with 3D head viz (`screen/safe_browser.py:update_gaze_viz`, `assets/dashboard.html`) | none (candidate sees exam UI only) | Changed | - | - | no |

### Phone camera, room and triangulation

| Feature (master) | Rebuild location | Status | What is missing | Size | Real device |
|---|---|---|---|---|---|
| Phone side-view face = head turned toward phone (`proctor_thread.run` "A. Continuous Side-Angle Monitoring") | `headpose.py:GlanceTargetMonitor` (GLANCE_TARGET_PATTERN: >= 6 glances at one spot off the screen over >= 3 min, from the webcam's head pose/gaze) | Partial (feat/worker-detectors) | Says the candidate keeps looking at one spot, not that it is the phone; no signal from the phone's own view of the head | M | yes |
| 3D gaze triangulation webcam + phone (`fusion/gaze_triangulation.py:GazeTriangulator.triangulate`, "looking at phone region") | none | Missing | No geometry, no LOOKING_AT_PHONE. Needs phone pose relative to laptop (placement still + screen code could anchor it) | L | yes |
| Pre-exam room baseline (`analysis/room_scan.py:RoomScanner.feed_baseline_frame/build_baseline`) | `ai_worker/prechecks.py` room_scan (optical-flow coverage >= 300 deg, loop closure, faces <= 1) | Present (different) | Baseline objects/people are not stored for later comparison. See prechecks findings for whether it works | - | yes |
| In-exam room re-scan vs baseline: new object, second person, scene change (`RoomScanner.scan_frame`) | `faces.py:RoomPeopleMonitor` (phone room-view glances, back camera since 2026-12-11, SECOND_PERSON), `placement.py:PlacementMonitor` (PHONE_VIEW_CHANGED) | Partial | No "new object in room vs baseline"; objects only Tier 1 on the back camera | M | yes |
| Re-scan after an outage | `server/src/prechecks.ts:requireRescan` (room_scan + placement after `rescan_after_offline_seconds`) | Present (new) | - | - | yes |
| Phone video stream to laptop (`network/webrtc_manager.py`, `network/server.py`) | LiveKit tracks `phone-main` (front camera, desk view), `phone-room` (back camera, room view); `phone-back`/`phone-front` from older apps (`ai_worker/service.py:_track_subscribed`) | Changed | - | - | yes |

### Audio

| Feature (master) | Rebuild location | Status | What is missing | Size | Real device |
|---|---|---|---|---|---|
| Laptop mic VAD (`ai/audio.py:AudioMonitor._check_vad`, Silero) | `ai_worker/vad.py:SpeechMonitor` (SPEECH_DETECTED), `desktop/crates/pp-media/src/microphone.rs` | Present | - | - | yes |
| Whisper detection (SDD 12.5) | `vad.py:VoiceActivity.whisper_like` | Present (new) | - | - | no |
| Silent / muted mic | `stall.py:SilenceMonitor` | Present (new) | - | - | no |
| Phone microphone level (`network/server.py:_on_webrtc_audio`, `latest_phone_audio_level`) | none: rebuild mobile manifest removes RECORD_AUDIO (see Phone app table) | Missing (restore decided 2026-12-01) | Phone must publish a mic track or a level stream; server/worker must consume it | M | yes |
| Laptop vs phone audio comparison, "noise at PC not on phone" and reverse (`proctor_thread.run` "Audio Comparison Logic", threshold 0.2/0.05) | none | Missing (restore decided) | Needs both mic streams in the worker, time-aligned RMS/VAD comparison, new finding type in `triage.ts` WORKER_FINDING_TYPES | M | yes |
| Recording on speech + transcription (`AudioMonitor._async_save_transcribe`, Google STT off by default) | none | Changed (privacy; no full recording) | - | - | no |
| Speaker enrolment / diarization (SDD 12.5 planned) | `voice_sample` check only confirms >= 1 s of speech | Missing (planned on master) | No voice embedding from the sample | L | no |
| Beacon sync laptop speaker -> phone mic | `prechecks.ts` `beacon_sync` (laptop report only) | Partial | Phone mic does not exist, so nothing hears it | M | yes |

### Laptop system integrity and lockdown

| Feature (master) | Rebuild location | Status | What is missing | Size | Real device |
|---|---|---|---|---|---|
| Focus loss / Alt-Tab (`screen/focus_check.py:FocusMonitor.check_focus`) | `desktop/crates/pp-core/src/workspace.rs`, exam page `focus_lost` signal, `server/src/signals.ts` EXAM_WINDOW_LEFT | Present | - | - | yes |
| Multi-monitor (`screen/monitor_check.py`, `hardware_monitor.py` PnP monitors) | `pp-core/src/integrity.rs` monitor_count -> MULTI_MONITOR; pp-lockdown covers other monitors | Present | - | - | yes |
| Fullscreen, always-on-top, key blocking, Esc ignored (`screen/safe_browser.py:SafeBrowser`, `keyPressEvent`) | `desktop/crates/pp-lockdown` (Windows LL hook + topmost + foreground; macOS kiosk + event tap; Linux X11 grab; Wayland unsupported) | Present (stronger) | Wayland: no lock | - | yes |
| Navigation whitelist (`SecurePage.acceptNavigationRequest`) | `desktop/src-tauri/src/exam_window.rs:46` on_navigation, on_new_window deny | Present | - | - | no |
| Screen-capture exclusion | `pp-lockdown/src/windows.rs:554` WDA_EXCLUDEFROMCAPTURE, HIDDEN_OVERLAY hint | Present (new) | - | - | yes |
| VM detection (VISION 8) | `integrity.rs:hypervisor_hint` -> VM | Present | - | - | yes |
| Remote-control tools (`advanced_monitor.py` BLACKLIST teamviewer/anydesk, RDP/VNC ports 3389/5900) | `integrity.rs` REMOTE_NAMES + remote_session -> REMOTE_CONTROL | Partial | Ports check only in WIP `feat/desktop-integrity-audit` (`audit.rs` REMOTE_PORTS) | S | yes |
| Blocked apps running: browsers, chat, meeting, recorders (`proctor_thread._async_process_scan` blocklist, `advanced_monitor.BLACKLIST_PROCESSES`) | `feat/desktop-integrity-audit:desktop/crates/pp-core/src/audit.rs` BLOCKLIST | WIP-only | Merge the branch; `server/src/signals.ts` changes on that branch turn it into findings | M | yes |
| Running-app signature audit (`advanced_monitor.get_file_signer`, `get_running_process_details` trusted signers) | `feat/desktop-integrity-audit` `audit.rs` (Authenticode via native API) | WIP-only | Merge; macOS/Linux report `unknown` | M | yes |
| Script engines running (`advanced_monitor.scan_active_connections` cmd/powershell/wscript/autohotkey) | `feat/desktop-integrity-audit` `audit.rs` Category::Script | WIP-only | Merge | S | yes |
| Hardware: Bluetooth/virtual audio devices, capture cards, USB storage (`screen/hardware_monitor.py:_run_checks`) | `feat/desktop-integrity-audit` `audit.rs` | WIP-only | Merge | M | yes |
| Close other apps before exam (user requirement; master only had a disabled CMD:KILL) | `fix/lockdown-vdesktop-closeapps:desktop/crates/pp-lockdown/src/apps.rs`, `src-tauri/src/apps.rs` (WM_CLOSE, Windows only) | WIP-only | Merge; macOS/Linux no-op | M | yes |
| Block virtual-desktop switching | `fix/lockdown-vdesktop-closeapps` `vdesktop.rs` | WIP-only | Merge | S | yes |
| Network: per-process connection audit, DNS queries for chegg/chatgpt, packet sniffing (`network/advanced_monitor.py`) | `desktop/crates/pp-netlock` (WFP/nftables/pf allow-list: only exam server, LiveKit, DNS to system resolvers) | Changed (blocking replaces sniffing) | When an exam does not require the lock there is no network visibility at all | - | yes |
| Hotspot SSID whitelist (`network/integrity_monitor.py:check_hotspot`) | `pp-netlock/src/hotspot.rs` + `server/src/network.ts:hotspotVerdict` (phone vs laptop BSSID/SSID, NOT_ON_HOTSPOT, start refused) | Present (stronger) | - | - | yes |
| Device count on hotspot (`integrity_monitor.check_device_count`, ARP) | `hotspot.rs:count_peers` -> HOTSPOT_EXTRA_DEVICES | Present | - | - | yes |
| Data spike (`integrity_monitor.check_data_spike`) | `network.ts` NETWORK_DATA_SPIKE | Present | - | - | yes |
| Clipboard | `desktop/src/shared/guard.ts`, CLIPBOARD_ATTEMPT | Present (new) | - | - | no |

### Phone app (exam-protector-mobile)

Master phone app was LAN-only (WebSocket :5000, TCP :5001), with no native code. It never had proximity/light sensors, AppState detection, hotspot telemetry, kiosk mode, or any pre-exam checks; `LockdownService.startMonitoring` just started on connect.

| Feature (master, exam-protector-mobile) | Rebuild location | Status | What is missing | Size | Real device |
|---|---|---|---|---|---|
| UDP discovery / subnet scan / manual IP (`discovery.js:discoverServer`, `utils/networkScanner.js`) | `PairScreen.js`, `ScannerScreen.js`, `pairingUri.js` (QR/code to server) | Changed | - | - | yes |
| WS control socket to laptop, commands WEBRTC_ANSWER / START_WS_FRAMES / SET_CAMERA (`App.js:99-111`) | `PhoneSession.js` (HTTPS polling of server) | Changed | No server-commanded camera switch | S | yes |
| Camera video (`WSFrameService.js:_captureAndSend`, ~5 fps JPEG) | `media/PhoneMediaEngine.kt` (LiveKit `phone-main` front / `phone-room` back, dual or glances) + snapshot fallback | Present (better) | - | - | yes |
| Microphone audio (`WebRTCService.js:start`, getUserMedia audio) | none: `android/app/src/main/AndroidManifest.xml:18` removes RECORD_AUDIO, `:16` FOREGROUND_SERVICE_MICROPHONE, `:20` MODIFY_AUDIO_SETTINGS | Missing (restore decided 2026-12-01) | Manifest, LiveKit audio track, consent notice text, server policy for `phone:microphone` | L | yes |
| Audio level RMS in telemetry (`LockdownService.js:startMonitoring`) | none | Missing | Same as mic | M | yes |
| Accel/gyro telemetry (`TelemetryService.js`, 2 Hz) | `PhoneSensorSession.js` -> `POST /sessions/{id}/phone-sensors`, `PhoneSensorsModule.kt` | Present (changed transport, per-second features) | - | - | yes |
| Lockdown packet acc/gyro/mag/audioLevel/networkState/touchCount (`LockdownService.js:sendTelemetry`) | `PhoneSensorFeatures.js:extractFeatures`, enabled by server `sensors_enabled` | Partial | No audioLevel, touchCount, network type | S | yes |
| PHONE_LIFTED / PHONE_SHAKING on device (`LockdownService.js:detectMotionAnomaly`) | features judged on server (PHONE_MOVED) | Changed | - | - | yes |
| Magnetometer | `PhoneSensorFeatures.js:77-87` (change from 3 s baseline) -> MAGNETIC_ANOMALY | Present | - | - | yes |
| TOUCH_DETECTED (`App.js:117-124`, `LockdownService.reportTouch`) | none | Missing | Touches on the phone during exam not reported | S | no |
| NETWORK_SWITCH alert (`LockdownService.js` NetInfo) | `NetworkStatus.js` display only | Missing | Not reported to server | S | yes |
| Proximity, light | `PhoneSensorsModule.kt:156-160` | Present (new) | - | - | yes |
| Hotspot banner (`ConnectScreen.js:87-113`) | phone-network report to `server/src/network.ts:notePhoneNetwork` (tethering, SSID/BSSID) | Present (unverified on phone side) | - | - | yes |
| Leaving app / screen off / split screen | `LeaveDetector.js`, `WindowStateModule.kt` | Present (new) | - | - | yes |
| Screenshot block | `MainActivity.kt:17` FLAG_SECURE | Present (new) | - | - | yes |
| Phone pre-exam checks (room_scan, desk_sweep, ear_check, placement) | `src/services/PrecheckSession.js`, `src/screens/PrecheckScreen.js` | Present with bugs | See prechecks findings | M | yes |

### Phone lockdown and sensors (server side, SDD 12.6)

| Feature (master SDD 12.6) | Rebuild location | Status | What is missing | Size | Real device |
|---|---|---|---|---|---|
| Accelerometer: phone picked up / moved | `server/src/phone-sensors.ts`, `signals.ts:1368` PHONE_MOVED | Present (server) | Depends on phone sending telemetry (see phone table) | - | yes |
| Proximity: phone to ear | `signals.ts:1369` PHONE_TO_EAR | Present (server) | as above | - | yes |
| Light: covered / pocket | `signals.ts` PHONE_COVERED | Present (server) | as above | - | yes |
| Magnetometer: near another device | `signals.ts` MAGNETIC_ANOMALY | Present (server) | as above | - | yes |
| Sensors unavailable | PHONE_SENSORS_UNAVAILABLE | Present (new) | - | - | yes |

### Control plane, review and ML (from the master control-plane audit)

| Feature (master) | Rebuild location | Status | What is missing | Size | Real device |
|---|---|---|---|---|---|
| Consent gate (`agent/consent.py`) | `pp-core/src/consent.rs`, `server/src/consent-gate.ts` | Present (stronger) | - | - | no |
| Offline event WAL (`agent/wal.py`) | `pp-core/src/journal.rs` (SQLite, HMAC tamper evidence) | Present | - | - | yes |
| Command receipts, EXAM_START/PAUSE/RESUME/END, KICK, WARN | `pp-core/src/lifecycle.rs:242-332`, `server/src/store.ts` acceptCommand | Present | - | - | yes |
| REQUEST_CLIP / UPDATE_POLICY / STOP_LIVE | `lifecycle.rs:333` refuses them | Partial | Mid-exam policy update not pushed to the laptop | S | no |
| Packaging, signed manifest, rollback (`agent/packaging.py`) | `tools/build-desktop.py`, release SHA256SUMS, `integrity.rs:app_integrity` | Partial | Installers unsigned; no client manifest verification; no rollback | M | yes |
| Ring buffer / pre-event footage (`agent/ring_buffer.py`, `evidence.py`) | `server/src/clips.ts` (egress starts at the flag) | Changed | No lead-in before the flag | M | yes |
| Score fusion (`fusion/score_fusion.py`) | `server/src/triage.ts:riskScore` + COMBOS | Changed | - | - | no |
| Rule baselines / evidence quality / logistic priority (`fusion/baselines.py`) | none (file unchanged and unused) | Missing (unwired on master too) | evidence_quality and calibrated priority | M | no |
| Calibrated ranker with review budget (`fusion/ranker.py:rank`) | `triage.ts:orderItems` (tier, escalation, age) | Partial | No score sort, no calibrated probabilities, no budget cutoff | M | no |
| Shadow scoring (`fusion/shadow.py`, `server store.ts:shadowScore`) | `server/src/store.ts:2082` | Partial (dead) | Reads `gaze_h`/`face_count` the Rust laptop never sends; nothing reads output | M | no |
| Isolation Forest session anomaly (`ai/ml_model.py`, `observable_summary._diagnostic_novelty`) | none | Missing | No anomaly model anywhere (`docs/Isolation_Forest_Documentation.md` still describes it) | M | no |
| Cheat predictor realtime (`ai/cheat_predictor.py`) | none | Missing (never live on master) | Must stay advisory | M | no |
| Session report FINAL_REPORT (`analysis/session_analyzer.py`) | `triage.ts:aiSummary`, `ai_summary` in GET /sessions/:id (per finding type: episodes, open, time, top confidence; risk) | Partial (feat/worker-detectors) | No console view or export of the summary yet | S | no |
| data_ml tables, model registry, retraining (SDD 10, 12.7) | tables exist; nothing writes them | Partial | No dataset export or retraining pipeline | M | no |
| Appeals, two-reviewer, legal hold, platform health, live grid, review pages | `server/src/app.ts`, `admin/src/pages/*` | Present (richer) | - | - | no |

## Prechecks chain findings

End-to-end chain: device `start` -> server opens window (`server/src/prechecks.ts:startCheck`) -> device `complete` -> server records window, decides by verifier (`completeCheck`, `prechecks.ts:319-360`) -> worker sees the window in `/worker/state` (`workerChecks`, `prechecks.ts:506`), records observations from the LiveKit track while `watching`, evaluates after the window closes (`ai_worker/prechecks.py:evaluate`) and posts `/worker/check-results` -> console shows state, window and still (`admin/src/components/ChecksPanel.tsx`) and staff approve/redo. Exam start needs every required step `passed` (`prechecks.ts:155-167`).

| Step | Device side | Server | Worker | Works end to end? |
|---|---|---|---|---|
| `pair_phone` | phone | passes on LiveKit phone camera live (`notePhoneCameraLive`) | - | Yes, if LiveKit configured |
| `id_face` | laptop checks screen (feat/desktop-prechecks) | worker verifier; never auto-passes (`workerVerdict`, `prechecks.ts:377-381`) | face count + ID-vs-selfie (Tier 1) | Yes on feat/desktop-prechecks (real run: needs_review) |
| `gaze_calibration` | laptop checks screen (9 dots) | min 8 s window | face share + head movement | Yes on feat/desktop-prechecks (real run: passed) |
| `voice_sample` | laptop checks screen (read aloud, mic consent) | min 3 s window | >= 1 s speech on laptop mic | Yes on feat/desktop-prechecks (real run: verdict reached) |
| `room_scan` | phone, back camera, >= 20 s or 340 deg gyro | worker verifier | optical-flow pan >= 300 deg, loop closure, faces <= 1 | Only with LiveKit + worker running; fragile (bugs below) |
| `desk_sweep` | phone, >= 10 s | **staff only**, always `needs_review` (`prechecks.ts:333`) | none (objects "later") | Never passes without staff |
| `ear_check` | phone, 2 x 4 s prompts | **staff only**, always `needs_review` | none ("Tier 1 later") | Never passes without staff; UX broken |
| `placement` | phone, still + window | worker verifier | QR screen code + face in same frame | Likely yes, if worker runs |

Concrete bugs and gaps:

1. **Fixed on feat/desktop-prechecks (2026-12-11):** guided checks screen (`desktop/src/main/Checks.tsx`, controller `check_*` commands, `pp-core/src/prechecks.rs`); real-device run `desktop/e2e/prechecks-real.mjs` got worker verdicts for all three steps. Was: **Laptop checks are not implemented in the desktop app.** `desktop/crates/pp-core/src/api.rs:147` has only `GET /desktop/:id/checks`; there is no `start`/`complete` call anywhere under `desktop/`. `desktop/src-tauri/src/controller.rs:547-568` only shows "Finish these checks: id face (on this laptop) ..." and polls. The Python laptop app on the same branch (`agent/prechecks.py`, `LAPTOP_STEPS`) had this UI; it was not ported. Effect: with the default policy (all steps required) a candidate can never start without staff approving `id_face`, `gaze_calibration` and `voice_sample` blind. Size M-L.
2. **Fixed on feat/desktop-prechecks:** `media.rs` publishes the webcam (and the microphone for `voice_sample`, with its consent) while a laptop check window is open (`gateway::precheck_capabilities`). Was: **The laptop publishes no media before the exam.** `desktop/src-tauri/src/media.rs:96-106` `should_publish` needs `desired == State::InExam`. Even after item 1 is fixed, the worker never sees the webcam or mic during the laptop check windows: it would always answer `review` (`no_frames`, `no_audio`) or time out to `worker_timeout` after 2 min (`prechecks.ts:31`, `checksTick`). The head-pose baseline then never exists, so LOOKING_AWAY_PATTERN falls back to the in-exam 3-minute calibration. Fix: publish camera (and mic for voice_sample) while a laptop check window is open. Size M.
3. **`ear_check` and `desk_sweep` have no automated verification.** `prechecks.ts:52-53` `verifier: "staff"`; `completeCheck` returns `needs_review` with `staff_review_required` (`prechecks.ts:333`). The phone then shows "Needs review", which candidates read as "not working". `ai_worker/prechecks.py:WORKER_STEPS` does not include them. Size M each (ear: head-pose yaw on the phone back camera + ear/earbud detection; desk: Tier 1 objects over the window).
4. **Staff have no evidence for staff-only steps unless clips are on.** Check videos are recorded only with `CLIPS_ENABLED=true` (`server/src/config.ts:90`, default `false`, plus egress, `EVIDENCE_DIR`). No deployment file in the repo sets it. Without it the console shows only the window times (`ChecksPanel.tsx:20-27`), so staff approve `desk_sweep`/`ear_check` blind, or must watch live. Uncertain: deployed config not visible to me. Size S (config) / M (live preview in ChecksPanel).
5. **Server side fixed on feat/desktop-prechecks:** `POST .../checks/:step/cancel` (phone and laptop) returns an `in_progress` step to `pending` and discards its clips; the phone app still has to call it. Was: **Cancel/Back on the phone leaves the server window open (bug).** `PrecheckScreen.js:233` (Cancel) and `:138` (Back) reset local state only. "Start again" calls `start`, and `startCheck` returns the existing `in_progress` record unchanged (`server/src/prechecks.ts:287`), so the server window keeps the first attempt's `startedAt` while the phone timer restarts. For `room_scan` the window then includes dead time without video (`App.js:326` stops live video on leaving the screen): pan goes unmeasured (gaps > `MAX_FLOW_GAP_MS` 1.5 s), giving `sparse_frames`/`too_few_frames`, and loop closure compares against the abandoned attempt's first views (`LOOP_START_VIEWS`, `ai_worker/prechecks.py:loop_closed`). Observations older than `KEEP_MS` (180 s) are dropped, so a long gap leaves the window's first part empty. Fix: restart the window on a repeat `start` from the device, or add a cancel route. Size S.
6. **Video steps cannot start without LiveKit live video.** `PrecheckSession.js:37` `VIDEO_STEPS = ['room_scan','desk_sweep','ear_check']`; `startBlocker` (`PrecheckSession.js:76-81`) disables Start unless media is live, connected and not stalled. On a token 503 (LiveKit not configured) or 409 (policy has no phone source) the phone falls back to snapshots and shows "This check needs live video... Retrying..." forever. Placement still works via the snapshot path. This matches "room scan and ear scan not working" while placement works. Check `media.reason` on the device and `LIVEKIT_URL` on the server. Size S (clear error message) / config.
7. **`room_scan` depends on a running worker and is strict.** Without a worker the step sits at "Checking..." for 2 minutes and goes to `needs_review` (`WORKER_VERDICT_TIMEOUT_MS`). With a worker it needs >= 300 deg of measured optical-flow pan over >= 75 % of the window, loop closure, and >= 5 frames (`ai_worker/prechecks.py:313-329`). The worker learns about a window only on its next state poll (`check_poll_s` 2 s, `ai_worker/control.py`; `service.py:_poll_state`), so the first 0-2 s of every window are not observed. A fast turn (> ~60 deg between 4 fps samples, near the 66 deg assumed HFOV) breaks phase correlation and is lost. The phone's 340 deg gyro target (`RoomScanMotionModule.kt`) is shown to the candidate but not sent as evidence. Low-texture walls give no features (`MIN_VIEW_TEXTURE`, `goodFeaturesToTrack` < 12 points -> coarse only). Size M (tuning + real-device test).
8. **`ear_check` cannot be followed as designed.** `PrecheckSession.js:55` tells the candidate to hold the phone with the back camera pointing at their face, so the screen faces away; the left/right prompts are on-screen text only (`PrecheckScreen.js:210-213`), with no sound or vibration, and "Done" must be tapped. Size S (audio/haptic cues, auto-complete after the two prompts).
9. Minor: `pairPhone()` failures logged only in `__DEV__` (`App.js:317`); a 403 `WRONG_DEVICE` is shown as "no longer paired" (`PrecheckSession.js:298`).
10. Console: `ChecksPanel.tsx` shows state, window, still and approve/redo; no video or live view inline for check review (recorded videos are in the separate "Recorded evidence" panel only when clips are on).

## Fix waves (ranked by exam-integrity impact)

**Wave 1: the exam cannot start / pre-exam integrity is blind (do first)**
1. Laptop pre-exam check UI in the Tauri app: id_face (ID still + selfie), gaze_calibration (9 dots), voice_sample (sentence), with start/complete calls (port `agent/prechecks.py`). M-L, real device.
2. Publish webcam (and mic for voice_sample) during laptop check windows (`media.rs:should_publish`). M, real device.
3. Phone Cancel/Back resets the server window (server restart-on-repeat-start or cancel route). S, real device.
4. Phone: clear message when live video is unavailable for video steps; verify LiveKit + worker + `CLIPS_ENABLED` in the deployed config. S.
5. Ear check UX: audio/vibration prompts and auto-complete. S, real device.
6. Merge `fix/lockdown-vdesktop-closeapps` (close other apps, virtual-desktop block) and `feat/desktop-integrity-audit` (blocked apps, signature audit, script engines, hardware, RDP/VNC ports). M each, real device (Windows).

**Wave 2: restore core detection the original had**
7. Phone microphone + laptop-vs-phone audio comparison (manifest, consent text, LiveKit audio track, worker comparison, new finding type). L, real device.
8. Object detection continuous at a low rate on the phone desk view (not Tier 1 only); add extra laptop/TV/remote. S-M.
9. Automated ear_check (head-pose turn + ear/earbud check) and desk_sweep (objects over the window) verdicts. M each.
10. Iris gaze estimation (face landmarks with iris), and looking-away at Tier 0 rate. M.
11. Lip movement + "speech without lip movement" rule. M.
12. Camera selection: skip virtual cameras by name before opening (`platform.rs:95`). S, real device.
13. Room scan robustness: tune pan estimator, send phone gyro total as a hint reason, poll faster when a window opens. M, real device.

**Wave 3: fusion, ranking and multi-camera geometry**
14. Phone-view head turn and 3D gaze triangulation (LOOKING_AT_PHONE). L, real device.
15. In-exam room change vs pre-exam baseline (new objects/people on the room view). M.
16. Review ranking by calibrated score with budget (`fusion/ranker.py` ideas); fix or remove dead shadow scoring. M.
17. Phone telemetry: touch count, network switch, audio level. S.

**Wave 4: offline analytics and ops**
18. Isolation-forest session anomaly as an advisory reviewer hint; per-session proctoring summary/export (FINAL_REPORT). M.
19. data_ml export + retraining pipeline; model alias actually used by the worker. M.
20. Signed installers, manifest verification, rollback; push UPDATE_POLICY mid-exam. M.
21. Planned-on-master items not yet built: speaker enrolment/diarization, blink/typing-rhythm baselines, environmental audio fingerprinting. L.
