# Privacy, consent and retention

A plain-language summary for institutions that run exams on Phone-Proctor. It describes what the
software does today. It is not legal advice: your data protection officer or counsel should review
it, your consent notices and your retention choices before a live exam (see "Needs legal review").

What the automatic checks can and cannot establish from the candidate's own devices, the thresholds
they use and the recommended mitigations are in [detection limits](detection-limits.md).

## Roles

Under India's Digital Personal Data Protection Act, 2023 (DPDP Act):

| Role | Who | Responsible for |
| --- | --- | --- |
| Data fiduciary | Your institution | Deciding why and how candidate data is processed, the consent notice, retention periods, answering candidates' requests, notifying the Data Protection Board and affected people of a breach |
| Data processor | Phone-Proctor (hosted service) | Processing only on your instructions, keeping data in the India cloud region, security safeguards, telling you about a breach without delay, deleting data on your schedule |
| Data principal | The candidate (and the parent or guardian of a candidate under 18) | Giving or refusing consent, asking for their data or its erasure |

## What is collected

| Device | Data | Stored? | Who sees it |
| --- | --- | --- | --- |
| Laptop (installed app) | Camera analysis and live camera view (with consent) | Live view: not recorded, except: the frame that raised a flag (still photo), a clip of usually 30 s (at most 2 min) that starts at the flag (never before it), and video of the ID and face check | Invigilators assigned to the exam; reviewers |
| Laptop | Whole-screen share (with consent, if the exam policy asks) | Live only; never stored | Invigilators assigned to the exam |
| Laptop | Microphone (with consent, if the policy asks) | Live only, except a clip that starts at a speech flag (usually 30 s, at most 2 min) | Invigilators assigned to the exam |
| Laptop | Connection, lifecycle and integrity events (disconnects, window focus, clipboard blocks) | Yes, as the session timeline | Exam staff |
| Browser (exam page) | Exam-page signals: page hidden or shown, full screen left, another window taking the focus and its return, batched brief window switches with their timings (page clock), a state report when the exam becomes active again, and blocked copy or paste attempts. Nothing about the other windows themselves is collected | Yes, as the session timeline; repeated or long leaves become triage findings (signals for review, not conclusions) | Exam staff |
| Laptop | Integrity hints during the exam (with consent, `laptop.integrity.v1`, or `laptop.integrity.v2` for the running-app and device audit), sampled about every 15 s, sent on change and at least once a minute: number of displays and active display outputs (a mirrored display counts), remote session flag and remote-access app names, a virtual-machine sign, virtual camera names, and the **app name only** of any other app's window hidden from screen capture (window titles are never read or kept). With `laptop.integrity.v2` also: the running apps not signed by a trusted publisher (**app name, publisher, signature state and the kind of folder it runs from**, for example `program_files`, `user_profile`, `temp` or `removable`; never the path), the running apps of the kinds the exam asks to close (browsers, chat and meeting apps, AI assistants, remote-access, recording and script apps, virtual-machine guest tools: app name, whether it shows a window, how many internet connections it holds), connections on remote-desktop ports (app name, port, direction; no addresses), the names of Bluetooth, virtual and loopback audio devices in use, capture cards and USB or removable drives, and per-exam counts of running apps by signature state (docs/desktop-app/integrity-audit-spec.md) | Yes, as events and the session's signal state; matching ones become triage findings (signals for review, not conclusions) | Exam staff |
| Laptop | Network lock state (when the exam blocks other internet access): engaged, lifted, failed, unavailable or removed, with a short reason such as `pause` or `service_stopped`. No traffic, addresses or app names | Yes, as events and the session's signal state; a lock that should be on and is not becomes a triage finding | Exam staff |
| Laptop | Network checks, only when the exam requires the phone's hotspot (with the integrity consent): whether the laptop is on Wi-Fi, the Wi-Fi network's name (SSID) and access point address (BSSID), its gateway address, the number of other devices in the laptop's own address (ARP) table on that network, and the laptop's sent and received byte rates from the operating system's counters. **No packets are captured or inspected and no traffic contents, sites or app names are collected** | The server keeps only a keyed one-way hash of the SSID and BSSID (unique to the session, so it cannot be matched across sessions or read back), the gateway reduced to "default hotspot range or not", the device count and the byte rates; the names and addresses are dropped on arrival | Exam staff see whether the laptop is on the hotspot, the device count and the rates, never the network's name |
| Phone | Its hotspot (hotspot exams only): whether tethering is on and, where Android allows it, the hotspot's SSID and BSSID | Hashed like the laptop's, on arrival | Nobody in the console; compared by the server only |
| Laptop (managed computers only) | Device fingerprint: the fingerprint of the institution-issued certificate on the computer (with the integrity notice) | Yes, on the device record, so the exam runs only on that computer | Nobody in the console; used by the server only |
| Laptop / browser | Answers, every saved revision (as hashes) and the submission receipt | Yes | Exam staff, reviewers |
| Staff | Marks and marking comments (every version), released results, withdrawn (reopened) results with the reason | Yes | Exam staff, reviewers; the candidate sees the released score |
| Phone (paired) | Still photos of the desk and screen (with consent) | Yes, encrypted (AES-256-GCM) | Invigilators, reviewers |
| Phone | Live video from both cameras (with consent, `phone.live_video.v4`; `phone.live_video.v3` from earlier sessions): the phone stands beside the candidate with its screen facing them, so the front camera shows the candidate, the desk and the laptop screen, and the back camera, facing away from the candidate, shows the room and is viewed live including at random moments. (Before 2026-12-11 the roles were the other way round: the back camera on the desk and laptop, the front camera on the room and the candidate; that is what `phone.live_video.v3` says.) | Not recorded, except: video of the room scan, desk check, ear check and phone placement; a clip that starts at a flag (usually 30 s, at most 2 min); the frame that raised a flag | Invigilators assigned to the exam |
| Phone | Sensor features while the exam runs (phone lockdown mode, with consent, `phone.sensors.v1`): the accelerometer, gyroscope, proximity, light and magnetometer are read on the phone at 25 Hz and reduced there to a few numbers per second: motion (m/s²) and its variance, turn rate (°/s), degrees turned since the exam started, proximity near or far, a light bucket (0-4), magnetic field change (µT). Raw readings and location are never sent | The latest 30 seconds of features and the batch counts, in the session's signal state; the samples are deleted when the session ends (the counts stay). Flags derived from them (phone moved, held to the ear, covered, magnetic anomaly, telemetry missing) are triage findings | Exam staff (the tile shows only the conclusion: moved, at the ear, covered, magnetic, not reporting) |
| Server (AI worker) | AI findings: type, confidence, time, pointers to the media moment, and the frame that raised each finding (downscaled JPEG, encrypted) | Yes | Exam staff (findings are reasons to look, never decisions) |
| Staff | Triage queue items, review findings, appeals and their notes | Yes | Exam staff, reviewers |
| Staff | Guardian consent reference of a candidate under 18 (often a parent's name and an ID or form number) | Yes, on the roster entry; erased with the candidate | Staff who can import the roster or manage privacy (exam admins); other exam staff see only whether one is recorded |
| Staff / candidate | Sign-in credential: the candidate's User ID (their roster ID) and a salted scrypt hash of the password staff generated. The password itself is shown to staff once and never stored. Failed sign-ins are counted per User ID in memory only (never per address) and forgotten after a success, a password reset or a restart | Yes, one per candidate per organisation; erased with the candidate | Staff who can import the roster see whether one is issued and any lockout, never the password or hash |
| Everyone | Access log: who viewed, exported or deleted what, with ids and fingerprints only (no names, staff free text or scores) | Yes (hash-chained) | Exam admins |

Face template (identity check, #100): the AI worker turns the check-in selfie into a face embedding
(a list of 128 numbers) to compare it with the ID card photo and, during the exam, with the live
webcam face every 10-20 minutes. The embedding is biometric data. So that a restarted AI worker
does not lose it (#113), the control plane keeps it, together with two other references the worker
derives from the checks: the head-pose baseline from the gaze calibration (a few angles) and the
phone placement reference (a small 160-pixel-wide grayscale picture of the phone camera's accepted
view). These *worker baselines* are encrypted at rest with their own key (`WORKER_BASELINE_KEY`,
AES-256-GCM, bound to the session), so the database checkpoint key alone does not open them. Only
the AI worker of that exam can read them back (exam-scoped credential, every read in the access
log); they are never shown in the console, never logged, and never written to the worker's disk.
They are deleted as soon as the candidate's session ends or the exam closes (server tick, with the
retention job as a safety net), when a check is redone, and when the candidate's data is erased.
The candidate data export lists them (`worker_baselines.json`). The check itself keeps only the
result (a similarity number and a short one-way hash of the ID-photo embedding) as reasons, and
IDENTITY_MISMATCH findings. Voice templates are not collected.

## Where it is stored

The hosted service runs in an India cloud region: the PostgreSQL database, the encrypted evidence
store and the backups stay in that region. Evidence files are encrypted at rest with a key the
operator manages separately from the database. Live video passes through the media server in the
same region. It is recorded only for evidence clips and the recorded checks (see "Recordings" below).

## Consent

Each device shows a notice before it starts collecting, and the server keeps a consent record:
notice id and version, the SHA-256 of the exact text shown, the capabilities it covers, the answer,
the time and the device. The texts live in versioned files: `server/consent/notices.v6.json` is
published (English); `notices.v1.json` to `notices.v5.json` stay unchanged so
records made under them still verify. v4 adds `phone.sensors.v1` (phone lockdown mode). v5 replaces
`laptop.integrity.v1` with `laptop.integrity.v2`, which also names the running-app and device audit;
every other v4 notice is carried over unchanged, so a session that answered v3 or v4 keeps its records.
v6 replaces `phone.live_video.v3` with `phone.live_video.v4` for the swapped phone camera roles
(2026-12-11): the front camera now shows the candidate, the desk and the laptop screen, and the back
camera the room; every other v5 notice is carried over unchanged. Translations can be added under the same notice id with a new locale; changing a
text needs a new notice id in a new file version. The server refuses a notice text it did not
publish. A replaced notice (for example `laptop.microphone.v1`, which wrongly promised "short clips
around a moment the system flags", or `laptop.camera.v2`, which did not mention the face template)
is accepted only from a session that already answered it; new consent must be given to the current
text (409 `NOTICE_RETIRED`).

Published notices (v4: the v3 notices of #123 plus the phone sensor notice):

| Notice | Device | Covers |
| --- | --- | --- |
| `laptop.camera.v3` | Laptop | Camera analysis and live view; flag stills and clips; the recorded ID and face check; the **face template** (128-number embedding of the check-in photo) compared with the ID photo and re-matched every 10-20 minutes; the **head-pose baseline** from the eye calibration; when they are deleted |
| `laptop.screen.v1` | Laptop | Whole-screen share |
| `laptop.microphone.v2` | Laptop | Live microphone; clips at speech flags |
| `laptop.integrity.v2` | Laptop | Everything `laptop.integrity.v1` named (display count, remote session and remote-access app names, VM sign, virtual camera names, app names of capture-hidden windows (no titles), the managed-computer certificate fingerprint; purpose and retention), plus the running-app and device audit: apps not signed by a trusted publisher (app name, publisher, signature state, folder kind, never the path), running apps of the kinds the exam asks to close, remote-desktop connections, mirrored displays, Bluetooth/virtual/loopback audio, capture cards, USB drives. Replaces `laptop.integrity.v1` in v5; v1 is still accepted from older laptop apps, whose sessions then keep only the original hints |
| `phone.snapshot.v1` | Phone | Still photos |
| `phone.live_video.v4` | Phone | Live video from **both** cameras (front: the candidate, desk and laptop screen, with the phone beside the candidate and its screen facing them so they can aim it; back: the room, viewed live including at random moments); recorded checks; flag stills and clips; the **phone placement reference**. Replaces `phone.live_video.v3` (same, with the camera roles the other way round) in v6 |
| `phone.sensors.v1` | Phone | Phone lockdown mode: motion, orientation, proximity, light and magnetic sensors, read at most 50 times a second and reduced on the phone to a few numbers per second; why (picked up or moved, held to the ear, covered or put away, near another device); no location, sound or raw readings; reasons to look, never proof; who sees it; recent numbers deleted when the session ends, flags kept with the evidence; stops at pause and end |

**The server enforces the answers** (`server/src/consent-gate.ts`). For each session, device and
capability the latest record decides: a yes allows, a no refuses, and a no after a yes is a
withdrawal. Without a yes the server refuses (403 `CONSENT_REQUIRED`):

- a media token, source by source (laptop camera, screen and microphone; phone live video): a token
  carries only the sources the candidate agreed to;
- phone snapshots and device uploads;
- phone sensor telemetry (`POST /sessions/:id/phone-sensors`) without a yes to `phone.sensors.v1`;
- starting or completing a pre-exam check that captures media (laptop camera checks need
  `camera`, the voice sample `microphone`, phone checks `live_video`);
- evidence clips: a track whose notice is not a yes is never recorded;
- integrity hints: without a yes to `laptop.integrity.v1` or `v2` the event is stored as an empty stub so
  the sequence stays intact, and nothing of the hint is kept; the running-app and device audit
  fields are kept only after a yes to `laptop.integrity.v2` (a session that agreed to v1 keeps only
  the original hints, the audit fields are dropped on arrival).

A withdrawal takes effect at once: the device's LiveKit participant is removed through the same
eviction path as a revoked device (it may reconnect with a token without the withdrawn source),
running clips of that track stop (what was recorded before the withdrawal stays evidence of the
session), and further uploads are refused. A session that consented under v1 or v2 keeps working: its
records still count, it may repeat those answers, and a v2-era laptop that never saw the integrity
notice keeps sending hints.

- **Laptop:** camera and integrity notices (both required) and the screen notice on the connect
  screen; the microphone notice when the exam asks for audio. The app **must** store the answers
  before the exam goes on: if it cannot (network, server error), it stops with a message asking the
  candidate to check the connection and select *Reconnect to my exam*. A microphone yes turns the
  microphone on only once the answer is stored. The app also keeps its own allowed list as a
  client-side gate (no integrity probe, camera or microphone without the matching answer).
- **Phone:** snapshot, live-video and sensor notices (API below), shown together with one
  agreement. `GET /api/v1/sessions/:id/phone-status` reports `consent: { snapshot, live_video,
  sensors }`, `guardian_consent_required` and `sensors_enabled` (send sensor telemetry now). The
  sensor notice is required for exams that take phone evidence: withdrawing it mid-exam raises
  CONSENT_WITHDRAWN like the camera notices, and a phone app that answers the v4 phone notices
  without it (an outdated or altered app) is flagged "phone sensors not reporting".
- **Candidates under 18:** mark the roster row `minor: true`. Until staff record the parent or
  guardian consent reference (`guardian_consent_ref` in the roster import, or *Record guardian
  consent* via `POST /api/v1/enrollments/:id/guardian-consent`), nothing about that candidate is
  captured: consent recording, phone pairing (issuing and redeeming the code), media tokens, phone
  snapshots and device uploads, pre-exam check start and complete, and the exam start all answer
  409 `GUARDIAN_CONSENT_REQUIRED`. The recording is audited; the reference itself is kept on the
  roster entry, not in the access log.

### Phone consent API (for the phone app)

`GET /api/v1/consent/notices` (no authentication) returns every notice with its text per locale and
the SHA-256 of each text. After the candidate answers:

```
POST /api/v1/sessions/{session_id}/consent
Authorization: Bearer <phone refresh token>
X-Device-Credential-Id: <phone device credential id>
Content-Type: application/json

{ "consents": [ { "notice_id": "phone.live_video.v4", "notice_sha256": "<hex sha256 of the text shown>",
                  "granted": true, "locale": "en", "answered_at": 1764300000000 } ] }
```

201 returns the stored records. 401: bad credential. 400: unknown notice, or a notice for another
device kind. 409 `NOTICE_MISMATCH`: the text shown is not the published text (update the app's copy).
409 `NOTICE_RETIRED`: the notice was replaced (load the current notices and ask again).
409 `GUARDIAN_CONSENT_REQUIRED`: a candidate under 18 without a recorded guardian consent reference.
The phone must treat a failed POST as "not recorded" and not capture: the server refuses snapshots and
live video without a stored yes. Posting `granted: false` later withdraws consent.

## Recordings (#107)

What is recorded, and nothing else:

| Recording | When | Tracks |
| --- | --- | --- |
| Flag still | The AI worker raises a finding (start or instant) | The frame of the camera the finding came from, downscaled to 640 px and at most 300 KB |
| Flag clip | An alert opens in the invigilator queue | Every live camera of the candidate (webcam, phone cameras); the laptop microphone only for a speech flag; never the screen. Usually 30 s (`CLIP_SECONDS`), extended by later flags up to 2 min |
| Check video | The room scan, desk check, ear check, phone placement or ID and face check is in progress | The camera of the device doing the check, from when its track is seen until the check window closes (plus 2 s), at most 3 min |

Clips start at the flag. LiveKit egress cannot record the past, and keeping a rolling recording of
every candidate to provide a "before" would record everyone all the time, which the consent notices
rule out. Stills and clips are encrypted in the evidence store like other evidence, are evidence of
their session (same retention class, legal hold, erasure and export), and every view is in the access
log. Clips need the LiveKit egress service (`docs/clips-egress.md`); without it only stills are kept.

## Retention

Periods count from when the exam closes. Evidence of an exam that is still open never expires.
Every class of personal data, with the periods the consent notices state ("kept for one year after
the exam closes if a flag was not cleared, otherwise about 90 days"):

| Data | Default | Configurable |
| --- | --- | --- |
| Evidence of a flagged candidate: flag stills, flag clips, check videos, phone snapshots, AI findings (`ai_finding`, with each finding's details), triage queue items | 365 days | 30-1095 days per organisation; per exam with the policy's `retention_days`, clamped to the organisation's per-exam bounds (default 30-730) |
| Evidence of a cleared candidate (no flag, or every flag dismissed), including check videos and the stills and clips of dismissed flags | 90 days | 7-365 days, never longer than the flagged period |
| Integrity hints, network lock and hotspot reports (hashed network names, device counts, byte rates) and exam-page leaves (raw values and leave timings in the session's signal state, and in the event log) | Same as the session's evidence (365 or 90 days) | With the evidence periods |
| Integrity hints and exam-page leaves (raw values and leave timings in the session's signal state, and in the event log) | Same as the session's evidence (365 or 90 days) | With the evidence periods |
| Phone sensor features (phone lockdown mode): the latest 30 seconds of per-second features | Deleted when the candidate's session ends; the batch counts stay in the session's signal state with the evidence periods. Findings derived from them follow the evidence periods | No |
| Laptop events: the in-memory window, the `event` table and the raw export outbox | Same as the session's evidence | With the evidence periods |
| Pre-exam check records: attempts, windows, device notes, staff notes and redo reasons (on the session and in `precheck_step`) | Same as the session's evidence | With the evidence periods |
| Server timeline of the session (connection, phone, stream, clock and check events, with staff's reasons for exam clock decisions) | Same as the session's evidence | With the evidence periods |
| Human review findings, their decided appeals, label revisions and reviewer assignments | Same as the session's evidence; never while an appeal is undecided | With the evidence periods |
| Managed-computer certificate fingerprint | Same as the session's evidence, and on erasure | With the evidence periods |
| Live views (other than the recordings above) | Never stored | No |
| AI worker baselines: face template, head-pose and phone placement references | Encrypted on the control plane while the session is active; deleted when the candidate's session ends or the exam closes, on redo of the check, and on erasure | No |
| Voice templates | Not collected | No |
| Access log (hash-chained) | 7 years | 365-3650 days, never shorter than the longest evidence period |
| Answers, receipt, marks and marking comments (every version), released and withdrawn results, consent records, roster | Exam records: until the candidate's data is erased | Erase per candidate (below) |

A candidate is *flagged* when a human finding about them is not cleared, or a triage alert was
escalated or resolved with an action other than dismissing it. Nothing is deleted while the session
is under legal hold or one of its findings has an undecided appeal (the whole session waits, so a
finding is never deleted under an open appeal).

The access log is not purged with the evidence: its entries hold ids and fingerprints only (see
"Access logging"), and it follows its own period so the chain stays verifiable. Entries naming a held session are kept, and
the pruned prefix leaves a recorded anchor (`retention.audit_pruned`).

The retention job runs in the worker at most once an hour (`RETENTION_JOB_ENABLED`, default `true`).
It deletes in batches; each batch is one database transaction and one access-log entry listing the
counts and opaque ids (no names). Evidence files are deleted only after their rows are committed;
files left behind by a crash are removed by an orphan sweep after `RETENTION_ORPHAN_GRACE_MINUTES`
(default 60). Expired access-log entries are removed from the oldest end and the chain stays
verifiable from a recorded anchor. Exam admins can see the settings, the last run and a dry-run
preview on **Settings → Privacy** (`/settings/privacy`) or `GET /api/v1/retention/preview`.

## Candidates' rights

Exam admins handle requests on **Settings → Privacy** (recent identity verification required):

- **Access / export:** a ZIP with the session timeline, consent records, answers and receipt, flags
  and queue items, the list of evidence files with their SHA-256, the laptop events
  (`events.json`), the integrity hints (`hints.json`: latest values and every report), the marking
  history with comments (`marks.json`, every version), releases (`result_releases.json`) and withdrawn
  results with their reasons (`result_withdrawals.json`), the AI findings with their details
  (`flags.json`), the exam clock with staff decisions and their reasons (`exam_clock.json`), the
  exam page's leaves and time away (`exam_page.json`), the pre-exam checks, clips and worker
  baselines. Evidence images are included only when you tick the option. Every export is in the
  access log.
- **Erasure:** after the retention period, or on a verified request (enter your request reference;
  only its fingerprint is logged). You first review what will be removed, then confirm within 10
  minutes. Blocked while a legal hold or an undecided appeal exists, or while the candidate is still
  taking the exam. Erasure removes evidence files, AI findings, queue items, findings and appeals,
  consent records, answers and answer revisions, marks and marking comments, released and withdrawn
  results, events (memory, `event` table and the raw export outbox), check records, signals and the
  managed-computer fingerprint, commands, and the candidate's sign-in credential (User ID and
  password hash, with any failed-sign-in record); the roster keeps an anonymous entry and the access
  log keeps id-only entries. The sign-in credential belongs to the organisation's User ID, so if the
  same person is still on another exam's roster, staff generate new sign-in details for them there.
  Generating and resetting sign-in details are in the access log (`candidate_credential.generated`,
  `candidate_credential.reset`) with ids only, never the password.
- **After erasure (#150):** an erased candidate is never admitted again under the same roster entry:
  issuing an enrollment token, a candidate access code, a password reset or a phone pairing code,
  redeeming an enrollment token or a pairing code, a sign-in handoff and joining the candidate page
  answer 409 `ENROLLMENT_ERASED`, and signing in fails as for an unknown User ID (to admit the person again, add them to the roster as a new entry). So an
  erased candidate's pre-exam session can never be reused, and its data is never recreated where
  retention would skip it. Nothing more is stored for an erased session, or one whose evidence the
  retention job purged: AI findings and stills, human review findings, appeals and evidence uploads
  answer 409 `SESSION_ERASED`, and LiveKit webhooks and room listings for it are ignored (its media
  state is not recreated).
- **Erasure of append-only history (#112, #123):** `answer_revision`, `answer_mark`,
  `result_release`, `result_withdrawal`, `ai_finding` and `consent_record` refuse edits and deletes
  from the application. The right to erasure takes precedence: erasure deletes the candidate's rows
  through the same privileged path the retention job uses (`app.retention_job`, set only inside
  `server/src/db/privacy.ts` for that transaction), and the hash-chained access log keeps one
  `candidate.erased` entry with the counts, so the deletion itself stays tamper-evident. Each
  attempt's answer chain is self-contained, so deleting it breaks no other candidate's chain.
- **Correction and grievance:** handled by your institution outside the product; record outcomes as
  review notes or appeals where relevant.

## Access logging

Every evidence view (thumbnail and full), export, erasure, retention change and retention batch is
written to the hash-chained access log. Exam admins can page it with
`GET /api/v1/audit?exam_id=&action=&cursor=` (`action` may end in `*` for a prefix).

The access log is kept for years and survives erasure, so its entries hold ids, actions, times and
fingerprints only (#114, #142):

- Staff free text is logged as its SHA-256 and length (`note_sha256`, `reason_sha256`, ...): queue
  notes and dismissal reasons (`queue.*`), exam clock decision reasons (`exam_clock.*`), reasons for
  reopening a result (`result.reopened`), check approval notes and redo reasons (`checks.*`), and
  erasure request references. The text itself is kept on the queue item, the session timeline, the
  withdrawal record or the check record, which the export includes and erasure deletes.
- Marks and scores are not logged: `result.marked` records which question and mark version changed,
  `result.reopened` when the release was made and by whom. The points are in the marking history
  and release records (`answer_mark`, `result_release`, `result_withdrawal`), which erasure deletes.
- The guardian consent reference is logged as its SHA-256 only.

## Breach runbook

1. **Contain (hour 0):** the on-call engineer isolates the affected component, rotates exposed keys
   (`EVIDENCE_KEY`, `CHECKPOINT_KEY`, `SESSION_SECRET`, device credentials) and preserves logs and the
   access log. Do not delete evidence that may be needed for the investigation; place legal holds.
2. **Assess (within 24 hours):** what data, which institutions, how many candidates, whether minors
   are affected, whether data left the India region, likely harm.
3. **Notify the institution (without delay, target within 24 hours of awareness):** Phone-Proctor
   tells each affected institution's named privacy contact what happened, the data and people
   affected, what has been done, and the contact for follow-up. Updates follow as facts are confirmed.
4. **Institution notifies:** the institution, as data fiduciary, informs the Data Protection Board of
   India and each affected candidate (or guardian) as the DPDP Act and its rules require; the DPDP
   Rules set an initial intimation without delay and a detailed report within 72 hours. Phone-Proctor
   supplies the facts, timeline and access-log extracts the institution needs.
5. **CERT-In:** reportable cyber incidents are reported to CERT-In within 6 hours of noticing them,
   per the CERT-In directions of April 2022.
6. **Review (within 2 weeks):** root cause, fixes, and an update to this runbook.

## Sub-processors to list

The institution's notice should name the sub-processors in use for its deployment, for example:

- Cloud hosting provider and region (compute, PostgreSQL, encrypted evidence storage, backups)
- Live media server (LiveKit, self-hosted or cloud) and its region
- Identity provider used for staff sign-in (usually the institution's own)
- Email or SMS provider, if notifications are enabled
- Error monitoring or log storage service, if used

## Needs legal review

- The consent notice texts in `server/consent/notices.v6.json` (`phone.live_video.v4` is new: the
  swapped phone camera roles), their translations, and whether
  consent or another lawful use applies to each processing purpose.
- Retention defaults (365 / 90 days, access log 7 years) against the institution's statutory and
  examination-board record-keeping duties.
- Verifiable parental consent for candidates under 18: what evidence the guardian reference must
  point to, and any exemption notified for educational institutions.
- The breach notification timelines above against the final DPDP Rules and the contract between
  the institution and Phone-Proctor.
- What may be withheld from an export (for example, other candidates or staff visible in evidence).
- Cross-border transfer: confirm that no sub-processor processes data outside India.
