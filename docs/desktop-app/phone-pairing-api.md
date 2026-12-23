# Desktop app spec: phone pairing

This is the server contract the Rust/Tauri candidate desktop app follows for phone pairing. The server code is `server/src/phone-pairing.ts`. The routes are also in `contracts/v1/openapi.yaml`.

## Authentication

Both routes take the laptop's device credential, the same as every `/desktop` route:

```
Authorization: Bearer <refresh_token>
X-Device-Credential-Id: <device_credential_id>
```

In production, these routes also need the managed-desktop gateway headers.

## `POST /api/v1/desktop/{session_id}/phone-pairing`

Send an empty body: `{}`.

### Responses

**201:**
```json
{ "session_id": "…", "code": "…", "expires_s": 300, "expires_at": 0,
  "origin": "https://exam.example", "pairing_uri": "phoneproctor://pair?v=1&o=…&s=…&c=…",
  "origin_reachable": true }
```

- Show `pairing_uri` as a QR code.
- Offer `session_id` plus `code` as a manual fallback.
- Each code works once and lasts 5 minutes.
- A newer code, whether the laptop or staff asked for it, cancels any earlier unused code.
- `origin_reachable: false` means the origin is a loopback address the phone can't reach. Tell the candidate to ask the invigilator.

**Errors:**

| Status | Code | When |
|---|---|---|
| 401 | `AUTH_DENIED` | The credential is missing, belongs to another session, is a phone credential, has been revoked, or uses a rotated refresh token. |
| 403 | `DESKTOP_REQUIRED` | The request did not come from the right managed computer. |
| 409 | `CONFLICT` | The exam policy uses no phone, the session has ended, or the exam is closed. |
| 409 | `GUARDIAN_CONSENT_REQUIRED` | Guardian consent is still missing. |
| 409 | `ENROLLMENT_ERASED` | The enrollment has been erased. |
| 429 | `QUOTA` | More than 10 codes for this session in 10 minutes. The limit counts per session, never per network address. |

### When to request a code

- Request one only while the pairing screen or the re-pair banner is showing and the phone is not connected.
- Renew it about 30 s before `expires_at`.
- After a 429, wait about 60 s before trying again.

## `GET /api/v1/desktop/{session_id}/phone`

**200:**
```json
{ "required": true, "state": "not_required|not_paired|paired|connected|lost", "ready": false,
  "streaming": false, "last_seen_s": null, "phase": "before_exam|in_exam|closed",
  "exam_paused_for_phone": false }
```

The errors are the same 401 and 403 as above.

### How often to poll

- Every 2–3 s while pairing.
- Every 5 s during the exam.

### What the app shows

- **Before the exam:** when `phase` is `before_exam`, `required` is true and `ready` is false, show the full-screen **Pair your phone** step. Move on automatically once `ready` turns true.
- **During the exam:** when `phase` is `in_exam` and `state` is `lost` or `not_paired`, show a banner with a fresh QR code.
- **Paper locked:** `exam_paused_for_phone` means the paper stays locked until staff accept the phone's placement again.

## Start refusal (staff side)

An `EXAM_START` for a candidate whose phone isn't connected returns 409 `PHONE_NOT_PAIRED`. The console leaves those candidates out of **Start ready candidates**.

## Configuration

Set `PUBLIC_API_ORIGIN` to the address phones can reach. In production it must be https. Without it, a laptop that reaches the API on 127.0.0.1 gets a QR code that a phone can't use.
