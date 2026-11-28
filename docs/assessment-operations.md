# Assessment operations

The installed candidate desktop, Android companion and staff console share the candidate’s enrollment and session. The candidate code grants paper and answer access on the enrolled laptop. The laptop credential authorizes observation and command receipts. Phone pairing grants snapshot access only.

1. Create a draft exam with camera observation enabled. Add a roster and save the question paper. Choose duration, instructions, screen sharing, copy restrictions, and whether phone evidence is allowed.
2. Open enrollment. This locks the observation policy and any configured question paper. Issue the laptop token and a separate candidate code after verifying the candidate’s identity through the institution’s process.
3. The candidate installs Phone-Proctor, enters the laptop token, reviews consent, then enters the separate candidate code inside the app. If phone evidence is enabled, the candidate can pair the Android companion and consent separately.
4. Confirm **Start ready candidates** or start one candidate. The server starts the clock when the authenticated laptop acknowledges the command. The paper is available while the laptop is connected and observation is active. Each candidate receives a stable shuffled question and choice order. Correct answers are held server-side. Only the requested question is sent, and questions open in order: the server refuses a question more than one past the furthest the candidate has reached (served or answered), so the paper cannot be fetched ahead and read offline (#118). **Next question** and **Previous** work as before.
5. Answers save individually with a server version. A concurrent edit cannot silently overwrite a newer answer. Pause and recovery preserve acknowledged answers. The countdown uses a server deadline. See **Exam clock** below for what is added back after a pause or an outage.
6. Authorized staff select **Start live viewing** on the exam’s candidate wall. Up to 100 candidates have a display preview, webcam preview, and latest consented phone snapshot in roster order. Enlarge a candidate directly or from a review alert. Open the session record when historical evidence is needed.
7. Confirmation, the deadline, staff ending the session, or staff removing the candidate (**KICK**, receipt reason `removed`; the session stays blocked and the candidate page says they were removed) finalizes the saved answers. The candidate receives a durable receipt. Submission queues the terminal laptop command and disables live and phone capture. Multiple-choice scoring runs automatically. Staff can fetch written answers and review monitoring evidence separately.

## Exam clock: pauses, outages and the phone (#118)

The clock stops while the paper is locked, and the time is added back up to the policy's `max_clock_extension_minutes` (default 30) in total. The candidate page shows that limit.

- **Staff pause.** Credited automatically. A paused attempt is never submitted on time while staff hold it: when the pause passes the time-back limit, the queue gets a high **CLOCK_HOLD_REVIEW** item, the paper stays locked and no more time is added back. Resume (the candidate gets only the time left) or end the exam (receipt reason `session_ended`). Ending or closing the exam closes the open hold first, so the credit given is on record.
- **Server outage** (a gap in the durable heartbeat) and a device still offline when the server comes back: credited automatically.
- **Live supervision lost** after the start (#117): coverage (a console lease on the live desk) gates only the start. A started candidate keeps answering through a coverage gap for 120 s (`SUPERVISION_GRACE_MS`, server/src/supervision.ts, which also restarts after a control-plane restart or standby takeover); after that the paper locks with a `supervision_lost` hold and the candidate page shows **Waiting for your invigilator**. The time is credited automatically when coverage returns, up to the time-back limit: missing coverage is a server-side condition the candidate cannot cause, so it needs no staff approval. Because the candidate did not cause it, it is held like a staff hold (#121): the candidate is never auto-submitted while the hold lasts, even past the limit. At the limit the clock stays stopped, no more time is added back, and the queue gets a high **CLOCK_HOLD_REVIEW** item: restore supervision on the live desk, or end the exam (receipt reason `session_ended`). The candidate page says that the problem is on our side, that they will not be submitted while they wait, and, past the limit, that saved answers are submitted if supervision returns after their time is used up.
- **Laptop offline** and **laptop interrupted** (`device_interrupted`: the laptop itself reports DEGRADED). Both follow the same rule (#121): credited automatically only when server-confirmed, either because at least 3 of the exam's active candidates, and at least 30 % of them, are offline or interrupted at the same time, or because the laptop was still offline or interrupted when the server came back from its own outage. Otherwise the clock is held (nobody is submitted while offline or interrupted) but the time is added back only if staff approve it. An unconfirmed hold over 60 s (or short ones adding up to 60 s) puts a **CLOCK_HOLD_REVIEW** item in the queue. Approve or deny with `POST /api/v1/sessions/:id/exam-clock` `{ "action": "approve_credit" | "deny_credit", "reason"? }` (`session.command`, audited). Approval adds the pending time back (within the limit); a hold still in progress is then credited when it ends. A candidate who reconnects after their deadline without approved time is submitted as before: a pending approval cannot reopen a submitted attempt.
- **Re-scan after a long outage.** An outage of at least `rescan_after_offline_seconds` (policy, default 120, 0 = never) sends the room scan and phone placement checks (when the exam requires them) back to pending. The paper stays locked, with the clock stopped and credited, until both pass again (the phone may redo them during the exam) or staff override with `{ "action": "release_rescan" }`, which approves the steps not yet redone.
- **Phone lost or unpaired** during the exam, when the policy has phone evidence on: the paper locks with a `phone_lost` hold (clock stopped, credited) until a phone is paired and polling again **and** staff accept its placement again (**Accept placement** in the queue). Staff can override with `{ "action": "release_phone" }`; the override lasts until the phone is back, so losing it again locks the paper again.

## Marking, release and reopening

Markers (`results.mark`) mark written answers on the **Results** page until the result is released. Releasing (`results.release`, with a recent identity check) freezes the candidate's marks and shows their score on the candidate page. The page checks for a released result after submission without a reload: first after 15 seconds, then less often, up to every 5 minutes. It stops once the result is shown or the candidate's access ends.

A released result is the only frozen state, so reopening it withdraws the release. Staff with `results.release` (and a recent identity check) select **Reopen result** on the candidate's marking view and give a reason (5 to 500 characters). The candidate stops seeing the score at once, marks can change again, and the result has to be released again. The reopen is written to the hash-chained audit log (`result.reopened`, with the reason and the withdrawn score) and to the append-only `result_withdrawal` table. `result_release` keeps every release, so the history shows each release and reopen.

## Checks before the exam

Turn on **Checks before the exam** in exam setup before you open enrollment. New exams have it on, with phone evidence and the audio beacon (#118). The exam policy key is `prechecks` (`true`, or `{ "required": [...] }` to choose the steps). A policy without `prechecks` gets the default steps; only `prechecks: false` turns them off. The default steps depend on the policy:

- Phone steps (pair the phone, room scan, desk check, ear check, phone placement) apply when phone evidence is on.
- Laptop steps (ID card and face, looking at the dots) always apply.
- The voice sample applies only when the microphone is on.
- The sound check is not a default step: until the phone microphone listens for the beacon, only the laptop itself reports that it played it, which proves nothing. When an exam lists `beacon_sync`, the laptop's report sends the step to staff review.

The full contract is in [prechecks-contract.md](prechecks-contract.md).

1. **Candidate.** After enrolling and giving consent, the laptop shows **Before your exam**. It lists the laptop steps with plain instructions, and it shows the phone steps with their live state ("Do this on your phone"). For the ID step, the candidate holds the ID card up to the webcam and takes the photo. They then look at the camera for 3 seconds. The webcam is published while a laptop step runs, so the automatic check sees it. The exam page stays closed until the server reports that every required step has passed.
2. **Automatic checks.** The server records each step's evidence window with its own clock. The automatic checks are advisory: they decide nothing on their own, and a person can always overturn them.
   - The AI worker verifies ID and face (exactly one face), room scan (the phone turns at least 300° with at most one person), phone placement (the screen code and a face appear in the same frame), looking at the dots (a face and real head movement in the window) and the voice sample (speech on the laptop microphone in the window). Without that evidence a step goes to review, never passes.
   - Phone pairing passes on its own once the phone's camera track is live (LiveKit). Without LiveKit the server cannot see the phone camera, so a completed pairing step goes to review.
   - Desk and ear checks always go to a person.
   - A step the worker has not answered within 2 minutes goes to review.
   - The ID card and placement photos are stored encrypted with the other evidence and count towards the organisation's quota.
3. **Invigilators.** Live desk tiles show **Checks x/y**, highlighted when a step needs review. The **Checks** button opens `/exams/:id/checks`, which lists candidates needing review first. On a candidate's page, **Before the exam** shows each step with its state, attempt, evidence time range and photo.
   - **Approve** marks the step passed.
   - **Ask to redo** sends your reason to the candidate, who then does the step again.
   - Both actions are confirmed first and audited with your name.
   - A step can be tried three times. After that, only approval remains.
4. **Starting.** **Start ready candidates** only includes candidates whose checks have passed. The server refuses EXAM_START (and EXAM_RESUME after a pause) with `PRECHECK_INCOMPLETE` while a required step has not passed. A bulk start reports each refused candidate separately. If staff ask for a redo during a pause, the candidate must pass that step again before the exam resumes. The sound check never blocks the start, because the beacon plays only once the exam is running.

## Desktop restrictions and managed devices

New papers default to restricting copies of question text in the page. Staff can change the setting before opening enrollment. A normal browser cannot enter a candidate exam. Learn how the packaged app authenticates, and how to enforce OS restrictions with the institution’s fleet policies. [Managed desktop](managed-desktop.md)

| Platform | Practical deployment route |
| --- | --- |
| Windows | Distribute the Windows setup executable. Apply and qualify the managed device allowlist and desktop restrictions. |
| macOS | Build the disk image on macOS and qualify the signed app, camera and screen permissions, and institution’s device controls. |
| Linux and ChromeOS | Staff can use the console. The managed candidate packages in this repository target Windows and macOS. |
| Android and iPadOS | Android is the optional snapshot companion. iPadOS has no active Phone-Proctor build. Neither currently provides a complete standalone, supervised Phone-Proctor assessment. |

Test the approved OS restrictions, allowed assistive technology, recovery, and normal exit on each supported fleet image.

## Staffing and capacity

Batch start authorizes up to 200 selected ready sessions per request. Acknowledged receipts, server timers, and automatic choice scoring remove repetitive operator work. The agent processes camera samples locally and sends a routine observation at most once a minute during uninterrupted observation. An absence or multiple faces must persist for five seconds to generate a review item. Camera failures are reported when detected. Staff can prioritize these signals and browser signals from the submissions queue, then load written answers on demand. Scores use submitted answers. A person resolves contested evidence, accommodations and unresolved interruptions.

The current unified server is a single writer. Candidate status checks read committed state without rewriting the checkpoint. Successful candidate and device joins share no failure quota, so a classroom behind one network address can enroll normally. The batch size is an API limit and is not a verified seat capacity. Before a large exam, run staged load and failure exercises at the intended class size with realistic reconnect and media rates. Track time to first question, save latency, rejected writes, recovery time, evidence backlog and staff review volume.

For larger deployments, move answers, receipts and session state into indexed PostgreSQL rows with per-attempt version checks and unique idempotency keys. Use a durable outbox and partition the worker queue by exam and session. Publish controller deltas to authenticated subscribers and keep camera inference local. Put snapshot bytes in private object storage with bounded upload budgets. Separate assessment writes from media and reporting so a storage backlog never prevents saving an answer. Rehearse failover, candidate reconnection, and receipt recovery before increasing seat limits.
