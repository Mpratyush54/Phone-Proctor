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
- Release pipeline: container images for the control plane (with the admin console) and the AI
  worker (models baked in, SHA-256 verified), `release.yml` (GHCR images, desktop installers,
  SHA256SUMS, SBOMs, GitHub Release), `deploy.yml` (staging / production over SSH with migrations,
  health check and automatic rollback). See docs/releasing.md.
