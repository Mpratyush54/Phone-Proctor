# Desktop app spec: keyboard and window lockdown

This spec is for the Rust/Tauri candidate desktop app.

The server side is done (branch `feat/windows-lockdown`):
- **Policy:** `lockdown` (default on) and `lockdown_assistive`.
- **Gateway:** the `resumed` message carries `lockdown_enabled` and `lockdown_assistive`.
- **Events:** `LOCKDOWN` events become `LOCKDOWN_ATTEMPT` and `LOCKDOWN_UNAVAILABLE` findings.

`agent/lockdown_windows.py` and `tests/test_lockdown_windows.py` fix the Windows behaviour. Port both, and treat the test table as the acceptance list. macOS and Linux backends are added in Phase 2 (see the end).

## 1. Policy input

Read the policy from the gateway `resumed` payload:
- `lockdown_enabled: bool`
- `lockdown_assistive: string[]`, a subset of `narrator`, `magnifier`, `on_screen_keyboard`

Read it again on every reconnect. The lock stays off until the server has sent the policy.

## 2. When the lock is engaged

The lock is engaged only when every condition below holds. If one stops holding, release at once with the reason shown:

| Condition | Release reason |
|---|---|
| The app is not exiting | `app_exit` |
| The exam has not ended | `ended` |
| The policy is on | `policy_off` |
| The desired state is not PAUSED | `paused` |
| The desired state is not BLOCKED | `blocked` |
| The desired state is IN_EXAM | `not_in_exam` |
| The app is connected, or has been disconnected for 30 s or less | `offline` |
| The exam window exists, is visible and is not minimised | `window_hidden` |

Also release when:
- the connection worker stops: `disconnected`;
- the native window handle changes: `window_changed`, then engage again on the new window;
- any error occurs: `error`.

The rule is fail-open: anything unknown means the lock is off. The GUI re-checks every 250 ms, and that check also serves as the heartbeat for the hook thread (section 4).

## 3. Keyboard hook (Windows)

### Hook thread

Use `WH_KEYBOARD_LL` on its own thread with its own message loop:
1. Call `PeekMessageW` once, then `SetWindowsHookExW(WH_KEYBOARD_LL, proc, GetModuleHandleW(NULL), 0)`.
2. Loop on `GetMessageW`. A thread timer, `SetTimer(NULL, 0, 100, NULL)`, drives the tick: handle `WM_TIMER` messages whose hwnd is NULL.
3. Stop by sending `PostThreadMessageW(WM_QUIT)`. As a backstop, check a stop flag in the tick.
4. In cleanup, always call `KillTimer` and `UnhookWindowsHookEx`.

### Hook procedure

- **Decide and return, nothing else.** Never call `SendInput`, write the journal or do any I/O from it. Measured time is about 3–18 µs.
- **Return values.** Return 1 to swallow a key; otherwise call `CallNextHookEx`. Pass every key when `nCode != HC_ACTION`, and pass the key if the procedure itself errors.
- **Modifier state.**
  - Ctrl and Shift: read with `GetAsyncKeyState`. These keys are never swallowed.
  - Alt: `LLKHF_ALTDOWN`, or Alt seen down.
  - Win keys: track them yourself, because they are swallowed.
- **Key repeats.** Swallow a key-up only if its key-down was swallowed. A held, repeating key counts once.
- **The app's own input.** Input marked with the app's own `dwExtraInfo` (`0x50504C4B`) always passes, except the liveness probe key, which is swallowed.

### Blocked keys

The reason names are wire values:

| Keys | Reason |
|---|---|
| LWin or RWin alone | `windows_key` |
| Win+Tab | `task_view` |
| Win+Ctrl+Left, Win+Ctrl+Right, Win+Ctrl+D, Win+Ctrl+F4 | `virtual_desktop` |
| Win+D, Win+M | `show_desktop` |
| Win+S, Win+Q | `search` |
| Any other Win shortcut | `windows_shortcut` |
| Alt+Tab, including Alt+Shift+Tab and Ctrl+Alt+Tab | `alt_tab` |
| Alt+Esc | `alt_esc` |
| Ctrl+Esc | `ctrl_esc` |
| Ctrl+Shift+Esc | `task_manager` |
| Alt+F4, only while the foreground window belongs to the app | `alt_f4` |
| Alt+Space | `alt_space` |
| PrintScreen, with any modifiers | `print_screen` |
| Launch keys: VK 0xA6–0xAC and 0xB4–0xB7. Volume and media keys pass. | `launch_key` |

PrintScreen is blocked in addition to the capture exclusion: `SetWindowDisplayAffinity(WDA_EXCLUDEFROMCAPTURE)`, falling back to `WDA_MONITOR`.

### Keys that pass

- Ordinary typing, Tab, Shift+Tab, Esc, F4, Space, Enter, Ctrl+C, and Alt on its own.
- Ctrl+Alt+Del passes, because no app can block it. It is counted as `ctrl_alt_del`.

### Assistive technology

These are allowed only when the policy lists them. The original key is swallowed. On the next tick, never inside the hook procedure, the chord is replayed with `SendInput`, marked with the app's own `dwExtraInfo`. LWin needs `KEYEVENTF_EXTENDEDKEY`.

| Tool | Shortcut | Replayed as |
|---|---|---|
| Narrator | Win+Ctrl+Enter | [LWIN, RETURN], while Ctrl is still held |
| On-Screen Keyboard | Win+Ctrl+O | [LWIN, O] |
| Magnifier | Win+(OEM_PLUS, ADD, OEM_MINUS, SUBTRACT or ESCAPE) | [LWIN, key] |

If a tool is not allowed, its shortcut is blocked like any other Win shortcut.

## 4. Tick (every 100 ms)

### Watchdog

If the GUI heartbeat is more than 3 s old:
1. Drop topmost.
2. End the loop, which unhooks. The reason is `not_responding`.
3. Engage again once the GUI answers.

### Secure desktop

Check the input desktop with `OpenInputDesktop(0, FALSE, DESKTOP_READOBJECTS)`, then `GetUserObjectInformationW(UOI_NAME)`. If the call fails, or the name is not "Default", the user is on a secure desktop (Ctrl+Alt+Del, Win+L or UAC):
- Count `secure_desktop` once per switch.
- Never force the exam window back while the secure desktop is showing.

### Foreground

The foreground is fine if it is the exam window or any window of the app's own process: warnings and consent dialogs count. Re-assert `HWND_TOPMOST` at most once a second.

If another process's window is in front:
- Count `returned` once per loss.
- Force the exam window back on every tick until it returns.
- A NULL foreground means a switch is under way: force the window back, but don't count it, unless it lasts 1 s although the window is forced back every tick; then count `returned` once.

### Virtual desktops

Win+Ctrl+Left/Right/D/F4 and Win+Tab are swallowed by the hook, but a four-finger touchpad swipe (and a three-finger swipe up into Task View) switches the virtual desktop without any key. The exam window stays behind on the old desktop, where `SetForegroundWindow` fails silently, and the foreground is often no window at all.

- Every tick asks whether the exam window is on the current virtual desktop (the documented `IVirtualDesktopManager::IsWindowOnCurrentVirtualDesktop`). The call goes into explorer, so it runs on a worker (abandoned after 1.5 s if stuck) and the tick reads the last answer: the hook thread never blocks.
- If it is not: count `returned` once with a `virtual_desktop` count of its own, then move the exam window onto the current desktop (`MoveWindowToDesktop`, allowed for the app's own windows) and force it to the front. The current desktop's id is read from the foreground window, or, right after a swipe when there is none, from a 1x1 transparent, never-activated window of the app's own, shown and destroyed at once (Windows places a new window on the current desktop).
- The black covers of the other monitors are created again on the current desktop.
- Touchpad gestures are not turned off: that is a registry setting (section 5: change no system setting), and a crash would leave it changed. Wherever the candidate swipes to, the exam window follows within a few ticks.

### Forcing the window back

1. `AttachThreadInput(cur, fg, TRUE)`
2. If `IsIconic`, call `ShowWindowAsync(SW_RESTORE)`.
3. `SetWindowPos(HWND_TOPMOST, SWP_NOMOVE|SWP_NOSIZE|SWP_NOACTIVATE|SWP_ASYNCWINDOWPOS)`
4. `BringWindowToTop`
5. `SetForegroundWindow`
6. Detach in a finally block.

Always use `SWP_ASYNCWINDOWPOS`, so a hung GUI can never block the hook thread.

### Liveness probe

Windows silently removes a low-level hook that exceeds `LowLevelHooksTimeout`. To catch that:
- Every 2 s, `SendInput` the unassigned key 0x88 with the app's own marker. Do this only while the exam window has the foreground and the desktop is "Default".
- The hook swallows the probe and records the time.
- If the probe isn't seen within 5 s, send `unavailable` / `hook_removed`, end the loop and engage again.
- Don't judge a pending probe while the exam window doesn't have the foreground.

## 5. Window

- The exam window is full screen and frameless.
- On engage: `SetWindowPos(HWND_TOPMOST)` natively, then force it to the foreground. On release: `HWND_NOTOPMOST`.
- Set always-on-top when the window is created, or change it natively. Never recreate the window, because a recreated window counts as a leave.
- If the window stops being full screen while locked, make it full screen again.
- Change no system setting or registry value, don't hide the taskbar, and kill no process.

## 6. Release on every exit path

Every exit path must unhook and drop topmost:
- every lifecycle reason in section 2;
- window close and app quit;
- a panic, through Drop guards;
- the console control handler, if a console is attached;
- the watchdog.

If the app crashes, Windows removes the hook when the thread dies. Release is idempotent and safe to call from any thread.

## 7. When the lock can't engage

- **Reasons:** `hook_refused`, `hook_failed` or `unsupported_platform`.
- **Reporting:** send `unavailable` once per wanted period.
- **Retry:** after 30 s; for `unsupported_platform`, wait until the next wanted period.
- **Fallback:** otherwise behave as if there were no lock. The existing leave detection still applies.
- **Support switch:** `PHONE_PROCTOR_LOCKDOWN=off`.

## 8. Events

Write each event to the journal at high priority:

```json
{"event_type":"LOCKDOWN","capability":"workspace","action":"…","observed_at":0}
```

Gather events from the hook thread and flush them at most every 2 s, and once more at release.

| action | Extra fields | Finding |
|---|---|---|
| `engaged` | `assistive: [tools]` | timeline |
| `released` | `reason` (any section 2 reason, or `not_responding`, `hook_removed`, `hook_failed`) | timeline |
| `blocked` | `attempts: int`, `keys: [reasons]` | LOCKDOWN_ATTEMPT |
| `returned` | `count: int`, `virtual_desktop: int` (how many of them were a switch to another virtual desktop; absent when none) | LOCKDOWN_ATTEMPT |
| `secure_desktop` | `count: int`, `ctrl_alt_del: int` | LOCKDOWN_ATTEMPT |
| `unavailable` | `reason`: `hook_refused`, `hook_failed`, `hook_removed`, `unsupported_platform` or `not_responding` | LOCKDOWN_UNAVAILABLE |
| `assistive` | `tools: [..]` | timeline |
| `would_block` | `attempts`, `keys` (log-only test mode) | timeline |
| `other_apps` | before the exam (section 8a): `outcome` (`none`, `closed`, `left_open`), `apps: [names]`, `left_open: [names]` | APPS_LEFT_OPEN once the exam is live, when `left_open` is not empty |

Never send ordinary keystrokes.

## 8a. Close other apps (before the exam)

The original app showed "Unallowed Application Detected" with a live list until the candidate closed them (assets/dashboard.html and screen/proctor_thread.py on master). The desktop app does the same when the policy has the lock on:

- After sign-in, consent, pairing and the server's checks, and before the exam window opens, the main window lists the other open apps: every window Alt+Tab would show, on any virtual desktop, except the exam app's own (its process tree), the shell (taskbar, Start, flyouts, input UI) and Windows' own processes; and the remote-access, chat and recording tools of the original blocklist (Discord, TeamViewer, AnyDesk, RustDesk, Zoom, Skype, WhatsApp, Telegram, OBS) still running in the candidate's session without a window.
- The list updates every second. The exam window opens by itself as soon as it is empty. If an app opens while the exam window waits for the invigilator, the list comes forward again. While any app is listed the workspace is not ready, so the server refuses EXAM_START.
- "Close them for me" asks exactly the listed windows to close (`WM_CLOSE`, like their close buttons). No process is killed; an app may ask to save first. Background tools are quit by the candidate from their icon.
- "I can't close them", after a confirmation, lets the exam go on with those apps open (by app, so another window of the same app does not stop it again). The candidate is never trapped.
- Each time the gate lets the exam go on, one LOCKDOWN `other_apps` event: `outcome`, the names of the apps that held it back, and the names left open. App names only; window titles never leave the laptop. The server raises APPS_LEFT_OPEN for the names left open once the exam is live.
- Not on macOS or Linux (the list is empty there).

## 9. Candidate copy

- **Connect screen:** "Laptop lock (Windows): if your exam uses it, you can't switch to other apps while the exam is running. Shortcuts like Alt+Tab and the Windows key don't work, and attempts are reported to your invigilator. It is released as soon as your exam is paused or ends."
- **Exam banner:** "This laptop is locked to your exam. It is released when your invigilator pauses or ends the exam."

## 10. Limits

These can't be blocked, only reported or covered by other checks:
- Ctrl+Alt+Del, Win+L and UAC.
- Touch and pen edge gestures, and the mouse. Forcing the window back is the defence here.
- Second devices.
- VMs and remote access.
- KVM switches and other hardware.
- Modified clients, and admin or kernel software.

See `docs/detection-limits.md`.

## Phase 2: macOS and Linux backends (owner requirement: every desktop OS)

### macOS

- **Kiosk mode:** `NSApplication.presentationOptions` with `.hideDock`, `.hideMenuBar`, `.disableProcessSwitching`, `.disableForceQuit`, `.disableSessionTermination` and `.disableHideApplication`, in a full-screen window.
- **Keyboard:** a `CGEventTap` for the remaining shortcuts. This needs the Accessibility (Input Monitoring) permission. If the permission is missing, report `unavailable` / `permission_missing`.
- **Forcing back:** the same rules, using `NSApp.activate` with `NSWindow.level = .screenSaver` while locked.

### Linux (X11 first)

- **Keyboard:** `XGrabKeyboard` on the exam window, plus EWMH `_NET_WM_STATE_FULLSCREEN` and `_NET_WM_STATE_ABOVE`.
- **Wayland:** compositors don't allow global grabs. Report `unavailable` / `unsupported_platform`, and document `gnome-kiosk` or `cage` as the managed option.

## Phase 2 status (implemented in `desktop/crates/pp-lockdown`)

The wire protocol is unchanged: every `action`, `reason` and `keys` value is one that `server/src/signals.ts` already knows.

### Where it differs from or adds to the text above

- **Support switch.** `PHONE_PROCTOR_LOCKDOWN=off` is still honoured. While the server wants the lock, the switch is now reported once per wanted period as `unavailable` / `policy_off`, so it is never silent.
- **macOS permission.** A missing Accessibility permission is reported as `unavailable` / `hook_refused`, because the vocabulary has no `permission_missing`. The kiosk presentation options still engage. The system prompt is shown once, and the tap is retried every 30 s.
- **Liveness check: removed on Windows.** Two findings on Windows Server 2022. First, the injected probe of section 4 was never seen by the hook inside the real app: SendInput succeeded and no probe arrived, so every engage ended in a false `hook_removed` after about 7 s and briefly unhooked the lock. Second, a passive replacement (raw keyboard input with `RIDEV_INPUTSINK`, registered on the hook thread) stopped the low-level hook from being called at all. A bisect confirmed it: 0/41 attempts were blocked with raw input registered, and 41/41 without. This is the same mechanism as the raw-keyboard bullet below. A silently removed hook is therefore not detected on Windows today. The engine keeps a `keys_missed_by_hook` input for a future detector. Foreground forcing, the GUI watchdog and the workspace leave detection still apply.
- **Raw keyboard registrations are suspended while locked (the root cause of the real app not blocking).** While a raw keyboard input registration exists in the process, Windows calls that process's `WH_KEYBOARD_LL` hook for almost no keys. Tauri's windowing layer (tao) registers raw keyboard input when the app starts. The evidence, from Windows Server 2022:
  - In the real app the hook thread was alive and pumping messages, but the hook was called 4 to 12 times for dozens of injected shortcuts.
  - The app and the attacker were both in session 1 on `WinSta0\Default`, so a session or desktop mismatch is ruled out.
  - The same happened whether tauri-driver/msedgedriver started the app or the harness did, so the launch method is ruled out.
  - The probe binary with a raw keyboard registration blocked 0/41 shortcuts; without one it blocked 41/41.

  The hook thread now saves and removes the process's keyboard and keypad raw registrations before installing the hook, re-checks every 5 s, and restores them when the hook loop ends. That happens in a drop guard, and also when the hook fails to install. Probe scenario E guards this.
- **Hook thread never blocks.** `SetForegroundWindow`, `AttachThreadInput` and `SendInput` (which waits on the hook chain) run on an `exam-lockdown-enforcer` thread (`enforcer.rs`). The hook thread only reads state.
- **Forcing the exam back retries until it is really in front.** The tick asks every 100 ms while another app is in front, with one attempt at a time. Each attempt does the following:
  1. Calls `AttachThreadInput` on the foreground thread, restores the window, makes it topmost asynchronously, and calls `SetForegroundWindow`.
  2. If the exam window is still not in front, presses Alt as the app's own input and calls `SetForegroundWindow` again. Pressing Alt grants this process the foreground right.

  `BringWindowToTop` is no longer used: it is synchronous with the exam window's busy thread. An attempt still running after 1.5 s is stuck: its worker is abandoned and the next request runs on a fresh one, and the abandoned worker cannot clear the newer attempt's pending state. An attempt that panics still clears its pending state.

  This fixes a bug the network-lock agent found: Notepad stayed in front in 2 of 4 runs, because requests were dropped while one slow attempt was pending and nothing retried. Each attempt is traced with its duration, whether it attached, the first result, whether it escalated, and whether the exam ended up in front.
- **`hook_removed` loop.** A second `hook_removed` within 60 s waits 30 s before the next engage. A tampered `LowLevelHooksTimeout` would otherwise cause a re-engage every few seconds.
- **Shell UI that will not yield (Windows).** Shell flyouts such as the Networks prompt or Start sit above every topmost window and ignore `SetForegroundWindow`. When a window of `explorer.exe`, `ShellExperienceHost`, `StartMenuExperienceHost`, `SearchHost` or `SearchApp` keeps the foreground for 0.5 s after being forced back, it is dismissed with Escape, marked as the app's own input, at most once a second. Other apps are only forced back and counted (`returned`).
- **WebView2 popups.** A `<select>` list or the IME window is owned by the exam window but lives in `msedgewebview2.exe`. A window whose root owner belongs to the app counts as the app's own.
- **Other monitors (Windows).** While locked, every monitor without the exam window is covered by a black, topmost, non-activating window. The covers are re-checked every second.
- **Capture exclusion (Windows).** The exam window gets `WDA_EXCLUDEFROMCAPTURE` (fallback `WDA_MONITOR`) only when the exam does not stream the screen (`resumed.screen_enabled == false`). With a screen stream, the app's own capture must see the exam.
- **Keep awake.** Idle sleep and display-off are prevented while locked (`SetThreadExecutionState` on the hook thread). Closing the lid still sleeps the laptop, and the server sees the disconnect.
- **Linux implementation.** The keyboard and pointer are grabbed with GDK (`gdk_seat_grab`, `owner_events`) on GTK's own connection, so the exam page keeps receiving keys. The window's key handler names and swallows shortcuts (`keys::classify_x11`). The active window is read from `_NET_ACTIVE_WINDOW`, because GTK ignores focus changes made during a grab. The window is re-activated with an X server timestamp, so focus-stealing prevention accepts it. A broken grab is taken back, and one that cannot be retaken within 5 s is `hook_removed`.
- **Never trapped (Linux, macOS).** The GTK or main-thread tick releases the lock when the app heartbeat is older than 3 s (`not_responding`). If the GTK or main thread itself hangs for 20 s while locked, a watchdog thread ends the process. The X server drops the grab with the connection, and macOS drops the presentation options with the process.

### macOS and Linux shortcut names

| Shortcut | Reason |
|---|---|
| Cmd+Tab, Cmd+Shift+Tab, Cmd+\` | `alt_tab` |
| Cmd+Space, Spotlight key | `search` |
| Cmd+Opt+Esc (Force Quit) | `task_manager` |
| Cmd+Q, Cmd+W | `alt_f4` |
| Cmd+H, Cmd+M, F11 | `show_desktop` |
| Cmd+Shift+3/4/5/6 | `print_screen` |
| Mission Control key, F3, Ctrl+Up/Down | `task_view` |
| Ctrl+Left/Right, Ctrl+1..9 (Spaces) | `virtual_desktop` |
| Launchpad, F4 | `launch_key` |
| Ctrl+Cmd+Q (lock), Cmd+Opt+D, Ctrl+Cmd+F | `windows_shortcut` |
| X11: Super, Super+anything | `windows_key`, then as on Windows |
| X11: Alt+Tab, Alt+\`, Ctrl+Alt+Tab | `alt_tab` |
| X11: Ctrl+Alt+arrows, Super+PageUp/Down | `virtual_desktop` |
| X11: Alt+F1/F2 | `search` |
| X11: Alt+F7/F8/F10, Ctrl+Alt+L | `windows_shortcut` |
| X11: Ctrl+Alt+Delete, Ctrl+Alt+Esc, Ctrl+Shift+Esc | `task_manager` |
| X11: Ctrl+Alt+T, XF86 launcher keys | `launch_key` |
| X11: Print (any modifiers) | `print_screen` |

### Tests

- **Unit tests (`cargo test -p pp-lockdown`).** These cover the Windows acceptance table of `tests/test_lockdown_windows.py`, the macOS and X11 tables, the rule table, the controller and the hook engine with a fake OS. A mutation check covered 24 mutants of the key tables, rules, watchdog, liveness check, shell-UI dismissal, foreground reporting and flush interval, and every mutant was killed.
- **Real desktop, without the server (`examples/lockdown_probe.rs` with `e2e/lockdown/probe-{windows.ps1,linux.sh}`).** Four checks: shortcuts while locked, a hung GUI heartbeat, a crash while locked, and Wayland honesty.
- **Real app against a real server (`e2e/run-e2e.mjs --lockdown-attack e2e/lockdown/attack-{windows.ps1,linux.sh}`).** The shortcuts are tried during the exam. The run then checks the `LOCKDOWN` events, the `LOCKDOWN_ATTEMPT` finding, the release on submit, and that the desktop is free afterwards.

### Known gaps

- **Touchpad gestures.** A swipe to another virtual desktop or into Task View cannot be blocked without changing a system setting; it is undone instead (section 4, Virtual desktops) and reported.
- **Cannot block.** Ctrl+Alt+Del, Win+L and UAC: reported as `secure_desktop`. On Linux, Ctrl+Alt+F*n* VT switches are made by the X server before any grab; they are detected as a leave by workspace presence. Touch and pen edge gestures are countered by forcing the window back.
- **Elevated windows (Windows).** An elevated window over a non-elevated exam app may refuse to give the foreground back because of UIPI. It is still counted as `returned`. The test VM ran elevated.
- **macOS.** Untested on a real Mac.
- **Wayland.** No lock. Managed Linux exam machines can use a kiosk compositor (`cage`, `gnome-kiosk`).
- **Exam banner.** The banner text from section 9 is not shown on the exam page yet. It belongs to the exam UI.
