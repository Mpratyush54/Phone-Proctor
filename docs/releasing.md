# Releasing and deploying

How a version of Phone-Proctor is built, published, deployed and rolled back, and what has to be
configured in GitHub first. The Android companion has its own release workflow in
[exam-protector-mobile](https://github.com/Mpratyush54/exam-protector-mobile) (see
[Android companion](#android-companion) below).

| Piece | Where | Produced by |
| --- | --- | --- |
| Control plane (server + admin console) | `ghcr.io/<owner>/phone-proctor-control-plane:<version>` | [`deploy/docker/control-plane.Dockerfile`](../deploy/docker/control-plane.Dockerfile) |
| AI worker (OpenCV, pinned ONNX models) | `ghcr.io/<owner>/phone-proctor-ai-worker:<version>` | [`deploy/docker/ai-worker.Dockerfile`](../deploy/docker/ai-worker.Dockerfile) |
| Candidate desktop installers (unsigned) | GitHub Release assets | [`desktop-packages.yml`](../.github/workflows/desktop-packages.yml), called by `release.yml` |
| Candidate desktop app, Rust/Tauri (Windows .msi + .exe, macOS universal .dmg, Linux AppImage + .deb) | workflow artifacts `phone-proctor-exam-*` | [`desktop.yml`](../.github/workflows/desktop.yml), on every change under `desktop/`, and called by `release.yml` for tags |
| SBOMs (SPDX, one per image), `SHA256SUMS` | GitHub Release assets | `release.yml` |
| Android AAB / APK | GitHub Release of exam-protector-mobile | that repository's `release.yml` |

`<owner>` is the repository owner in lower case (`mpratyush54`). Images are `linux/amd64` (the
c7i instances of [capacity-and-cost.md §8](capacity-and-cost.md)).

## Versioning

- **Scheme:** [Semantic Versioning](https://semver.org/) `X.Y.Z`. Bump MAJOR for a change that
  needs operator action beyond a deploy (a migration that the previous version cannot run against,
  a removed setting, a new agent/server protocol), MINOR for features, PATCH for fixes.
  Pre-releases are `X.Y.Z-rc.N` (or `-beta.N`); they are published as GitHub pre-releases and never
  get the `latest` image tag.
- **Single source:** the [`VERSION`](../VERSION) file at the repository root. The release tag must
  be `v` + that version (plus an optional pre-release suffix); `release.yml` refuses a tag that does
  not match. The version is stamped into the image labels (`org.opencontainers.image.version`), the
  `PHONE_PROCTOR_VERSION` environment variable inside both images (the deploy checks it), the
  Windows installer's `AppVersion` and the macOS bundle version. `server/package.json` and
  `admin/package.json` versions are not used.
- **Changelog:** [`CHANGELOG.md`](../CHANGELOG.md) (Keep a Changelog). Pull requests add a line
  under **Unreleased**. The GitHub Release body is generated: the CHANGELOG entry for the version
  ("Highlights"), then every first-parent commit since the previous release tag, then every issue
  and pull request those commits reference (`#123`) with its title and state
  ([`tools/release-notes.sh`](../tools/release-notes.sh); preview it with
  `bash tools/release-notes.sh HEAD 0.2.0`).
- **Images:** each release pushes `X.Y.Z`, `sha-<12-char commit>` and, for final releases, `latest`.
  Deploy by version, never by `latest`.

## Cutting a release

1. Make sure `phase0/hardening` (or whichever branch you release from) is green in CI.
2. In a pull request: set `VERSION` to the new version, rename `## [Unreleased]` in
   `CHANGELOG.md` to `## [X.Y.Z] - YYYY-MM-DD` and add a fresh empty `## [Unreleased]` above it.
   Merge it.
3. Optional dry run: **Actions → Release → Run workflow** on the branch (dry run ticked). It builds
   both images, rehearses a deploy and rollback, smoke-tests the AI worker, builds the installers
   (if configured) and uploads the would-be release (assets + notes) as a workflow artifact.
   Nothing is pushed or published.
4. Tag the merged commit and push the tag:

   ```bash
   git fetch origin && git checkout <merged commit>
   git tag -a v0.2.0 -m "Phone-Proctor 0.2.0"
   git push origin v0.2.0
   ```

5. The **Release** workflow runs on the tag:
   - `meta`: checks the tag against `VERSION`, decides pre-release or not, and whether installers
     can be built (the `DESKTOP_*` variables).
   - `images` (control plane, AI worker, in parallel): build; for the control plane, a full deploy
     rehearsal on the runner ([`rehearse-deploy.sh`](../deploy/scripts/rehearse-deploy.sh): real
     compose file and deploy script against PostgreSQL 16 with `NODE_ENV=production`, migrations,
     `/health/ready`, console served, non-root, a second deploy, `rollback`, and a deliberately
     broken release that must be rolled back automatically); for the AI worker,
     [`smoke-ai-worker.sh`](../deploy/scripts/smoke-ai-worker.sh) (imports, model digests, YuNet,
     SFace and NanoDet run on a frame, CLI, non-root); an SPDX SBOM (syft); push to GHCR.
   - `desktop`: Windows x64 and macOS arm64 / x64 installers through `desktop-packages.yml`.
   - `release`: renames the installers with version and architecture, writes `SHA256SUMS`,
     generates the notes and creates the GitHub Release with all assets.
6. A failed run can be repeated: **Run workflow** on the tag with dry run unticked. It re-pushes the
   same image tags and refreshes the existing release's notes and assets.
7. Deploy to staging, test, then deploy to production (below).

A pre-release (`v0.2.0-rc.1`) needs `VERSION` = `0.2.0` and goes through the same steps.

## Deploying

The supported topology (capacity-and-cost.md §8) is one Docker host per environment for the control
plane, PostgreSQL elsewhere (RDS per `infra/terraform`, or a separate instance), LiveKit on its own
host, and AI workers on their own hosts. The **Deploy** workflow deploys the control plane; LiveKit
and the AI workers are started separately (below).

**Host preparation (once per environment, manual):** an Ubuntu/Debian host with Docker Engine and
the compose plugin, `curl`, a deploy user in the `docker` group whose `authorized_keys` holds the
public half of `DEPLOY_SSH_KEY`, the directory `DEPLOY_PATH` (default `/opt/phone-proctor`) owned
by that user, nginx in front with TLS and the managed-desktop mTLS
([`infra/managed-desktop.nginx.conf.example`](../infra/managed-desktop.nginx.conf.example))
proxying to `127.0.0.1:8080` (API, console) and `127.0.0.1:8081` (`/agent`, `/console`), and network
access from the host to PostgreSQL (`pg_dump` runs on the host network for backups).

**Run it:** **Actions → Deploy → Run workflow**, choose `staging` or `production`, enter the version
(`0.2.0`), tick *no live exam*. Production waits for a required reviewer to approve.

What happens ([`deploy.yml`](../.github/workflows/deploy.yml) →
[`remote-deploy.sh`](../deploy/scripts/remote-deploy.sh)):

1. **Fail fast**: the version format, the *no live exam* box, and every required secret of the
   environment are checked; all missing names are listed in one error. Then the release tag and the
   image are checked to exist.
2. SSH with the pinned host key (`DEPLOY_KNOWN_HOSTS`; no trust on first use) and check Docker.
3. Copy `docker-compose.prod.yml` and `remote-deploy.sh` **from the release tag**, write
   `control-plane.env` from `CONTROL_PLANE_ENV` (mode 0600, via stdin), log the host in to GHCR.
4. `remote-deploy.sh deploy X.Y.Z`: pull the image and check its version label → `pg_dump` backup to
   `DEPLOY_PATH/backups/pre-X.Y.Z-<time>.dump` (keeps 10; a failed backup stops the deploy before
   anything changes) → stop the control plane (migrations need the writer lock) → apply migrations
   with the new image (`node dist/db/migrate.js`, one transaction) → start the new version → wait
   up to 180 s for `/health/ready` 200 → check `PHONE_PROCTOR_VERSION` in the running container.
5. If `PUBLIC_URL` is set, `PUBLIC_URL/health/ready` must answer 200 through nginx.
6. The host logs out of GHCR; the job summary shows the current and previous versions.

The control plane is down from the stop until ready, normally 10–30 s. Laptop agents keep their
events in their WAL and resend; still, **deploy only between exams**. Two instances with a hot
standby (`deploy/compose/docker-compose.ha.yml`) avoid most of that gap for crashes, but deploying
to them is manual: stop both, migrate, start both.

### Rollback

- **Automatic:** if the migration fails (PostgreSQL rolls it back), the new version does not start,
  is not ready in time, reports the wrong version, or the public check fails, the previous version
  is started again and the run fails with the reason. On the very first deploy there is no previous
  version: the control plane is left stopped.
- **Manual, to the previous version:** on the host, `cd /opt/phone-proctor && bash remote-deploy.sh
  rollback` (swaps current and previous), or run **Deploy** with the older version number (it is a
  normal deploy: backup, migrations of that version — already applied, so none — start, check).
- **Migrations are forward-only.** A rollback runs the old code against the new schema. Migrations
  must therefore stay additive (new tables/columns with defaults) for one release. A release whose
  migration the previous version cannot run against must say so in CHANGELOG.md and bump MAJOR;
  rolling back from it means restoring the pre-deploy backup:
  `docker run --rm --network host -i postgres:16 pg_restore --clean --if-exists --no-owner -d "$DATABASE_URL" < backups/pre-X.Y.Z-<time>.dump`
  with the control plane stopped, then `remote-deploy.sh rollback`. Releases before #91 also need
  `DELETE FROM control_checkpoint` ([high-availability.md](runbooks/high-availability.md)).
- `remote-deploy.sh status` prints the current and previous image and readiness.

### AI workers and LiveKit

AI workers are per exam and per shard (`AI_WORKER_SHARD=i/n`, capacity-and-cost.md §7), so they are
started for an exam, not by the deploy. On each worker host (`docker login ghcr.io` first if the
package is private):

```bash
for i in $(seq 0 7); do
  docker run -d --name ai-worker-$i --restart unless-stopped \
    -e PROCTOR_API_URL=https://exam.example.edu -e WORKER_SERVICE_TOKEN="$WORKER_SERVICE_TOKEN" \
    -e AI_WORKER_SHARD=$i/8 -v ai-worker-$i:/var/lib/ai-worker \
    ghcr.io/mpratyush54/phone-proctor-ai-worker:0.2.0 --exam <exam id>
done
```

Start every shard; one silent shard raises the exam's worker alarm. The volume keeps the outbox of
undelivered findings across restarts. LiveKit (and its TURN) runs from its own upstream image and
configuration; it is not part of this pipeline.

**Models:** baked into the worker image at build time. `tools/fetch-worker-models.py` downloads the
four models listed in `ai_worker/models.py` (YuNet, SFace, NanoDet int8, YOLOX fp32; about 76 MB)
from opencv_zoo at the pinned commit and keeps a file only if its SHA-256 matches; the worker checks
the digest again when it loads each file. Baking makes the image reproducible and lets a worker
start with no outbound access beyond the control plane and LiveKit. To use a mirror at build time
pass `--build-arg MODEL_BASE_URL=https://<bucket>.s3.ap-south-1.amazonaws.com/models`; to ship
models separately build with `--build-arg MODELS=none` and mount a directory at
`/opt/phone-proctor/models` (or set `AI_WORKER_MODEL_DIR`) filled with
`python tools/fetch-worker-models.py --dest <dir>`.

## Configuration

### Repository variables (Settings → Secrets and variables → Actions → Variables)

| Name | Used by | Purpose |
| --- | --- | --- |
| `DESKTOP_API` | release | Institution HTTPS origin baked into the candidate app, e.g. `https://exam.example.edu`. All four `DESKTOP_*` must be set or installers are skipped (with a warning). |
| `DESKTOP_GATEWAY` | release | WSS agent endpoint on the same host, e.g. `wss://exam.example.edu/agent`. |
| `DESKTOP_CERT_DIR_WINDOWS` | release | Absolute managed device-certificate directory on Windows laptops ([managed-desktop.md](managed-desktop.md)). |
| `DESKTOP_CERT_DIR_MACOS` | release | The same on macOS. |

The installers embed one institution's endpoints. A product serving several institutions builds
them per institution with **Actions → Candidate desktop packages** instead.

### Desktop app (Tauri) signing secrets (Settings → Secrets and variables → Actions → Secrets)

`desktop.yml` builds unsigned installers when these secrets are absent. The signing steps are skipped, not failed.

| Name | Platform | Purpose |
| --- | --- | --- |
| `WINDOWS_CERTIFICATE` | Windows | Base64 of the Authenticode code-signing `.pfx`. `signtool` signs the `.msi` and the NSIS `.exe` with an RFC 3161 timestamp. |
| `WINDOWS_CERTIFICATE_PASSWORD` | Windows | Password of that `.pfx`. |
| `APPLE_CERTIFICATE` | macOS | Base64 of the "Developer ID Application" `.p12`, imported into a temporary keychain. |
| `APPLE_CERTIFICATE_PASSWORD` | macOS | Password of that `.p12`. |
| `APPLE_SIGNING_IDENTITY` | macOS | For example `Developer ID Application: Example University (TEAMID)`. When it is set, Tauri signs the app with the hardened runtime. |
| `APPLE_ID`, `APPLE_PASSWORD`, `APPLE_TEAM_ID` | macOS | Notarisation: an Apple ID, an app-specific password and the team. Tauri notarises and staples the `.dmg`. |

**Baking an institution's endpoints into the installers.** Run **Actions → Candidate desktop app (Tauri)** with `api` and `gateway`. Tag builds pass the `DESKTOP_*` variables above instead.

The settings go into `desktop-deployment.json` next to the executable. Release builds read only that file and take no command-line overrides. Optional keys:
- `spki_sha256`: SHA-256 pins of the server key, base64.
- `trust_os_roots`: also trust the OS root store, for institutions that inspect TLS. Off by default.
- `cert_dir` and `require_client_certificate`: for managed laptops.

### Environments (Settings → Environments)

Create `staging` and `production`. On `production`, add **Required reviewers** (that is the manual
approval) and restrict **Deployment branches and tags** to tags `v*`. Each environment has:

| Name | Kind | Required | Purpose |
| --- | --- | --- | --- |
| `DEPLOY_HOST` | secret | yes | Host name or IP of the control-plane host. |
| `DEPLOY_USER` | secret | yes | SSH user on that host, member of the `docker` group. |
| `DEPLOY_SSH_KEY` | secret | yes | Private key (OpenSSH format) for that user; use a key made only for deploys. |
| `DEPLOY_KNOWN_HOSTS` | secret | yes | The host's public key line(s), from `ssh-keyscan -p <port> <host>` checked against the host's own fingerprint. |
| `CONTROL_PLANE_ENV` | secret | yes | Full content of `control-plane.env` (`KEY=value` lines, no `export`): `DATABASE_URL`, `SESSION_SECRET`, `TOKEN_PEPPER`, `DESKTOP_GATEWAY_KEY`, `OIDC_*`, `ORIGIN_ALLOWLIST`, `TRUST_PROXY=loopback` … as in [release-readiness.md](release-readiness.md#configure-an-approved-environment), plus `LIVEKIT_*`, `WORKER_SERVICE_TOKEN`, `METRICS_TOKEN`, optional per-purpose keys and the tunables of capacity-and-cost.md §7. Keep `API_PORT` 8080 and `GATEWAY_PORT` 8081 (the compose file publishes those). |
| `GHCR_PULL_TOKEN` | secret | no | A token with `read:packages`, kept on the host only for the deploy. Default: the run's own `GITHUB_TOKEN`, which can pull this repository's packages. Needed if the packages are moved or the host must pull outside a deploy. |
| `GHCR_PULL_USER` | variable | with `GHCR_PULL_TOKEN` | The GitHub user that owns `GHCR_PULL_TOKEN`. |
| `PUBLIC_URL` | variable | no | Public origin, e.g. `https://exam.example.edu`; adds the external `/health/ready` check and the environment link. |
| `DEPLOY_PATH` | variable | no | Directory on the host (default `/opt/phone-proctor`). |
| `DEPLOY_PORT` | variable | no | SSH port (default 22). |

Optional host-side overrides for `remote-deploy.sh` (environment of the SSH session, e.g. in the
deploy user's `~/.ssh/environment` or by hand): `PP_HEALTH_TIMEOUT` (180), `PP_BACKUP=0` (skip the
pg_dump), `PP_PG_DUMP_IMAGE` (`postgres:16`; must be at least the server's major version),
`PP_BACKUP_KEEP` (10).

The Release workflow needs no secrets: it pushes with the run's `GITHUB_TOKEN` (`packages: write`).
GHCR packages created by it are **private** by default; keep them private (the deploy pulls with a
token) or make them public in the package settings.

## What is still manual

- **Code signing.** Windows installers are unsigned (Authenticode certificate and signing step to
  add), macOS disk images are ad-hoc signed and not notarized (`build-desktop.py
  --codesign-identity` + an approved entitlements file, then `notarytool`, need a Developer ID and a
  macOS runner with the certificate imported). Unsigned installers trigger SmartScreen/Gatekeeper
  warnings and must not go to candidates; release assets say `unsigned` in their names. The Android
  upload key is used automatically once its secrets are set in exam-protector-mobile.
- **Play Store upload.** The AAB is attached to the mobile GitHub Release; uploading it to Play
  Console (and Play App Signing enrollment, store listing, declarations in
  `docs/play-console-declarations.md` there) is done by hand.
- **Domain and TLS.** DNS, certificates (and renewal), the nginx site with the institution's device
  CA, and HSTS are configured on the host by hand.
- **Infrastructure.** Hosts, security groups, PostgreSQL (RDS per `infra/terraform`, a skeleton
  only), S3, LiveKit and TURN, AI worker hosts are provisioned by hand (or by Terraform still to be
  written). Backups beyond the pre-deploy dump: RDS PITR and the evidence volume
  ([restore-drill.md](runbooks/restore-drill.md)).
- **GitHub settings:** the environments, required reviewers and the variables and secrets above.
- **First admin account:** `npm --prefix server run provision ...` (release-readiness.md) — with the
  image: `docker compose -f docker-compose.prod.yml run --rm control-plane node dist/provision.js ...`
  while the service is stopped.

## Android companion

`exam-protector-mobile/.github/workflows/release.yml` runs on a `vX.Y.Z` tag in that repository:
it builds the release AAB and APK with `versionName` = the tag without `v` and
`versionCode` = `MAJOR*1000000 + MINOR*10000 + PATCH*100 + (pre-release number, or 99 for a final
release)`, so every tag gets a higher code and a final release sorts after its release candidates.
With the upload-key secrets (`ANDROID_UPLOAD_KEYSTORE_BASE64`,
`PHONE_PROCTOR_UPLOAD_STORE_PASSWORD`, `PHONE_PROCTOR_UPLOAD_KEY_ALIAS`,
`PHONE_PROCTOR_UPLOAD_KEY_PASSWORD`) the build is signed with the upload key (strict: a wrong value
fails the build); without them it is signed with a throwaway development key, named `-devsigned`,
published as a pre-release, and a warning says not to distribute it. See that repository's
`docs/SETUP.md`.
