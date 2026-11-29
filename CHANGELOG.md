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
- Release pipeline: container images for the control plane (with the admin console) and the AI
  worker (models baked in, SHA-256 verified), `release.yml` (GHCR images, desktop installers,
  SHA256SUMS, SBOMs, GitHub Release), `deploy.yml` (staging / production over SSH with migrations,
  health check and automatic rollback). See docs/releasing.md.
