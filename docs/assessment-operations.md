# Assessment operations

The installed candidate desktop, Android companion and staff console share the candidate’s enrollment and session. The candidate code grants paper and answer access on the enrolled laptop. The laptop credential authorizes observation and command receipts. Phone pairing grants snapshot access only.

1. Create a draft exam with camera observation enabled. Add a roster and save the question paper. Choose duration, instructions, screen sharing, copy restrictions, and whether phone evidence is allowed.
2. Open enrollment. This locks the observation policy and any configured question paper. Issue the laptop token and a separate candidate code after verifying the candidate’s identity through the institution’s process.
3. The candidate installs Phone-Proctor, enters the laptop token, reviews consent, then enters the separate candidate code inside the app. If phone evidence is enabled, the candidate can pair the Android companion and consent separately.
4. Confirm **Start ready candidates** or start one candidate. The server starts the clock when the authenticated laptop acknowledges the command. The paper is available while the laptop is connected and observation is active. Each candidate receives a stable shuffled question and choice order. Correct answers are held server-side. Only the requested question is sent.
5. Answers save individually with a server version. A concurrent edit cannot silently overwrite a newer answer. Pause and recovery preserve acknowledged answers. The countdown uses a server deadline and continues while paused or disconnected.
6. Authorized staff select **Start live viewing** on the exam’s candidate wall. Up to 100 candidates have a display preview, webcam preview, and latest consented phone snapshot in roster order. Enlarge a candidate directly or from a review alert. Open the session record when historical evidence is needed.
7. Confirmation, the deadline, or staff ending the session finalizes the saved answers. The candidate receives a durable receipt. Submission queues the terminal laptop command and disables live and phone capture. Multiple-choice scoring runs automatically. Staff can fetch written answers and review monitoring evidence separately.

## Marking, release and reopening

Markers (`results.mark`) mark written answers on the **Results** page until the result is released. Releasing (`results.release`, with a recent identity check) freezes the candidate's marks and shows their score on the candidate page. The page checks for a released result after submission without a reload: first after 15 seconds, then less often, up to every 5 minutes. It stops once the result is shown or the candidate's access ends.

A released result is the only frozen state, so reopening it withdraws the release. Staff with `results.release` (and a recent identity check) select **Reopen result** on the candidate's marking view and give a reason (5 to 500 characters). The candidate stops seeing the score at once, marks can change again, and the result has to be released again. The reopen is written to the hash-chained audit log (`result.reopened`, with the reason and the withdrawn score) and to the append-only `result_withdrawal` table. `result_release` keeps every release, so the history shows each release and reopen.

## Checks before the exam

Turn on **Checks before the exam** in exam setup before you open enrollment. New exams have it on. The exam policy key is `prechecks` (`true`, or `{ "required": [...] }` to choose the steps). The default steps depend on the policy:

- Phone steps (pair the phone, room scan, desk check, ear check, phone placement) apply when phone evidence is on.
- Laptop steps (ID card and face, looking at the dots) always apply.
- The voice sample applies only when the microphone is on.
- The sound check applies only when the audio beacon is on.

The full contract is in [prechecks-contract.md](prechecks-contract.md).

1. **Candidate.** After enrolling and giving consent, the laptop shows **Before your exam**. It lists the laptop steps with plain instructions, and it shows the phone steps with their live state ("Do this on your phone"). For the ID step, the candidate holds the ID card up to the webcam and takes the photo. They then look at the camera for 3 seconds. The webcam is published while a laptop step runs, so the automatic check sees it. The exam page stays closed until the server reports that every required step has passed.
2. **Automatic checks.** The server records each step's evidence window with its own clock. The automatic checks are advisory: they decide nothing on their own, and a person can always overturn them.
   - The AI worker verifies ID and face (exactly one face), room scan (the phone turns at least 300° with at most one person) and phone placement (the screen code and a face appear in the same frame).
   - The server verifies phone pairing.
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
