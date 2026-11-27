# Release readiness

The deployable path uses one control-plane process with PostgreSQL, durable command receipts, the managed candidate desktop, an invigilator live desk, and the Android snapshot companion. The Windows development preview binds to loopback and keeps test data local.

## State and authorization

| State | Required behavior |
| --- | --- |
| Waiting and precheck | A laptop credential is scoped to one candidate session. Consent and the exam policy both have to allow the camera. An issued token or successful connection does not start capture. |
| Requested start, pause, resume, or end | A staff session, tenant membership, role, CSRF token and explicit action are checked on the server. The console displays the command request separately from the device receipt. Ending requires recent verified sign-in. |
| Active, paused or disconnected | Camera observation starts on an authorized command. Pause, end, revoked credentials, loss of the full-screen foreground window, and lost connectivity stop active observation. An interrupted active agent reports degraded and waits for fresh authorization from staff. |
| Phone evidence | The phone redeems a single-use code and holds its own scoped credential in memory. It checks current capture permission before snapshots. The server validates JPEG size, decoding and hash and acknowledges only after storing evidence. |
| Live desk | Authorized exam staff enable viewing explicitly. The consented active laptop sends fresh display and camera previews only while requested. Short view leases and bounded in-memory images keep live previews separate from evidence storage. |
| Evidence access | Authorized staff in the exam tenant can read thumbnails. Full images require the evidence role and recent identity verification. Platform operations does not grant tenant-wide application permissions. |
| Expired or stale | Staff sessions, pairing codes and queued commands expire. A stale policy version is rejected. Policy becomes immutable when enrollment opens. Stream cursor gaps require a fresh snapshot. |
| Unavailable or failed | Unsafe startup settings, database ownership loss, missing identity configuration and evidence storage errors are visible. The device retains its journal when the server cannot acknowledge evidence. |

## Configure an approved environment

Use a maintained Node.js 22 release, PostgreSQL 16, and persistent private evidence storage. Install from both lockfiles and run `npm run build`. Configure `NODE_ENV=production`, a database connection, the institution’s OIDC issuer, client ID, secret, callback URL, HTTPS origin allowlist, and the provider’s verified step-up ACR. Set distinct random values for `SESSION_SECRET`, `TOKEN_PEPPER` and `DESKTOP_GATEWAY_KEY`. Retain them in a secret store. Production startup rejects missing desktop trust and step-up configuration. Use an absolute `EVIDENCE_DIR` before opening a phone-enabled exam and set the volume budget with `EVIDENCE_QUOTA_BYTES`.

Run `npm --prefix server run provision -- --org-name "Example Institution" --org-slug example --email staff@example.org --subject <oidc-subject> --name "Exam Administrator" --roles exam_admin` as an authorized operator while the service is stopped. Use the exact issuer and subject from the provider and grant each operator only the roles they need. Start the unified process with `npm --prefix server start`. Forward HTTPS requests to the API and the WSS agent path to the gateway. Restrict gateway, worker, database and metrics interfaces to their intended network boundaries.

## Gates before real exams

- Verify the actual institutional OIDC provider, managed desktop mTLS, signed installers, endpoint application allowlists, role assignments, reauthentication policy and access revocation in staging. Exercise exit and recovery under the real Windows or macOS device policy. [Managed desktop](managed-desktop.md)
- Run a consented physical laptop and Android exercise covering camera permission denial, disconnect, power loss and battery behavior. The automated integration test uses an injected laptop sensor and a generated JPEG. The Android emulator is useful for app launch and layout.
- Agree the institution’s evidence retention, hold, export and deletion rules. Test restoration of the PostgreSQL database, snapshot files and keys together. Files potentially orphaned by a crash during commit must be inventoried before removal. No automatic deletion is enabled.
- Verify seat capacity and incident recovery under the intended load. The current control plane has one writer and checkpoints its in-memory state to PostgreSQL. It rejects concurrent writers. Horizontal failover and large cohorts require separate validation and architecture work.
- Exercise a viewing lease expiring during initial startup. The first countdown waits for authorized coverage and device acknowledgment. The wall measures coverage by viewing lease, so preview health and fresh frame delivery also need verification.
- Replace the unsupported React Native 0.74 runtime and rebuild all native dependencies with verified 16 KB ELF alignment before targeting API 36 for public Google Play release. Test against physical phones and provision release signing. The preview APK is for review. [React Native release status](https://reactnative.dev/releases/overview) · [Google Play target requirements](https://support.google.com/googleplay/android-developer/answer/11926878) · [Android page-size requirements](https://developer.android.com/guide/practices/page-sizes)
