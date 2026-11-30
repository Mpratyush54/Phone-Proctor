# Candidate desktop app: threat model

The attacker is the candidate: a technical student with administrator rights on their own laptop, unlimited time before the exam, and four or five years to find shortcuts. They can read and patch the app binary, run debuggers, install drivers and root certificates, edit files, change the clock, run virtual machines and remote-desktop tools, and share the laptop with a helper.

The app cannot be trusted by the server, and it does not pretend otherwise. **The server is zero-trust and decides.** The app's jobs are to:

- make tampering hard;
- make tampering visible to the server, because silence and inconsistency are themselves signals;
- never be the only line of defence.

## Architecture in one paragraph

There is one Rust process and two webviews. The main window shows sign-in, consent, pairing and status. The exam window is full screen and frameless. Both webviews load only pages bundled and signed inside the app: no page from the server is ever loaded. CSP is `default-src 'self'; connect-src ipc: http://ipc.localhost`, so the pages have no network access at all.

Rust owns every secret and every connection:

- the device credential, in the OS keystore;
- the candidate session cookie and CSRF token, in Rust memory;
- the `X-Exam-Desktop` proof;
- the gateway WebSocket;
- pinned TLS without any system proxy.

The exam window runs the reference exam page bundled into the app: `admin/src/pages/Candidate.tsx` and the per-type renderers in `admin/src/questions`. Its `fetch` is replaced by an IPC shim (`src/exam/fetch-shim.ts`), and it can only call `candidate_call` with a closed, validated shape. `CandidateCall` allows:
- assessment, open, answer (structured, bounded size), section, run and submit;
- signal, screen_code and join_code.

Any other URL fails as a network error. The real one-time handoff is redeemed in Rust, so the page holds only a placeholder. A tampered page can change what the candidate sees. It can never change what the server accepts beyond that shape, and the server validates every answer shape again. Code runs only on the server's sandboxed runner, never on the laptop.

Each window gets only its own commands. Capabilities (`src-tauri/capabilities`) enforce this, and every command re-checks the caller's window label.

## Threats, by attack

In the table:
- **P1** means Phase 1, this release.
- **P2/P3** means planned later.
- **Server** means what the server already detects whatever the app does.

| Attack | P1 (this release) | P2/P3 | Server already |
|---|---|---|---|
| **Devtools / web inspector** in the exam page | Compiled out of release builds: no `devtools` cargo feature, and `devtools(false)` on every webview. On WebView2, `AreDevToolsEnabled=false`, browser accelerator keys are off (F12, Ctrl+Shift+I, Ctrl+P, Ctrl+F, F5) and default context menus are off. The page guard also swallows the keys. | macOS and Linux: verify `isInspectable=false` (WKWebView) and no `enable-developer-extras` (WebKitGTK) in CI smoke tests. | n/a |
| **WebView2 debugging switched on from outside** (`WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--remote-debugging-port`, `--auto-open-devtools-for-tabs`, a custom `BROWSER_EXECUTABLE_FOLDER`, Edge `WebView2` policy registry keys) | `WEBVIEW2_*` and WebKit inspector environment variables are read, reported in `APP_INTEGRITY`, then removed from the process before any webview starts. Browser arguments are set explicitly. A WebView2 policy key that adds debug flags or swaps the runtime **refuses start**, because policy overrides the app. | Authenticode check of the loaded WebView2 runtime. | `APP_INTEGRITY.webview_debug_env` shown in the timeline. |
| **Injected JavaScript** (a patched bundle, a DLL hooking the webview) | The page holds no secrets: no cookie, credential, proof or CSRF. Every request is re-validated in Rust. `freezePrototype` is on, and the strict CSP allows no inline script and no remote script. The exam page cannot open new windows, navigate, download, open file pickers, print or drop files. | Sign the frontend bundle and verify its hash at load (embedded assets are inside the signed binary today). | Answers are validated server-side. The server keeps the authoritative copy and a hashed receipt. |
| **DLL injection / patched binary / debugger attach** | `APP_INTEGRITY` reports, at connect and every 5 min: the executable SHA-256, the deployment file SHA-256, `debugger_present` (`IsDebuggerPresent` + `CheckRemoteDebuggerPresent`; `TracerPid` on Linux) and the build type. A patched binary can lie, so these are hints only. | Code signing enforced on install. The network-lock service (a separate SYSTEM process) attests the app image path and Authenticode signature over its pipe (network-lock-spec). Anti-debug timing checks. | Exe hash compared with the release manifest. A hash or a field that goes missing raises a review flag. |
| **Running in a VM** | `hypervisor` hint from BIOS strings (registry, DMI) and `kern.hv_vmm_present` on macOS. Includes cloud VMs. | CPUID leaf and timing heuristics. VM-specific device enumeration. | Integrity hint flag for review. |
| **Remote desktop / remote helper** (RDP, AnyDesk, TeamViewer, VNC) | `remote_session` (`SM_REMOTESESSION`, SSH/XRDP on Linux) and `remote_tools` (process names) every 15 s, re-sent every 60 s. | Network lock blocks everything except the exam origins (WFP filters). | Hint flags, plus the phone camera sees the room. |
| **Second monitor** | `monitor_count` from the GUI and the OS. A screen-sharing exam needs a single display: `EXAM_START`/`RESUME` is refused while two are connected, and a change mid-exam suspends observation. | Pin the exam window to the primary display and blank the others. | Hint flag. The screen stream shows only one display. |
| **Virtual camera** (OBS Virtual Camera, ManyCam, DroidCam, v4l2loopback) | `virtual_cameras` hint from the camera device names. | Prefer physical devices by bus and vendor ID. Refuse known virtual sources. | Server-side AI (face, liveness) on the camera stream. The phone is an independent second camera. |
| **Screen recorders / capture-excluded overlay windows** (cheat overlays hidden from screen capture) | `capture_excluded_windows`: every visible window with `WDA_EXCLUDEFROMCAPTURE`/`WDA_MONITOR` affinity that is not the app's own process tree, by app name only. | Capture protection for the exam window, plus the screen-code overlay window (#98). | Hint flag. The screen code in the stream proves the stream is live. |
| **Copy/paste from another app** | Paste is blocked at three levels: (1) the page guard (paste and `beforeinput` events, Ctrl+V, Shift+Insert); (2) WebView2 accelerator keys and the context menu are off natively; (3) while the exam runs and its window has the focus, Rust empties the OS clipboard every second, so nothing copied elsewhere reaches the page. | macOS: `NSPasteboard` clearing. | `clipboard_blocked` signals reach the server. |
| **System proxy / MITM with a custom root CA**, hosts-file redirection | Trust is the bundled Mozilla roots only (`trust_os_roots` is off by default), so a root CA the candidate installs is not trusted. Optional SPKI pinning (`spki_sha256`) refuses any other key, even a valid one. `no_proxy()` on HTTP, and direct WebSocket connects, so `HTTP_PROXY`, WinINet and PAC are ignored. No redirects are followed. Plaintext is allowed only to loopback in development deployments. | Certificate transparency checks. Lock the deployment file with the installer ACL. | The gateway authenticates the device credential. Managed laptops present an mTLS client certificate. |
| **Clock changes** | Every timestamp the app reports uses the laptop clock corrected by the server's (`Date` headers, `serverTime`). Durations use the monotonic clock. The raw offset is in `APP_INTEGRITY.clock_offset_ms`. The exam timer comes from the server deadline. | | The server owns the deadline and clamps laptop timestamps (`noteIntegrityHint`). |
| **Editing the local journal** (deleting an event, rewinding acks, changing a hint) | Every row, meta value, supervisor snapshot and command receipt carries an HMAC-SHA256. The key is a random 32 bytes in the OS keystore, never on disk. On open, any mismatch, hole or rewind is found. The edited rows are quarantined and never sent as genuine, and a `JOURNAL_TAMPERED` event goes to the server. | | The server keeps everything it acknowledged. A replay with the same `seq` and a different hash is refused (`HASH_MISMATCH`). Gaps are visible. |
| **Editing app files** (deployment JSON, bundled pages) | Pages are embedded in the signed binary. The deployment file's SHA-256 is reported. Release builds take no command-line or environment overrides of the server address. | Installer sets ACLs. Signed deployment config. | The address the laptop reaches is the server itself. |
| **Two instances** | Single-instance lock (`tauri-plugin-single-instance`). A second launch focuses the first and is journaled as `SECOND_INSTANCE`. | | One device credential per session. The gateway allows one live agent per session. |
| **Killing the app mid-exam** | The journal records a run marker. On the next start, an unclean previous run is reported as `APP_ABNORMAL_EXIT` (pid, start time). Closing the main window asks for confirmation and journals `APP_EXIT`. The exam window cannot be closed while the exam runs. | Watchdog service restarts the app. Network lock stays engaged until heartbeat loss. | The gateway marks `DISCONNECTED`. The exam degrades until an invigilator resumes it. Offline time is credited only by approval. |
| **Replaying old requests** | No request carries a reusable secret the page could see. Commands are idempotent by key. Stale control generations are refused. The handoff is single-use, lives 60 s and is never put in a URL. | | Desktop proofs expire (30 min idle, 12 h maximum). Candidate API writes need the CSRF token and the current version (optimistic locking). |
| **Spoofing the `X-Exam-Desktop` proof** (taking the exam in a normal browser) | The proof lives only in Rust memory and is renewed every 17 min, or at once when the server says `DESKTOP_REQUIRED`. | Bind the proof to the TLS channel (channel binding / mTLS everywhere). | The proof is HMAC-signed and bound to the session and device. Managed desktops must match the certificate fingerprint. |
| **Swapping the exam page / navigating away** | `on_navigation` allows only the bundled origin. New windows are denied natively (`NewWindowResponse::Deny`), downloads refused, drag-drop handler off, zoom hotkeys and browser extensions off. | | n/a |
| **Leaving the exam window** (Alt+Tab, Win key, minimise) | Workspace presence (full screen + focused + visible) is checked every 250 ms. A leave is counted even when the candidate comes back between checks. The exam is "ready" only after the server acknowledged the return, and `EXAM_START`/`RESUME` is refused unless ready. | `pp-lockdown` backends (keyboard hook, topmost, secure-desktop detection) per lockdown-spec, with `LOCKDOWN` events. | Exam-page focus signals (`focus_lost`, `hidden`), leave totals, review queue. |
| **Faking the integrity probe** (hooking `EnumWindows`, renaming processes) | Probes run off the GUI thread every 15 s, re-sent unchanged every 60 s. An unreadable probe reports `"unknown"` with the error, never a clean value. | Kernel-assisted probes via the service. | `HINTS_INCONSISTENT` (changed values missing from `changed`) and `HINTS_UNAVAILABLE` (silence). |
| **Self-signing in for another candidate / credential theft** | The credential is in the OS keystore under the user account, and sign-in never reveals whether a User ID exists. The credential is bound to its endpoints and never sent to another origin. | | Per-User-ID throttle. Rotated refresh tokens. Revocation. |

## What Phase 1 deliberately does not claim

- **No lockdown backends.** `pp-lockdown` evaluates the rule table and reports `unavailable/unsupported_platform` once per wanted period, so the server knows the lock is off.
- **No network lock.** `NETWORK_LOCK` is reported `unavailable` (`service_missing` on Windows, `unsupported_os` elsewhere, `development` in development deployments). An exam with `network_lock_required` is therefore refused at `EXAM_START` by the server (`NETWORK_LOCK_UNAVAILABLE`), and the waiting screen tells the candidate why.
- ~~No live publishing to LiveKit~~ (Phase 2, below).
- ~~No coding terminal~~ (Phase 2, below).

## Phase 2: live media and the exam editors

- **Live media is published from Rust only** (`pp-media`, LiveKit Rust SDK). The token is the control plane's publish-only grant (`/api/v1/desktop/{session}/media/token`); the laptop never subscribes. It publishes exactly what agent-status reports as allowed (`allowed_capabilities`: policy ∩ consent ∩ exam window in front), intersected with the grant's sources, and only while connected and in an active exam. A withdrawn source is unpublished at once; leaving the active state disconnects. Plain `ws://` media servers are accepted only by development deployments.
- **Media failures are evidence, never a block.** Token refusals, lost rooms, missing frames and a silent microphone are journaled as `OBSERVATION_UNAVAILABLE` (transport `livekit`, once per outage); what is published is journaled as `MEDIA_PUBLISHING`. A tampered app that stops publishing is visible server-side through the media server's signed webhooks (`STREAM_LOST`), independently of anything the app says.
- **The microphone** is opened only while its track is published: the exam's policy must ask for audio over LiveKit, the candidate must agree in a native prompt with the exact notice text, and the server must record that answer.
- **The page still has no network, media or socket access.** The terminal and SQL console are relayed by Rust (`terminal_open/send/close`, exam window only, over a per-call channel that needs no event permission). Rust takes the one-time ticket itself (the page never sees it), connects only to the API origin's ticket path with the app's TLS, sends `start` built from an allow-listed shape, accepts only stdin/eof/kill/resize from the page within the schema's limits, and rebuilds every server message field by field from `terminal.schema.json`.
- **Editors are bundled** (CodeMirror 6, xterm.js, KaTeX with its fonts, an SVG design canvas): no CDN, no workers, no `eval`. Math is typeset only when the shared LaTeX allow-list accepts it, and KaTeX runs with `trust: false`. The CSP is unchanged (`connect-src` is IPC only); a unit test pins it and checks the page's sources open no sockets.
- **Development deployments exist only in debug builds and the separately built `e2e` feature binary** (loopback plaintext, synthetic camera, WebDriver). A shipped release build refuses `development: true`. Otherwise a candidate could point the app at a loopback proxy to the real server and feed it a generated camera picture.
- **No laptop pre-exam check steps** (ID photo, gaze calibration, voice sample). The app shows which checks are pending and opens the exam only when the server says they are done.
- **Local face counting is absent** (`CAMERA_OBSERVATION.method = "none"`). The server-side worker analyses the camera.

Every hint above can be defeated by a determined attacker with a kernel driver. That is acceptable only because the server treats them as reasons to look, combines them with the phone's independent camera and the server-side analysis, and treats a missing or inconsistent stream as a signal in its own right.
