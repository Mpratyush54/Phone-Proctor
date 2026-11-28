# Privacy, consent and retention

A plain-language summary for institutions that run exams on Phone-Proctor. It describes what the
software does today. It is not legal advice: your data protection officer or counsel should review
it, your consent notices and your retention choices before a live exam (see "Needs legal review").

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
| Laptop | Integrity hints during the exam, re-sent every minute: number of displays, remote-access app names, a virtual-machine or virtual-camera sign, and the app name and title of any other app's window hidden from screen capture | Yes, as the session timeline; matching ones become triage findings (signals for review, not conclusions) | Exam staff |
| Laptop / browser | Answers, every saved revision (as hashes) and the submission receipt | Yes | Exam staff, reviewers |
| Phone (paired) | Still photos of the desk and screen (with consent) | Yes, encrypted (AES-256-GCM) | Invigilators, reviewers |
| Phone | Live desk video (with consent) | Not recorded, except: video of the room scan, desk check, ear check and phone placement; a clip that starts at a flag (usually 30 s, at most 2 min); the frame that raised a flag | Invigilators assigned to the exam |
| Server (AI worker) | AI findings: type, confidence, time, pointers to the media moment, and the frame that raised each finding (downscaled JPEG, encrypted) | Yes | Exam staff (findings are reasons to look, never decisions) |
| Staff | Triage queue items, review findings, appeals and their notes | Yes | Exam staff, reviewers |
| Everyone | Access log: who viewed, exported or deleted what | Yes (hash-chained) | Exam admins |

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
the time and the device. The texts live in versioned files: `server/consent/notices.v2.json` is
published (English); `notices.v1.json` stays unchanged so records made under it still verify.
Translations can be added under the same notice id with a new locale; changing a text needs a new
notice id in a new file version. The server refuses a notice text it did not publish. A replaced
notice (for example `laptop.microphone.v1`, which wrongly promised "short clips around a moment the
system flags") is accepted only from a session that already answered it; new consent must be given
to the current text (409 `NOTICE_RETIRED`).

- **Laptop:** camera and screen notices on the connect screen, the microphone notice when the exam asks for audio.
- **Phone:** snapshot and live-video notices (API below).
- **Candidates under 18:** mark the roster row `minor: true`. The exam cannot start for that candidate
  until staff record the parent or guardian consent reference (`guardian_consent_ref` in the roster
  import, or *Record guardian consent* via `POST /api/v1/enrollments/:id/guardian-consent`). The
  recording is audited; the reference itself is kept on the roster entry, not in the access log.

### Phone consent API (for the phone app)

`GET /api/v1/consent/notices` (no authentication) returns every notice with its text per locale and
the SHA-256 of each text. After the candidate answers:

```
POST /api/v1/sessions/{session_id}/consent
Authorization: Bearer <phone refresh token>
X-Device-Credential-Id: <phone device credential id>
Content-Type: application/json

{ "consents": [ { "notice_id": "phone.live_video.v2", "notice_sha256": "<hex sha256 of the text shown>",
                  "granted": true, "locale": "en", "answered_at": 1764300000000 } ] }
```

201 returns the stored records. 401: bad credential. 400: unknown notice, or a notice for another
device kind. 409 `NOTICE_MISMATCH`: the text shown is not the published text (update the app's copy).
409 `NOTICE_RETIRED`: the notice was replaced (load the current notices and ask again).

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

| Data | Default | Configurable |
| --- | --- | --- |
| Evidence of a flagged candidate (flag stills, flag clips, check videos, AI findings, queue items) | 365 days | 30-1095 days per organisation; per exam with the policy's `retention_days`, clamped to the organisation's per-exam bounds (default 30-730) |
| Evidence of a cleared candidate (no flag, or every flag dismissed), including check videos and the stills and clips of dismissed flags | 90 days | 7-365 days, never longer than the flagged period |
| Live views (other than the recordings above) | Never stored | No |
| AI worker baselines: face template, head-pose and phone placement references | Encrypted on the control plane while the session is active; deleted when the candidate's session ends or the exam closes, on redo of the check, and on erasure | No |
| Voice templates | Not collected | No |
| Access log | 7 years | 365-3650 days, never shorter than the longest evidence period |
| Answers, receipt, consent records, roster | Until the candidate's data is erased | Erase per candidate (below) |

A candidate is *flagged* when a human finding about them is not cleared, or a triage alert was
escalated or resolved with an action other than dismissing it. Nothing is deleted while the session
is under legal hold or one of its findings has an undecided appeal.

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
  and queue items, and the list of evidence files with their SHA-256. Evidence images are included
  only when you tick the option. Every export is in the access log.
- **Erasure:** after the retention period, or on a verified request (enter your request reference;
  only its fingerprint is logged). You first review what will be removed, then confirm within 10
  minutes. Blocked while a legal hold or an undecided appeal exists, or while the candidate is still
  taking the exam. Erasure removes evidence files, AI findings, queue items, findings, consent
  records, answers, events and commands; the roster keeps an anonymous entry and the access log keeps
  id-only entries.
- **Correction and grievance:** handled by your institution outside the product; record outcomes as
  review notes or appeals where relevant.

## Access logging

Every evidence view (thumbnail and full), export, erasure, retention change and retention batch is
written to the hash-chained access log. Exam admins can page it with
`GET /api/v1/audit?exam_id=&action=&cursor=` (`action` may end in `*` for a prefix).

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

- The consent notice texts in `server/consent/notices.v2.json`, their translations, and whether
  consent or another lawful use applies to each processing purpose.
- Retention defaults (365 / 90 days, access log 7 years) against the institution's statutory and
  examination-board record-keeping duties.
- Verifiable parental consent for candidates under 18: what evidence the guardian reference must
  point to, and any exemption notified for educational institutions.
- The breach notification timelines above against the final DPDP Rules and the contract between
  the institution and Phone-Proctor.
- What may be withheld from an export (for example, other candidates or staff visible in evidence).
- Cross-border transfer: confirm that no sub-processor processes data outside India.
