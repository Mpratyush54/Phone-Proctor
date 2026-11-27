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

Use a maintained Node.js 22 release, PostgreSQL 16, and persistent private evidence storage. Install from both lockfiles and run `npm run build`. Configure `NODE_ENV=production`, a database connection, the institution’s OIDC issuer, client ID, secret, callback URL, HTTPS origin allowlist, and the provider’s verified step-up ACR. Set distinct random values for `SESSION_SECRET`, `TOKEN_PEPPER` and `DESKTOP_GATEWAY_KEY`. Retain them in a secret store. Production startup rejects missing desktop trust and step-up configuration, `DEV_LOGIN_ENABLED=true`, known development secret values, and secrets shorter than 32 characters (16 for the provider-issued `OIDC_CLIENT_SECRET`). Behind the reverse proxy set `TRUST_PROXY=loopback` (or the proxy hop count/addresses) and have the proxy overwrite `X-Forwarded-For` with the client address so authentication rate limits apply per client. Set `METRICS_TOKEN` (32+ characters) and scrape `/metrics` with `Authorization: Bearer`; without it production serves metrics only to direct loopback scrapers. Outside production, startup refuses non-loopback listeners unless `ALLOW_INSECURE_DEV=1`, and development login requires `DEV_LOGIN_SECRET` in the `x-dev-login-secret` header except for direct, unproxied loopback requests with `NODE_ENV=development`. Use an absolute `EVIDENCE_DIR` before opening a phone-enabled exam and set the volume budget with `EVIDENCE_QUOTA_BYTES`.

Run `npm --prefix server run provision -- --org-name "Example Institution" --org-slug example --email staff@example.org --subject <oidc-subject> --name "Exam Administrator" --roles exam_admin` as an authorized operator while the service is stopped. Use the exact issuer and subject from the provider and grant each operator only the roles they need. Start the unified process with `npm --prefix server start`. Forward HTTPS requests to the API and the WSS agent path to the gateway. Restrict gateway, worker, database and metrics interfaces to their intended network boundaries.

### Identity provider requirements

The server implements the OIDC authorization code flow itself (with `jose` for JWS verification) so every check is explicit:

- `OIDC_ISSUER` must match the discovery document's `issuer`; one trailing slash difference is tolerated. Discovery is cached for 1 hour and the JWKS for 10 minutes. An unknown `kid` refetches the JWKS at most once every 30 seconds, so key rotation works without a restart.
- The provider must support PKCE `S256` and `client_secret_basic` or `client_secret_post`, and sign ID tokens with RS256, ES256 or PS256. Tokens signed with `none`, HS* or another algorithm are rejected.
- The ID token must carry `iss`, `sub`, `aud` (containing `OIDC_CLIENT_ID`), `exp`, `iat` and the request `nonce`. With several audiences, `azp` must equal the client ID. Clock skew of up to 60 seconds is tolerated for `exp`, `nbf`, `iat` and `auth_time`. `at_hash` is checked when present.
- Sign-in state is single-use and expires after 5 minutes. At most 1000 sign-ins can be pending.
- Step-up sends `max_age=0`, `prompt=login` and `acr_values=OIDC_STEP_UP_ACR`. `OIDC_STEP_UP_ACR` may list several values separated by spaces or commas. The returned `acr` must be one of them, and `auth_time` must be present and no more than 60 seconds old. The provider must emit `acr` and `auth_time` for this client.
- Staff sessions are bound to the issuer and subject that signed in. Logout revokes the session on the server. If discovery publishes `end_session_endpoint`, the logout response includes `logout_url` for RP-initiated logout. Set `OIDC_POST_LOGOUT_REDIRECT_URL` (HTTPS in production) if it is registered with the provider.

### Gateway connections

The gateway authenticates every WebSocket upgrade before opening a socket. `/console` needs the staff session cookie, an allowed `Origin`, and an exam in the caller's assignments. An agent can present `X-Session-Id`, `X-Device-Credential-Id` and `Authorization: Bearer <refresh token>` at the upgrade. Agents that send credentials in the first `resume` message, as the current Python agent does, must authenticate within 3 seconds. No more than 8 such pending sockets are allowed per client address (128 in total). The reverse proxy must overwrite `X-Forwarded-For` on `/agent` and `/console` as in `infra/managed-desktop.nginx.conf.example`.

## Key rotation

Each cryptographic purpose has its own key, derived with HKDF-SHA256: `checkpoint` (sealed recovery state), `evidence` (phone snapshots), `desktop-proof` (signed desktop app proofs) and `receipt` (submission receipts). By default all four derive from `SESSION_SECRET`. To give a purpose its own secret, set `CHECKPOINT_KEY`, `EVIDENCE_KEY`, `DESKTOP_PROOF_KEY` or `RECEIPT_KEY` (32+ characters). Production rejects a dedicated key that is a known default or equal to another dedicated key, `SESSION_SECRET`, `TOKEN_PEPPER` or `DESKTOP_GATEWAY_KEY`.

Every checkpoint, evidence file and desktop proof names its key with a short fingerprint ID (`k` + 12 hex characters). Each receipt also records its key ID. To rotate one purpose, set the new value and put the value it replaces in `<NAME>_PREVIOUS`, for example `CHECKPOINT_KEY_PREVIOUS`. When a purpose still derives from `SESSION_SECRET`, put the old `SESSION_SECRET` there. New material is sealed with the new key, and the previous key still opens old material. The checkpoint is re-sealed on the next write. A legacy evidence file is re-sealed when it is next read. Desktop proofs expire within 12 hours. Keep `*_PREVIOUS` set until every receipt made with the old receipt key no longer needs verifying, and until every evidence file has been read once or deleted.

Material from before the keyring has no key ID: `v1` checkpoints and evidence files without the `PPE2` header. It still opens with the old `SESSION_SECRET` derivation and is re-sealed as described above. Desktop proofs signed with `TOKEN_PEPPER` are accepted until they expire. `TOKEN_PEPPER` is still the token-hash pepper. Do not rotate it: every stored token and credential hash depends on it. Do not change `SESSION_SECRET` without putting the old value in the `*_PREVIOUS` variables first.

Submission integrity: every accepted answer save writes an append-only `answer_revision` row, hash-chained per attempt. `audit_action` rows are hash-chained per organisation (`chain_seq`, `prev_hash`, `entry_hash`). Reviewers and exam admins can recompute a submission's chain and receipt with `GET /api/v1/exams/:id/submissions/:enrollmentId/verify`.

## Gates before real exams

- Verify the actual institutional OIDC provider, managed desktop mTLS, signed installers, endpoint application allowlists, role assignments, reauthentication policy and access revocation in staging. Exercise exit and recovery under the real Windows or macOS device policy. [Managed desktop](managed-desktop.md)
- Run a consented physical laptop and Android exercise covering camera permission denial, disconnect, power loss and battery behavior. The automated integration test uses an injected laptop sensor and a generated JPEG. The Android emulator is useful for app launch and layout.
- Agree the institution’s evidence retention, hold, export and deletion rules. Test restoration of the PostgreSQL database, snapshot files and keys together. Files potentially orphaned by a crash during commit must be inventoried before removal. No automatic deletion is enabled.
- Verify seat capacity and incident recovery under the intended load. The current control plane has one writer and checkpoints its in-memory state to PostgreSQL. It rejects concurrent writers. Horizontal failover and large cohorts require separate validation and architecture work.
- Exercise a viewing lease expiring during initial startup. The first countdown waits for authorized coverage and device acknowledgment. The wall measures coverage by viewing lease, so preview health and fresh frame delivery also need verification.
- Replace the unsupported React Native 0.74 runtime and rebuild all native dependencies with verified 16 KB ELF alignment before targeting API 36 for public Google Play release. Test against physical phones and provision release signing. The preview APK is for review. [React Native release status](https://reactnative.dev/releases/overview) · [Google Play target requirements](https://support.google.com/googleplay/android-developer/answer/11926878) · [Android page-size requirements](https://developer.android.com/guide/practices/page-sizes)
