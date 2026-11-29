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
- A NULL foreground means a switch is under way: force the window back, but don't count it.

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
| `returned` | `count: int` | LOCKDOWN_ATTEMPT |
| `secure_desktop` | `count: int`, `ctrl_alt_del: int` | LOCKDOWN_ATTEMPT |
| `unavailable` | `reason`: `hook_refused`, `hook_failed`, `hook_removed`, `unsupported_platform` or `not_responding` | LOCKDOWN_UNAVAILABLE |
| `assistive` | `tools: [..]` | timeline |
| `would_block` | `attempts`, `keys` (log-only test mode) | timeline |

Never send ordinary keystrokes.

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
