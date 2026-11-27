# Assessment operations

The installed candidate desktop, Android companion and staff console share the candidate’s enrollment and session. The candidate code grants paper and answer access on the enrolled laptop. The laptop credential authorizes observation and command receipts. Phone pairing grants snapshot access only.

1. Create a draft exam with camera observation enabled. Add a roster and save the question paper. Choose duration, instructions, screen sharing, copy restrictions, and whether phone evidence is allowed.
2. Open enrollment. This locks the observation policy and any configured question paper. Issue the laptop token and a separate candidate code after verifying the candidate’s identity through the institution’s process.
3. The candidate installs Phone-Proctor, enters the laptop token, reviews consent, then enters the separate candidate code inside the app. If phone evidence is enabled, the candidate can pair the Android companion and consent separately.
4. Confirm **Start ready candidates** or start one candidate. The server starts the clock when the authenticated laptop acknowledges the command. The paper is available while the laptop is connected and observation is active. Each candidate receives a stable shuffled question and choice order. Correct answers are held server-side. Only the requested question is sent.
5. Answers save individually with a server version. A concurrent edit cannot silently overwrite a newer answer. Pause and recovery preserve acknowledged answers. The countdown uses a server deadline and continues while paused or disconnected.
6. Authorized staff select **Start live viewing** on the exam’s candidate wall. Up to 100 candidates have a display preview, webcam preview, and latest consented phone snapshot in roster order. Enlarge a candidate directly or from a review alert. Open the session record when historical evidence is needed.
7. Confirmation, the deadline, or staff ending the session finalizes the saved answers. The candidate receives a durable receipt. Submission queues the terminal laptop command and disables live and phone capture. Multiple-choice scoring runs automatically. Staff can fetch written answers and review monitoring evidence separately.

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
