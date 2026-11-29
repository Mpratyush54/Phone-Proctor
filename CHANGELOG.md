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
- Release pipeline: container images for the control plane (with the admin console) and the AI
  worker (models baked in, SHA-256 verified), `release.yml` (GHCR images, desktop installers,
  SHA256SUMS, SBOMs, GitHub Release), `deploy.yml` (staging / production over SSH with migrations,
  health check and automatic rollback). See docs/releasing.md.
