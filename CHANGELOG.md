# Changelog

Notable changes per release, newest first. The version number itself lives in [`VERSION`](VERSION)
(see [docs/releasing.md](docs/releasing.md)). Add a line under **Unreleased** in the pull request
that makes a user-visible change; when cutting a release, rename **Unreleased** to the new version
and date. The GitHub Release shows this entry as "Highlights" above the generated list of commits
and referenced issues.

Format: [Keep a Changelog](https://keepachangelog.com/en/1.1.0/); versions follow
[Semantic Versioning](https://semver.org/).

## [Unreleased]

### Added
- Laptop network lock and phone hotspot, server side. Two exam settings: **Block other internet
  access on the laptop during the exam (Windows)** (`network_lock_required`, on for new exams) and
  **Require the laptop to use the phone's hotspot** (`hotspot_required`, off by default). The
  gateway tells the laptop both on resume. The laptop's `NETWORK_LOCK` events (engaged, released,
  failed, tampered, unavailable) and, for hotspot exams, `NETWORK_STATUS` events (Wi-Fi, hashed
  SSID/BSSID, device count, byte rates; no traffic contents) become review items:
  NETWORK_LOCK_TAMPERED (high at once), NETWORK_LOCK_OFF (medium), NETWORK_LOCK_UNAVAILABLE,
  NOT_ON_HOTSPOT (medium), HOTSPOT_EXTRA_DEVICES and NETWORK_DATA_SPIKE. Start and resume are
  refused with `NOT_ON_HOTSPOT` or `NETWORK_LOCK_UNAVAILABLE` when a required condition is not met.
  New API: `POST /sessions/{id}/phone-network` (the phone's hotspot, stored hashed); the session
  detail has a `network` summary. The Windows lock service ships with the new desktop app; see
  docs/managed-desktop.md and docs/detection-limits.md.
- Phone lockdown mode (SDD §12.6), restored on the owner's decision: during phone-evidence exams the
  paired phone sends per-second sensor features (motion, turn rate, degrees turned since the exam
  started, proximity, a light bucket, magnetic field change; never raw readings or location) to the
  new `POST /api/v1/sessions/{id}/phone-sensors` (sequenced batches, offline queue). The server
  validates them, keeps the latest 30 s per session (deleted when the session ends) and derives review
  signals with hysteresis: PHONE_MOVED, PHONE_TO_EAR, PHONE_COVERED (only with the phone camera also
  dark to the AI worker), MAGNETIC_ANOMALY, and PHONE_SENSORS_UNAVAILABLE when telemetry is missing,
  stopped or sensorless. They feed the risk score and the queue (never an item on their own, never a
  fail), and show on the live tile and the timeline. New consent notice `phone.sensors.v1` in
  `notices.v4.json` (v3 notices unchanged); `phone-status` reports `consent.sensors` and
  `sensors_enabled`; the candidate export adds `phone_sensors.json`. Thresholds in
  docs/detection-limits.md.
- Windows exam lockdown, server side: exam policy flag `lockdown` (on by default for new exams;
  console exam setup **Lock the laptop during the exam (Windows)**) and `lockdown_assistive`
  (Narrator, Magnifier, On-Screen Keyboard; all three when absent). The gateway's `resumed`
  message carries `lockdown_enabled` and `lockdown_assistive`. The laptop's `LOCKDOWN` events
  (blocked shortcuts, forced returns, Ctrl+Alt+Del or the lock screen, an unavailable lock) become
  the findings **Tried to leave the locked exam window** (grouped per 2 minutes) and **Laptop lock
  could not be turned on**; the server keeps only counts and kinds of shortcut, and only with the
  laptop.integrity consent. The keyboard and window lock is being built into the Rust + Tauri
  candidate app; `agent/lockdown_windows.py` is its tested reference implementation (not wired
  into the Python app) and `tools/lockdown_smoke.py` a log-only check of the real hook.
- Candidate sign-in with User ID and password. Staff generate per-candidate sign-in details on the
  exam roster (User ID = roster ID; an 8-character password shown once, with CSV download and
  printable slips), reset a password (clearing a lockout), and see who has sign-in details. The
  desktop app asks for User ID and password instead of a laptop token, enrolls the laptop on first
  sign-in, lets a candidate with several open exams choose one, and opens the exam page already
  signed in through a one-time handoff bound to that laptop: no candidate code is typed. Failed
  sign-ins are limited per User ID only (a room on one network address is never locked out).
  Credentials are stored as salted scrypt hashes and erased with the candidate. Laptop tokens and
  candidate codes still work under **Other ways to connect**. New API: `POST /candidate/sign-in`,
  `POST /desktop/{id}/candidate-handoff`, `POST /exams/{id}/candidate-credentials`,
  `POST /exams/{id}/candidate-credentials/{enrollmentId}/reset`; `POST /candidate/join` also accepts
  `{ "handoff" }`.
- Phone pairing from the candidate's laptop. When the policy uses the phone camera, the exam
  cannot start until a phone is paired and has polled the server in the last 20 seconds (on
  LiveKit: its camera is live): `EXAM_START` is refused with `PHONE_NOT_PAIRED` ("Phone not
  paired"), and the live desk leaves those candidates out of **Start ready candidates** and counts
  them. New API for the desktop app: `POST /desktop/{id}/phone-pairing` (one-time code plus the
  `phoneproctor://pair` QR deep link, at most 10 per session in 10 minutes, counted per session)
  and `GET /desktop/{id}/phone` (not paired / paired / connected / lost). New setting
  `PUBLIC_API_ORIGIN` for the address in the code. In-exam phone loss keeps the existing phone gate.
- Release pipeline: container images for the control plane (with the admin console) and the AI
  worker (models baked in, SHA-256 verified), `release.yml` (GHCR images, desktop installers,
  SHA256SUMS, SBOMs, GitHub Release), `deploy.yml` (staging / production over SSH with migrations,
  health check and automatic rollback). See docs/releasing.md.
