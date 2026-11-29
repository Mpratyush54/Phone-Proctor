"""Windows exam lockdown for the candidate desktop app (BYOD, no administrator rights).

REFERENCE IMPLEMENTATION, NOT WIRED IN: the candidate desktop app is being rewritten in Rust +
Tauri and the lock is implemented there. This module and tests/test_lockdown_windows.py pin the
behaviour the port must keep; `DesktopLockdown` shows how the Python app would have used it.
The server side (policy flag `lockdown`, LOCKDOWN events, findings) is live: server/src/signals.ts.

While the exam is running (lifecycle IN_EXAM, the exam window shown, the exam policy's `lockdown`
on) the app:

* swallows the shortcuts that leave the exam window with a low-level keyboard hook
  (SetWindowsHookExW WH_KEYBOARD_LL) on its own thread with its own message loop: the Windows
  keys and every Win+ shortcut, Alt+Tab, Alt+Shift+Tab, Alt+Esc, Ctrl+Esc, Ctrl+Shift+Esc,
  Alt+F4 on the exam window, Alt+Space, PrintScreen and the app-launch keyboard keys
  (`KeyFilter`);
* keeps the exam window topmost (SetWindowPos HWND_TOPMOST, asynchronous so a busy GUI thread
  never blocks the hook thread) and brings it back within about 100-200 ms when another window
  takes the foreground (`Lockdown._tick`);
* reports every blocked attempt, every forced return and every switch to the secure desktop
  (Ctrl+Alt+Del, which Windows does not let any application block) to the exam service as
  LOCKDOWN events in the agent journal, and `unavailable` when the lock cannot engage. The
  existing leave detection (desktop_client.refresh_workspace) is unchanged and stays the
  fallback.

The lock is released at once on pause, end, kick, sign-out, loss of the server connection beyond
`OFFLINE_GRACE_S`, app exit (Qt aboutToQuit, closeEvent, atexit, SIGINT/SIGTERM/SIGBREAK) and when
the GUI thread stops answering for `HUNG_RELEASE_S` (the hook thread checks a heartbeat the GUI
thread renews every 250 ms), so a hung app never traps the candidate. A crash releases it too:
Windows removes a low-level hook when its thread or process ends.

It changes no system setting, registry value or other process. macOS is not in scope: there
the app keeps its leave detection and reports the lock as unavailable (docs/detection-limits.md).

Every Win32 call is behind `Win32Api` so the logic runs (and is tested) on any OS with a fake.
"""
from __future__ import annotations

import atexit
import collections
import logging
import os
import signal
import sys
import threading
import time
import weakref
from dataclasses import dataclass
from typing import Any, Callable, Iterable, Protocol

log = logging.getLogger(__name__)

# ---------------------------------------------------------------- keys

VK_BACK, VK_TAB, VK_RETURN = 0x08, 0x09, 0x0D
VK_SHIFT, VK_CONTROL, VK_MENU = 0x10, 0x11, 0x12
VK_ESCAPE, VK_SPACE = 0x1B, 0x20
VK_LEFT, VK_RIGHT = 0x25, 0x27
VK_SNAPSHOT, VK_DELETE = 0x2C, 0x2E
VK_D, VK_M, VK_O, VK_Q, VK_S = 0x44, 0x4D, 0x4F, 0x51, 0x53
VK_LWIN, VK_RWIN = 0x5B, 0x5C
VK_ADD, VK_SUBTRACT = 0x6B, 0x6D
VK_F4 = 0x73
VK_LSHIFT, VK_RSHIFT, VK_LCONTROL, VK_RCONTROL, VK_LMENU, VK_RMENU = 0xA0, 0xA1, 0xA2, 0xA3, 0xA4, 0xA5
VK_OEM_PLUS, VK_OEM_MINUS = 0xBB, 0xBD
# Keyboard keys that open a browser, mail, media or calculator app (VK_BROWSER_BACK .. VK_BROWSER_HOME,
# VK_LAUNCH_MAIL .. VK_LAUNCH_APP2). Volume and media keys stay allowed.
LAUNCH_KEYS = frozenset(range(0xA6, 0xAD)) | frozenset(range(0xB4, 0xB8))
# An unassigned virtual-key code: the hook's liveness probe (Windows removes a low-level hook that
# times out without telling the app, so the app checks it still sees its own probe).
VK_PROBE = 0x88
# dwExtraInfo of the app's own injected input (probe and assistive-technology replays): passed through.
OWN_INPUT = 0x5050_4C4B  # "PPLK"

WIN_KEYS = frozenset({VK_LWIN, VK_RWIN})
CTRL_KEYS = frozenset({VK_CONTROL, VK_LCONTROL, VK_RCONTROL})
SHIFT_KEYS = frozenset({VK_SHIFT, VK_LSHIFT, VK_RSHIFT})
ALT_KEYS = frozenset({VK_MENU, VK_LMENU, VK_RMENU})
MODIFIERS = CTRL_KEYS | SHIFT_KEYS | ALT_KEYS

# Windows' built-in assistive technology the policy may allow while the laptop is locked
# (`lockdown_assistive`). Their Win+ shortcuts are replayed to Windows; everything else with Win is not.
ASSISTIVE_TOOLS = ("narrator", "magnifier", "on_screen_keyboard")
DEFAULT_ASSISTIVE = frozenset(ASSISTIVE_TOOLS)

PASS, BLOCK, REPORT, REPLAY = "pass", "block", "report", "replay"


@dataclass(frozen=True)
class Decision:
    action: str = PASS
    reason: str = ""
    # REPLAY: the chord sent back to Windows as the app's own input (the Win key was swallowed).
    chord: tuple[int, ...] = ()


PASS_DECISION = Decision()


class KeyFilter:
    """Which key events the hook swallows. Pure logic; called from the hook procedure, so it only
    reads and writes a few sets.

    Modifier state: Ctrl and Shift (never swallowed) come from Windows' own key state when
    `async_down` is given, Alt from the event's LLKHF_ALTDOWN flag; the Windows keys are swallowed,
    so Windows does not see them down and the filter tracks them itself. A key-up is swallowed only
    when its key-down was, so a key held when the lock engaged or released is never left stuck.
    """

    def __init__(self, assistive: Iterable[str] = (), exam_foreground: Callable[[], bool] = lambda: True,
                 async_down: Callable[[int], bool] | None = None) -> None:
        self.assistive = frozenset(assistive) & DEFAULT_ASSISTIVE
        self.exam_foreground = exam_foreground
        self.async_down = async_down
        self.win: set[int] = set()
        self.held: set[int] = set()  # modifiers seen down (used without async_down)
        self.swallowed: set[int] = set()

    def reset(self) -> None:
        self.win.clear()
        self.held.clear()
        self.swallowed.clear()

    def _ctrl(self) -> bool:
        if self.async_down is not None:
            return self.async_down(VK_CONTROL)
        return bool(self.held & CTRL_KEYS)

    def _shift(self) -> bool:
        if self.async_down is not None:
            return self.async_down(VK_SHIFT)
        return bool(self.held & SHIFT_KEYS)

    def decide(self, vk: int, down: bool, alt: bool = False, extra: int = 0) -> Decision:
        if extra == OWN_INPUT:
            return PASS_DECISION
        if not down:
            self.win.discard(vk)
            self.held.discard(vk)
            if vk in self.swallowed:
                self.swallowed.discard(vk)
                return Decision(BLOCK, "")  # the matching key-down was swallowed; not a new attempt
            return PASS_DECISION
        if vk in MODIFIERS:
            self.held.add(vk)
            return PASS_DECISION
        alt = alt or bool(self.held & ALT_KEYS)
        decision = self._decide_down(vk, alt)
        if decision.action in (BLOCK, REPLAY):
            repeat = vk in self.swallowed
            self.swallowed.add(vk)
            if repeat:  # auto-repeat of a held key: swallowed, counted once
                return Decision(BLOCK, "")
        return decision

    def _decide_down(self, vk: int, alt: bool) -> Decision:
        if vk in WIN_KEYS:
            self.win.add(vk)
            return Decision(BLOCK, "windows_key")
        ctrl = self._ctrl()
        if self.win:
            if vk == VK_RETURN and ctrl and "narrator" in self.assistive:
                return Decision(REPLAY, "narrator", (VK_LWIN, VK_RETURN))
            if vk == VK_O and ctrl and "on_screen_keyboard" in self.assistive:
                return Decision(REPLAY, "on_screen_keyboard", (VK_LWIN, VK_O))
            if vk in (VK_OEM_PLUS, VK_ADD, VK_OEM_MINUS, VK_SUBTRACT, VK_ESCAPE) and "magnifier" in self.assistive:
                return Decision(REPLAY, "magnifier", (VK_LWIN, vk))
            if vk == VK_TAB:
                return Decision(BLOCK, "task_view")
            if ctrl and vk in (VK_LEFT, VK_RIGHT, VK_D, VK_F4):
                return Decision(BLOCK, "virtual_desktop")
            if vk in (VK_D, VK_M):
                return Decision(BLOCK, "show_desktop")
            if vk in (VK_S, VK_Q):
                return Decision(BLOCK, "search")
            return Decision(BLOCK, "windows_shortcut")
        if vk == VK_TAB and alt:
            return Decision(BLOCK, "alt_tab")
        if vk == VK_ESCAPE and alt:
            return Decision(BLOCK, "alt_esc")
        if vk == VK_ESCAPE and ctrl:
            return Decision(BLOCK, "task_manager" if self._shift() else "ctrl_esc")
        if vk == VK_F4 and alt and self.exam_foreground():
            return Decision(BLOCK, "alt_f4")
        if vk == VK_SPACE and alt:
            return Decision(BLOCK, "alt_space")
        if vk == VK_SNAPSHOT:
            return Decision(BLOCK, "print_screen")
        if vk in LAUNCH_KEYS:
            return Decision(BLOCK, "launch_key")
        if vk == VK_DELETE and ctrl and alt:
            return Decision(REPORT, "ctrl_alt_del")  # Windows never lets an app block it
        return PASS_DECISION


# ---------------------------------------------------------------- platform interface

class Win32Api(Protocol):
    """The Win32 calls the lockdown makes (`RealWin32` on Windows, a fake in tests)."""

    def supported(self) -> bool: ...
    def run_hook_loop(self, on_key: Callable[[int, bool, bool, int], bool], on_tick: Callable[[], bool],
                      tick_ms: int, ready: Callable[[bool, int], None]) -> None: ...
    def stop_loop(self, thread_id: int) -> None: ...
    def foreground_window(self) -> int: ...
    def window_pid(self, hwnd: int) -> int: ...
    def force_foreground(self, hwnd: int) -> bool: ...
    def set_topmost(self, hwnd: int, topmost: bool) -> bool: ...
    def input_desktop_is_default(self) -> bool: ...
    def send_keys(self, chord: tuple[int, ...], extra: int) -> bool: ...
    def async_down(self, vk: int) -> bool: ...


class UnsupportedApi:
    """No lockdown on this platform (macOS, Linux, the offscreen test platform)."""

    def supported(self) -> bool:
        return False

    def run_hook_loop(self, on_key, on_tick, tick_ms, ready):
        ready(False, 0)

    def stop_loop(self, thread_id):
        pass

    def foreground_window(self):
        return 0

    def window_pid(self, hwnd):
        return 0

    def force_foreground(self, hwnd):
        return False

    def set_topmost(self, hwnd, topmost):
        return False

    def input_desktop_is_default(self):
        return True

    def send_keys(self, chord, extra):
        return False

    def async_down(self, vk):
        return False


class RealWin32:
    """ctypes bindings. The hook procedure only converts the event, asks the filter and returns."""

    WH_KEYBOARD_LL = 13
    HC_ACTION = 0
    WM_KEYDOWN, WM_KEYUP, WM_SYSKEYDOWN, WM_SYSKEYUP = 0x0100, 0x0101, 0x0104, 0x0105
    WM_TIMER, WM_QUIT = 0x0113, 0x0012
    LLKHF_ALTDOWN = 0x20
    HWND_TOPMOST, HWND_NOTOPMOST = -1, -2
    SWP_NOSIZE, SWP_NOMOVE, SWP_NOACTIVATE, SWP_SHOWWINDOW, SWP_ASYNCWINDOWPOS = 0x1, 0x2, 0x10, 0x40, 0x4000
    SW_RESTORE = 9
    INPUT_KEYBOARD, KEYEVENTF_EXTENDEDKEY, KEYEVENTF_KEYUP = 1, 0x1, 0x2
    UOI_NAME = 2
    DESKTOP_READOBJECTS = 0x0001

    def __init__(self) -> None:
        import ctypes
        from ctypes import wintypes
        self.ctypes, self.wintypes = ctypes, wintypes
        user32 = self.user32 = ctypes.WinDLL("user32", use_last_error=True)
        kernel32 = self.kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        ULONG_PTR = ctypes.c_size_t
        LRESULT = ctypes.c_ssize_t

        class KBDLLHOOKSTRUCT(ctypes.Structure):
            _fields_ = [("vkCode", wintypes.DWORD), ("scanCode", wintypes.DWORD), ("flags", wintypes.DWORD),
                        ("time", wintypes.DWORD), ("dwExtraInfo", ULONG_PTR)]

        class MOUSEINPUT(ctypes.Structure):
            _fields_ = [("dx", wintypes.LONG), ("dy", wintypes.LONG), ("mouseData", wintypes.DWORD),
                        ("dwFlags", wintypes.DWORD), ("time", wintypes.DWORD), ("dwExtraInfo", ULONG_PTR)]

        class KEYBDINPUT(ctypes.Structure):
            _fields_ = [("wVk", wintypes.WORD), ("wScan", wintypes.WORD), ("dwFlags", wintypes.DWORD),
                        ("time", wintypes.DWORD), ("dwExtraInfo", ULONG_PTR)]

        class HARDWAREINPUT(ctypes.Structure):
            _fields_ = [("uMsg", wintypes.DWORD), ("wParamL", wintypes.WORD), ("wParamH", wintypes.WORD)]

        class _INPUT(ctypes.Union):
            _fields_ = [("mi", MOUSEINPUT), ("ki", KEYBDINPUT), ("hi", HARDWAREINPUT)]

        class INPUT(ctypes.Structure):
            _anonymous_ = ("u",)
            _fields_ = [("type", wintypes.DWORD), ("u", _INPUT)]

        self.KBDLLHOOKSTRUCT, self.KEYBDINPUT, self.INPUT = KBDLLHOOKSTRUCT, KEYBDINPUT, INPUT
        self.HOOKPROC = ctypes.WINFUNCTYPE(LRESULT, ctypes.c_int, wintypes.WPARAM, wintypes.LPARAM)
        user32.SetWindowsHookExW.argtypes = [ctypes.c_int, self.HOOKPROC, wintypes.HINSTANCE, wintypes.DWORD]
        user32.SetWindowsHookExW.restype = wintypes.HHOOK
        user32.CallNextHookEx.argtypes = [wintypes.HHOOK, ctypes.c_int, wintypes.WPARAM, wintypes.LPARAM]
        user32.CallNextHookEx.restype = LRESULT
        user32.UnhookWindowsHookEx.argtypes = [wintypes.HHOOK]
        user32.UnhookWindowsHookEx.restype = wintypes.BOOL
        user32.GetMessageW.argtypes = [ctypes.POINTER(wintypes.MSG), wintypes.HWND, wintypes.UINT, wintypes.UINT]
        user32.GetMessageW.restype = wintypes.BOOL
        user32.PeekMessageW.argtypes = [ctypes.POINTER(wintypes.MSG), wintypes.HWND, wintypes.UINT, wintypes.UINT, wintypes.UINT]
        user32.PeekMessageW.restype = wintypes.BOOL
        user32.TranslateMessage.argtypes = [ctypes.POINTER(wintypes.MSG)]
        user32.DispatchMessageW.argtypes = [ctypes.POINTER(wintypes.MSG)]
        user32.DispatchMessageW.restype = LRESULT
        user32.SetTimer.argtypes = [wintypes.HWND, ULONG_PTR, wintypes.UINT, ctypes.c_void_p]
        user32.SetTimer.restype = ULONG_PTR
        user32.KillTimer.argtypes = [wintypes.HWND, ULONG_PTR]
        user32.PostThreadMessageW.argtypes = [wintypes.DWORD, wintypes.UINT, wintypes.WPARAM, wintypes.LPARAM]
        user32.PostThreadMessageW.restype = wintypes.BOOL
        user32.GetForegroundWindow.restype = wintypes.HWND
        user32.GetWindowThreadProcessId.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.DWORD)]
        user32.GetWindowThreadProcessId.restype = wintypes.DWORD
        user32.AttachThreadInput.argtypes = [wintypes.DWORD, wintypes.DWORD, wintypes.BOOL]
        user32.AttachThreadInput.restype = wintypes.BOOL
        user32.SetForegroundWindow.argtypes = [wintypes.HWND]
        user32.SetForegroundWindow.restype = wintypes.BOOL
        user32.BringWindowToTop.argtypes = [wintypes.HWND]
        user32.IsIconic.argtypes = [wintypes.HWND]
        user32.IsIconic.restype = wintypes.BOOL
        user32.ShowWindowAsync.argtypes = [wintypes.HWND, ctypes.c_int]
        user32.SetWindowPos.argtypes = [wintypes.HWND, wintypes.HWND, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_int, wintypes.UINT]
        user32.SetWindowPos.restype = wintypes.BOOL
        user32.OpenInputDesktop.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
        user32.OpenInputDesktop.restype = wintypes.HANDLE
        user32.CloseDesktop.argtypes = [wintypes.HANDLE]
        user32.GetUserObjectInformationW.argtypes = [wintypes.HANDLE, ctypes.c_int, ctypes.c_void_p, wintypes.DWORD,
                                                     ctypes.POINTER(wintypes.DWORD)]
        user32.GetUserObjectInformationW.restype = wintypes.BOOL
        user32.SendInput.argtypes = [wintypes.UINT, ctypes.POINTER(INPUT), ctypes.c_int]
        user32.SendInput.restype = wintypes.UINT
        user32.GetAsyncKeyState.argtypes = [ctypes.c_int]
        user32.GetAsyncKeyState.restype = ctypes.c_short
        kernel32.GetCurrentThreadId.restype = wintypes.DWORD
        kernel32.GetModuleHandleW.argtypes = [wintypes.LPCWSTR]
        kernel32.GetModuleHandleW.restype = wintypes.HMODULE

    def supported(self) -> bool:
        return True

    def run_hook_loop(self, on_key, on_tick, tick_ms, ready):
        ctypes, wintypes, user32 = self.ctypes, self.wintypes, self.user32
        thread_id = self.kernel32.GetCurrentThreadId()
        msg = wintypes.MSG()
        user32.PeekMessageW(ctypes.byref(msg), None, 0, 0, 0)  # create this thread's message queue first
        pointer = ctypes.POINTER(self.KBDLLHOOKSTRUCT)
        downs = (self.WM_KEYDOWN, self.WM_SYSKEYDOWN)
        alt_flag = self.LLKHF_ALTDOWN
        call_next = user32.CallNextHookEx

        def procedure(code, wparam, lparam):
            # Tiny on purpose: Windows drops (and on Windows 7+ silently removes) a hook that
            # does not return within LowLevelHooksTimeout.
            if code == 0:
                try:
                    event = ctypes.cast(lparam, pointer).contents
                    if on_key(event.vkCode, wparam in downs, bool(event.flags & alt_flag), event.dwExtraInfo):
                        return 1
                except Exception:  # never let a bug swallow input
                    pass
            return call_next(None, code, wparam, lparam)

        callback = self.HOOKPROC(procedure)
        hook = user32.SetWindowsHookExW(self.WH_KEYBOARD_LL, callback, self.kernel32.GetModuleHandleW(None), 0)
        if not hook:
            ready(False, thread_id)
            return
        timer = user32.SetTimer(None, 0, max(10, int(tick_ms)), None)
        try:
            ready(True, thread_id)
            while True:
                result = user32.GetMessageW(ctypes.byref(msg), None, 0, 0)
                if result == 0 or result == -1:
                    break
                if msg.message == self.WM_TIMER and not msg.hWnd:
                    if on_tick() is False:
                        break
                    continue
                user32.TranslateMessage(ctypes.byref(msg))
                user32.DispatchMessageW(ctypes.byref(msg))
        finally:
            if timer:
                user32.KillTimer(None, timer)
            user32.UnhookWindowsHookEx(hook)
            del callback

    def stop_loop(self, thread_id):
        if thread_id:
            self.user32.PostThreadMessageW(thread_id, self.WM_QUIT, 0, 0)

    def foreground_window(self):
        return int(self.user32.GetForegroundWindow() or 0)

    def window_pid(self, hwnd):
        pid = self.wintypes.DWORD(0)
        self.user32.GetWindowThreadProcessId(hwnd, self.ctypes.byref(pid))
        return int(pid.value)

    def force_foreground(self, hwnd):
        user32 = self.user32
        current = self.kernel32.GetCurrentThreadId()
        foreground = user32.GetForegroundWindow()
        other = user32.GetWindowThreadProcessId(foreground, None) if foreground else 0
        # Share the foreground thread's input state for a moment so Windows lets this process
        # take the foreground back (the AttachThreadInput technique).
        attached = bool(other and other != current and user32.AttachThreadInput(current, other, True))
        try:
            if user32.IsIconic(hwnd):
                user32.ShowWindowAsync(hwnd, self.SW_RESTORE)
            self.set_topmost(hwnd, True)
            user32.BringWindowToTop(hwnd)
            return bool(user32.SetForegroundWindow(hwnd))
        finally:
            if attached:
                user32.AttachThreadInput(current, other, False)

    def set_topmost(self, hwnd, topmost):
        # Asynchronous: a busy or hung GUI thread never blocks the calling (hook) thread.
        flags = self.SWP_NOMOVE | self.SWP_NOSIZE | self.SWP_NOACTIVATE | self.SWP_ASYNCWINDOWPOS
        return bool(self.user32.SetWindowPos(hwnd, self.HWND_TOPMOST if topmost else self.HWND_NOTOPMOST, 0, 0, 0, 0, flags))

    def input_desktop_is_default(self):
        """False while the secure desktop (Ctrl+Alt+Del, the lock screen, a UAC prompt) has the input."""
        ctypes, wintypes, user32 = self.ctypes, self.wintypes, self.user32
        desktop = user32.OpenInputDesktop(0, False, self.DESKTOP_READOBJECTS)
        if not desktop:
            return False
        try:
            name = ctypes.create_unicode_buffer(64)
            needed = wintypes.DWORD(0)
            if not user32.GetUserObjectInformationW(desktop, self.UOI_NAME, name, ctypes.sizeof(name), ctypes.byref(needed)):
                return True
            return name.value.lower() == "default"
        finally:
            user32.CloseDesktop(desktop)

    def send_keys(self, chord, extra):
        """Press the keys of `chord` in order and release them in reverse, marked as the app's own input."""
        events = [(vk, 0) for vk in chord] + [(vk, self.KEYEVENTF_KEYUP) for vk in reversed(chord)]
        inputs = (self.INPUT * len(events))()
        for item, (vk, flags) in zip(inputs, events):
            item.type = self.INPUT_KEYBOARD
            item.ki = self.KEYBDINPUT(vk, 0, flags | (self.KEYEVENTF_EXTENDEDKEY if vk in WIN_KEYS else 0), 0, extra)
        return self.user32.SendInput(len(events), inputs, self.ctypes.sizeof(self.INPUT)) == len(events)

    def async_down(self, vk):
        return bool(self.user32.GetAsyncKeyState(vk) & 0x8000)


# ---------------------------------------------------------------- controller

OFF, ENGAGED, UNAVAILABLE = "off", "engaged", "unavailable"
TICK_MS = 100
# The GUI thread renews its heartbeat every 250 ms (desktop_client's workspace timer); this long
# without one and the hook thread releases the lock by itself.
HUNG_RELEASE_S = 3.0
# How often the hook's liveness probe is sent, and how long without seeing it means Windows removed the hook.
PROBE_EVERY_S = 2.0
PROBE_LOST_S = 5.0
# After a failed engage, try again at most this often.
RETRY_S = 30.0
# Blocked attempts are journaled together at most this often (each event lists every kind).
REPORT_EVERY_S = 2.0
# Matches the server's laptop disconnect grace (server/src/signals.ts SIGNAL_TIMING.disconnectGraceMs).
OFFLINE_GRACE_S = 30.0
MAX_PENDING = 512


class Lockdown:
    """Engage and release the lock; owns the hook thread. `update` and `drain` run on the GUI thread,
    the hook procedure and `_tick` on the hook thread, `release` on any thread."""

    def __init__(self, api: Win32Api, report: Callable[[dict[str, Any]], None], *, clock: Callable[[], float] = time.monotonic,
                 log_only: bool = False, tick_ms: int = TICK_MS, hung_after_s: float = HUNG_RELEASE_S,
                 retry_s: float = RETRY_S, own_pid: int | None = None, start_timeout_s: float = 2.0) -> None:
        self.api = api
        self.report = report
        self.clock = clock
        self.log_only = log_only
        self.tick_ms = tick_ms
        self.hung_after_s = hung_after_s
        self.retry_s = retry_s
        self.own_pid = os.getpid() if own_pid is None else own_pid
        self.start_timeout_s = start_timeout_s
        self.state = OFF
        self.unavailable_reason = ""
        self.hwnd = 0
        self._lock = threading.RLock()
        self._thread: threading.Thread | None = None
        self._thread_id = 0
        self._stop = threading.Event()
        self._heartbeat = clock()
        self._retry_at = 0.0
        self._reported_unavailable = False
        self._filter: KeyFilter | None = None
        # Hook thread -> GUI thread: ("blocked", reason) / ("returned",) / ("secure_desktop",) / ... (deque appends are atomic).
        self._pending: collections.deque = collections.deque(maxlen=MAX_PENDING)
        self._replays: collections.deque = collections.deque(maxlen=8)
        self._counts: dict[str, Any] = {}
        self._last_flush = 0.0
        self._lost_since: float | None = None
        self._secure = False
        self._probe_sent = 0.0
        self._probe_seen = 0.0
        self._next_topmost = 0.0
        self._focused = False
        self._exit_reason: str | None = None

    # --- GUI thread

    @property
    def engaged(self) -> bool:
        return self.state == ENGAGED

    def update(self, wanted: bool, hwnd: int | None, *, assistive: Iterable[str] = DEFAULT_ASSISTIVE, reason: str = "not_in_exam") -> None:
        """Called every 250 ms by the GUI thread: renews the heartbeat, engages or releases."""
        self._heartbeat = self.clock()
        with self._lock:
            if self.state == ENGAGED and (self._thread is None or not self._thread.is_alive()):
                # The hook thread stopped by itself: the GUI stopped answering or Windows removed the
                # hook (engaged again below), or it failed (unavailable, tried again after RETRY_S).
                failed = self._exit_reason is None
                self._finish(self._exit_reason or "hook_failed")
                if failed:
                    self._unavailable("hook_failed")
            if not (wanted and hwnd):
                if self.state == ENGAGED:
                    self.release(reason)
                elif self.state == UNAVAILABLE:
                    self.state = OFF
                self._reported_unavailable = False
                self._retry_at = 0.0
            elif self.state == ENGAGED and hwnd != self.hwnd:
                self.release("window_changed")
                self._engage(int(hwnd), assistive)
            elif self.state != ENGAGED and self.clock() >= self._retry_at:
                self._engage(int(hwnd), assistive)
        self.drain()

    def _engage(self, hwnd: int, assistive: Iterable[str]) -> None:
        if not self.api.supported():
            self._unavailable("unsupported_platform", retry=False)
            return
        self.hwnd = hwnd
        self._stop.clear()
        self._exit_reason = None
        self._pending.clear()
        self._lost_since = None
        self._secure = False
        now = self.clock()
        self._probe_sent = self._probe_seen = now
        self._next_topmost = 0.0
        own = self.own_pid
        api = self.api
        self._filter = KeyFilter(assistive, exam_foreground=lambda: (lambda fg: fg == hwnd or api.window_pid(fg) == own)(api.foreground_window()),
                                 async_down=api.async_down)
        started = threading.Event()
        result: dict[str, Any] = {}

        def ready(ok: bool, thread_id: int) -> None:
            result["ok"], result["thread_id"] = ok, thread_id
            started.set()

        def run() -> None:
            try:
                self.api.run_hook_loop(self._on_key, self._tick, self.tick_ms, ready)
            except Exception as error:  # a failure to install is an unavailable lock, never a crash
                log.warning("Lockdown hook thread failed (%s)", type(error).__name__)
                result.setdefault("ok", False)
            finally:
                started.set()

        thread = threading.Thread(target=run, name="exam-lockdown-hook", daemon=True)
        thread.start()
        if not started.wait(self.start_timeout_s) or not result.get("ok"):
            self._stop.set()
            if result.get("thread_id"):
                self.api.stop_loop(result["thread_id"])
            self._unavailable("hook_refused")
            return
        self._thread, self._thread_id = thread, result["thread_id"]
        self.state = ENGAGED
        self._reported_unavailable = False
        if not self.log_only:
            try:
                self.api.set_topmost(hwnd, True)
                self.api.force_foreground(hwnd)
            except Exception:
                log.warning("Lockdown could not raise the exam window")
        self.report({"action": "engaged", **({"assistive": sorted(self._filter.assistive)} if self._filter.assistive else {})})

    def _unavailable(self, reason: str, *, retry: bool = True) -> None:
        self.state = UNAVAILABLE
        self.unavailable_reason = reason
        self._retry_at = self.clock() + (self.retry_s if retry else float("inf"))
        if not self._reported_unavailable:
            self._reported_unavailable = True
            self.report({"action": "unavailable", "reason": reason})

    def release(self, reason: str = "app_exit") -> None:
        """Unhook and drop topmost. Safe from any thread, idempotent, never raises."""
        try:
            with self._lock:
                if self.state != ENGAGED:
                    return
                self._finish(reason)
        except Exception:
            log.warning("Lockdown release failed", exc_info=True)

    def _finish(self, reason: str) -> None:
        self._stop.set()
        thread, self._thread = self._thread, None
        try:
            self.api.stop_loop(self._thread_id)
        except Exception:
            pass
        if thread is not None and thread is not threading.current_thread():
            thread.join(1.0)
        if not self.log_only and self.hwnd:
            try:
                self.api.set_topmost(self.hwnd, False)
            except Exception:
                pass
        self.state = OFF
        self._retry_at = 0.0
        if self._filter is not None:
            self._filter.reset()
        self.drain(force=True)
        try:
            self.report({"action": "released", "reason": reason})
        except Exception:
            log.warning("Lockdown release could not be journaled")

    def drain(self, force: bool = False) -> None:
        """Group what the hook thread noted and journal it (at most every REPORT_EVERY_S)."""
        while self._pending:
            try:
                item = self._pending.popleft()
            except IndexError:
                break
            kind = item[0]
            if kind == "blocked":
                group = self._counts.setdefault("blocked", {"attempts": 0, "keys": set()})
                group["attempts"] += 1
                group["keys"].add(item[1])
            elif kind == "replayed":
                self._counts.setdefault("assistive", set()).add(item[1])
            else:
                self._counts[kind] = self._counts.get(kind, 0) + 1
        now = self.clock()
        if not self._counts or (not force and now - self._last_flush < REPORT_EVERY_S):
            return
        counts, self._counts = self._counts, {}
        self._last_flush = now
        verb = "would_block" if self.log_only else "blocked"
        if "blocked" in counts:
            self.report({"action": verb, "attempts": counts["blocked"]["attempts"], "keys": sorted(counts["blocked"]["keys"])})
        if counts.get("returned"):
            self.report({"action": "returned", "count": counts["returned"]})
        if counts.get("secure_desktop") or counts.get("ctrl_alt_del"):
            self.report({"action": "secure_desktop", "count": counts.get("secure_desktop", 0), "ctrl_alt_del": counts.get("ctrl_alt_del", 0)})
        if counts.get("assistive"):
            self.report({"action": "assistive", "tools": sorted(counts["assistive"])})
        if counts.get("hook_lost"):
            self.report({"action": "unavailable", "reason": "hook_removed"})

    # --- hook thread

    def _on_key(self, vk: int, down: bool, alt: bool, extra: int) -> bool:
        """The hook procedure's logic: returns True to swallow the event."""
        if extra == OWN_INPUT and vk == VK_PROBE:
            self._probe_seen = self.clock()
            return True  # the app's own probe never reaches any window
        key_filter = self._filter
        if key_filter is None or self._stop.is_set():
            return False
        decision = key_filter.decide(vk, down, alt, extra)
        if decision.reason:
            if decision.action == BLOCK:
                self._pending.append(("blocked", decision.reason))
            elif decision.action == REPORT:
                self._pending.append((decision.reason,))
            elif decision.action == REPLAY:
                if not self.log_only:  # log-only passed the original keys: replaying would press them twice
                    self._replays.append(decision.chord)
                self._pending.append(("replayed", decision.reason))
        if self.log_only:
            return False
        return decision.action in (BLOCK, REPLAY)

    def _tick(self) -> bool:
        """Every TICK_MS on the hook thread: watchdog, hook probe, assistive replays, foreground.
        Returns False to end the hook loop (which unhooks)."""
        if self._stop.is_set():
            return False
        now = self.clock()
        try:
            if now - self._heartbeat > self.hung_after_s:
                self._exit_reason = "not_responding"
                self._drop_topmost()
                return False
            self._watch_foreground(now)
            if self._probe_seen < self._probe_sent:
                if not self._focused:
                    self._probe_seen = self._probe_sent  # the probe cannot reach the hook now: not judged
                elif now - self._probe_sent > PROBE_LOST_S:
                    self._pending.append(("hook_lost",))
                    self._exit_reason = "hook_removed"
                    self._drop_topmost()
                    return False
            elif self._focused and now - self._probe_sent >= PROBE_EVERY_S:
                self._probe_sent = now
                self.api.send_keys((VK_PROBE,), OWN_INPUT)
            while self._replays:
                self.api.send_keys(self._replays.popleft(), OWN_INPUT)
        except Exception:
            log.warning("Lockdown tick failed", exc_info=True)
        return True

    def _drop_topmost(self) -> None:
        if not self.log_only and self.hwnd:
            try:
                self.api.set_topmost(self.hwnd, False)
            except Exception:
                pass

    def _watch_foreground(self, now: float) -> None:
        self._focused = False
        if not self.api.input_desktop_is_default():
            # The secure desktop: Ctrl+Alt+Del, the lock screen or a UAC prompt. No app can block or leave it.
            if not self._secure:
                self._secure = True
                self._pending.append(("secure_desktop",))
            return
        self._secure = False
        foreground = self.api.foreground_window()
        if foreground == self.hwnd or (foreground and self.api.window_pid(foreground) == self.own_pid):
            # The exam window or one of the app's own dialogs (an invigilator warning, a consent question).
            self._focused = True
            self._lost_since = None
            if not self.log_only and now >= self._next_topmost:
                self._next_topmost = now + 1.0
                self.api.set_topmost(self.hwnd, True)
            return
        if foreground and self._lost_since is None:
            # Another app took the foreground (no foreground window at all is a switch in progress).
            self._lost_since = now
            self._pending.append(("returned",))
        if not self.log_only:
            self.api.force_foreground(self.hwnd)


# ---------------------------------------------------------------- the desktop app's use

# Candidate copy (#lockdown). Shown on the connect screen and above the exam page while locked.
CONNECT_NOTICE = ("Laptop lock (Windows): if your exam uses it, you can't switch to other apps while the exam is running. "
                  "Shortcuts like Alt+Tab and the Windows key don't work, and attempts are reported to your invigilator. "
                  "It is released as soon as your exam is paused or ends.")
EXAM_NOTICE = "This laptop is locked to your exam. It is released when your invigilator pauses or ends the exam."


def lockdown_wanted(*, policy: bool, lifecycle: str | None, connected: bool, offline_for: float, shown: bool,
                    ended: bool, cancelled: bool) -> tuple[bool, str]:
    """Whether the lock should be on now, and why not. Fail-open: anything unknown means off."""
    if cancelled:
        return False, "app_exit"
    if ended or lifecycle == "ENDED":
        return False, "ended"
    if not policy:
        return False, "policy_off"
    if lifecycle == "PAUSED":
        return False, "paused"
    if lifecycle == "BLOCKED":
        return False, "blocked"
    if lifecycle != "IN_EXAM":
        return False, "not_in_exam"
    if not connected and offline_for > OFFLINE_GRACE_S:
        return False, "offline"
    if not shown:
        return False, "window_hidden"
    return True, ""


def platform_api(platform_name: str = "") -> Win32Api:
    """The real Win32 API on a Windows desktop session; no lock on another OS, on Qt's offscreen
    platform (tests) or with PHONE_PROCTOR_LOCKDOWN=off (a support switch for a broken machine)."""
    if sys.platform != "win32" or platform_name in ("offscreen", "minimal") or os.environ.get("PHONE_PROCTOR_LOCKDOWN", "").lower() == "off":
        return UnsupportedApi()
    try:
        return RealWin32()
    except Exception:
        return UnsupportedApi()


_LIVE: "weakref.WeakSet[Lockdown]" = weakref.WeakSet()
_HOOKS_INSTALLED = False


def release_all(reason: str = "app_exit") -> None:
    for lockdown in list(_LIVE):
        lockdown.release(reason)


def install_exit_hooks() -> None:
    """Release every lock at interpreter exit and on SIGINT/SIGTERM/SIGBREAK (then the previous
    handler runs). Qt's aboutToQuit and the window's closeEvent are connected by desktop_client."""
    global _HOOKS_INSTALLED
    if _HOOKS_INSTALLED:
        return
    _HOOKS_INSTALLED = True
    atexit.register(release_all)
    if threading.current_thread() is not threading.main_thread():
        return
    for name in ("SIGINT", "SIGTERM", "SIGBREAK"):
        number = getattr(signal, name, None)
        if number is None:
            continue
        try:
            previous = signal.getsignal(number)

            def handler(signum, frame, previous=previous):
                release_all()
                if callable(previous):
                    previous(signum, frame)
                elif previous == signal.SIG_DFL:
                    signal.signal(signum, signal.SIG_DFL)
                    signal.raise_signal(signum)
            signal.signal(number, handler)
        except (ValueError, OSError, RuntimeError):
            pass


class DesktopLockdown:
    """The candidate app's lock: reads the exam state from the window, journals reports through
    the agent, and releases on every exit path. desktop_client.py calls `sync` from its 250 ms
    workspace check and `release` when the exam stops or the app closes."""

    def __init__(self, window: Any, api: Win32Api | None = None, *, clock: Callable[[], float] = time.monotonic) -> None:
        self.window = window
        self.clock = clock
        if api is None:
            try:
                from PySide6.QtGui import QGuiApplication
                api = platform_api(QGuiApplication.platformName())
            except Exception:
                api = UnsupportedApi()
        self.lockdown = Lockdown(api, self.journal, clock=clock)
        self._offline_since: float | None = None
        self.last_reason = ""
        _LIVE.add(self.lockdown)
        install_exit_hooks()

    @property
    def engaged(self) -> bool:
        return self.lockdown.engaged

    def journal(self, event: dict[str, Any]) -> None:
        agent = getattr(self.window, "agent", None)
        runtime = getattr(agent, "runtime", None)
        wal = getattr(runtime, "wal", None)
        if wal is None:
            return
        try:
            wal.append("LOCKDOWN", {"event_type": "LOCKDOWN", "capability": "workspace", **event, "observed_at": time.time()},
                       priority="high")
        except Exception:
            log.warning("Lockdown event could not be journaled")

    def state(self) -> tuple[bool, str, int | None, frozenset[str]]:
        window = self.window
        agent = getattr(window, "agent", None)
        supervisor = getattr(getattr(agent, "runtime", None), "supervisor", None)
        desired = getattr(supervisor, "desired_lifecycle_state", None)
        lifecycle = getattr(desired, "value", desired) if desired is not None else None
        connected = bool(getattr(agent, "connected", False))
        now = self.clock()
        if connected:
            self._offline_since = None
        elif self._offline_since is None:
            self._offline_since = now
        shown = hasattr(window, "view") and window.isVisible() and not window.isMinimized()
        wanted, reason = lockdown_wanted(policy=bool(getattr(agent, "lockdown_enabled", False)), lifecycle=lifecycle,
                                         connected=connected, offline_for=0.0 if connected else now - self._offline_since,
                                         shown=shown, ended=bool(getattr(window, "exam_ended", False)),
                                         cancelled=window.cancel.is_set())
        hwnd = int(window.winId()) if wanted else None
        assistive = frozenset(getattr(agent, "lockdown_assistive", DEFAULT_ASSISTIVE))
        return wanted, reason, hwnd, assistive

    def sync(self) -> None:
        try:
            wanted, reason, hwnd, assistive = self.state()
        except Exception:
            log.warning("Lockdown state unavailable; releasing", exc_info=True)
            wanted, reason, hwnd, assistive = False, "error", None, DEFAULT_ASSISTIVE
        self.last_reason = reason
        self.lockdown.update(wanted, hwnd, assistive=assistive, reason=reason)

    def release(self, reason: str = "app_exit") -> None:
        self.lockdown.release(reason)
