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
