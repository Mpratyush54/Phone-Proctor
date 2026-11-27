# Feature flags and rollback

| Flag | Default | Rollback |
|------|---------|----------|
| `PHONE_PROCTOR_MODE` | `local` | set `local` |
| `PHONE_PROCTOR_WAIT_EXAM_START` | `0` | Applies only to the older local UI. The authenticated agent always waits for a controller command. |
| `PHONE_PROCTOR_CONSENT_CAMERA` | `0` | Set to `1` only after the candidate agrees. Clearing the flag blocks camera capture on the next launch. |
| `DEV_LOGIN_ENABLED` | `false` (`tools/start-dev.ps1` writes `true`) | Set to `false` to disable the local review account. Production refuses to start with it enabled. |
| `DEV_LOGIN_SECRET` | unset | Header secret (`x-dev-login-secret`, 16+ chars) for scripted development login; direct unproxied loopback browsers need none with `NODE_ENV=development`. |
| `EVIDENCE_DIR` | unset | An absolute private directory enables verified phone snapshot storage. |
| `PHONE_PROCTOR_GOOGLE_STT` | `0` | keep `0` in product |
| `REDIS_URL` | unset | The unified runtime uses local fanout. Redis fanout is outside the verified release path. |
| `LIVEKIT_URL` | unset | Live video is unavailable in the verified release path. |
| model alias `live` | rules baseline | `PUT /api/v1/models/live` previous version |

PII/secrets are redacted from structured logs (`email`, `token`, `cookie`, `authorization`).
Metric labels never include names, emails, session IDs, or object keys.
