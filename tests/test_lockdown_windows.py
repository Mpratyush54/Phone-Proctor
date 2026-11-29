"""Windows exam lockdown (agent/lockdown_windows.py) with a fake Win32 API: runs on any OS.

No test here installs a real keyboard hook: the Win32 calls are behind `Win32Api`, and the app
picks the real one only on a Windows desktop session (never on Qt's offscreen platform).
"""
from __future__ import annotations

import threading
import types

import pytest

from agent import lockdown_windows as lw
from agent.lockdown_windows import (BLOCK, PASS, REPLAY, REPORT, DesktopLockdown, KeyFilter, Lockdown, lockdown_wanted)

EXAM, OTHER, DIALOG = 1001, 2002, 3003
OWN_PID, OTHER_PID = 10, 20
A, C, E, ENTER, TAB, ESC, SPACE, F4 = 0x41, 0x43, 0x45, lw.VK_RETURN, lw.VK_TAB, lw.VK_ESCAPE, lw.VK_SPACE, lw.VK_F4


class Clock:
    def __init__(self):
        self.now = 1000.0

    def __call__(self):
        return self.now


class FakeApi:
    """Stands in for user32: records every call; the hook loop blocks until stopped like the real one."""

    def __init__(self, refuse=False, supported=True):
        self.refuse = refuse
        self._supported = supported
        self.foreground = EXAM
        self.pids = {EXAM: OWN_PID, DIALOG: OWN_PID, OTHER: OTHER_PID}
        self.topmost: list[tuple[int, bool]] = []
        self.forced: list[int] = []
        self.sent: list[tuple[int, ...]] = []
        self.desktop_default = True
        self.keys_down: set[int] = set()
        self.deliver_probe = True
        self.on_key = self.on_tick = None
        self.hooked = False
        self.installs = self.unhooks = 0
        self.stops: list[int] = []
        self._stop = threading.Event()

    def supported(self):
        return self._supported

    def run_hook_loop(self, on_key, on_tick, tick_ms, ready):
        if self.refuse:
            ready(False, 0)
            return
        self.on_key, self.on_tick = on_key, on_tick
        self._stop.clear()
        self.hooked = True
        self.installs += 1
        try:
            ready(True, 42)
            self._stop.wait(30)
        finally:
            self.hooked = False
            self.unhooks += 1

    def stop_loop(self, thread_id):
        self.stops.append(thread_id)
        self._stop.set()

    def foreground_window(self):
        return self.foreground

    def window_pid(self, hwnd):
        return self.pids.get(hwnd, 0)

    def force_foreground(self, hwnd):
        self.forced.append(hwnd)
        self.foreground = hwnd
        return True

    def set_topmost(self, hwnd, topmost):
        self.topmost.append((hwnd, topmost))
        return True

    def input_desktop_is_default(self):
        return self.desktop_default

    def send_keys(self, chord, extra):
        self.sent.append(chord)
        if chord == (lw.VK_PROBE,) and self.hooked and self.deliver_probe:
            self.on_key(lw.VK_PROBE, True, False, extra)
        return True

    def async_down(self, vk):
        return vk in self.keys_down

    # test helpers (the hook thread's two entry points)
    def press(self, vk, down=True, alt=False, extra=0):
        return self.on_key(vk, down, alt, extra)

    def tick(self):
        if self.on_tick() is False:
            self._stop.set()


def make(api=None, **kwargs):
    api = api or FakeApi()
    clock = Clock()
    reports: list[dict] = []
    lockdown = Lockdown(api, reports.append, clock=clock, own_pid=OWN_PID, **kwargs)
    return lockdown, api, clock, reports


def actions(reports):
    return [r["action"] for r in reports]


def wait_unhooked(lockdown, api):
    thread = lockdown._thread
    if thread is not None:
        thread.join(5)
    assert not api.hooked


# ---------------------------------------------------------------- key filter table

def chord(filter_, *keys, alt=False):
    """Press modifiers, then the last key; returns the decision for the last key."""
    *mods, last = keys
    for vk in mods:
        filter_.decide(vk, True, alt=alt)
    return filter_.decide(last, True, alt=alt)


BLOCKED = [
    ("windows key alone", (lw.VK_LWIN,), False, set(), "windows_key"),
    ("right windows key", (lw.VK_RWIN,), False, set(), "windows_key"),
    ("Win+D", (lw.VK_LWIN, lw.VK_D), False, set(), "show_desktop"),
    ("Win+M", (lw.VK_LWIN, lw.VK_M), False, set(), "show_desktop"),
    ("Win+Tab", (lw.VK_LWIN, TAB), False, set(), "task_view"),
    ("Win+S", (lw.VK_LWIN, lw.VK_S), False, set(), "search"),
    ("Win+Q", (lw.VK_LWIN, lw.VK_Q), False, set(), "search"),
    ("Win+E", (lw.VK_LWIN, E), False, set(), "windows_shortcut"),
    ("Win+Ctrl+Right", (lw.VK_LWIN, lw.VK_RIGHT), False, {lw.VK_CONTROL}, "virtual_desktop"),
    ("Win+Ctrl+D", (lw.VK_LWIN, lw.VK_D), False, {lw.VK_CONTROL}, "virtual_desktop"),
    ("Win+Ctrl+F4", (lw.VK_LWIN, F4), False, {lw.VK_CONTROL}, "virtual_desktop"),
    ("Alt+Tab", (TAB,), True, set(), "alt_tab"),
    ("Alt+Shift+Tab", (TAB,), True, {lw.VK_SHIFT}, "alt_tab"),
    ("Ctrl+Alt+Tab", (TAB,), True, {lw.VK_CONTROL}, "alt_tab"),
    ("Alt+Esc", (ESC,), True, set(), "alt_esc"),
    ("Ctrl+Esc", (ESC,), False, {lw.VK_CONTROL}, "ctrl_esc"),
    ("Ctrl+Shift+Esc", (ESC,), False, {lw.VK_CONTROL, lw.VK_SHIFT}, "task_manager"),
    ("Alt+F4", (F4,), True, set(), "alt_f4"),
    ("Alt+Space", (SPACE,), True, set(), "alt_space"),
    ("PrintScreen", (lw.VK_SNAPSHOT,), False, set(), "print_screen"),
    ("Alt+PrintScreen", (lw.VK_SNAPSHOT,), True, set(), "print_screen"),
    ("launch mail key", (0xB4,), False, set(), "launch_key"),
    ("browser home key", (0xAC,), False, set(), "launch_key"),
    ("launch app 2 (calculator)", (0xB7,), False, set(), "launch_key"),
]


@pytest.mark.parametrize("name,keys,alt,held,reason", BLOCKED, ids=[row[0] for row in BLOCKED])
def test_key_filter_blocks_each_way_out(name, keys, alt, held, reason):
    api = FakeApi()
    api.keys_down = set(held)
    decision = chord(KeyFilter(async_down=api.async_down), *keys, alt=alt)
    assert (decision.action, decision.reason) == (BLOCK, reason)


PASSED = [
    ("a letter", (A,), False, set()),
    ("Tab alone (move between answers)", (TAB,), False, set()),
    ("Shift+Tab", (TAB,), False, {lw.VK_SHIFT}),
    ("Esc alone", (ESC,), False, set()),
    ("F4 alone", (F4,), False, set()),
    ("Space", (SPACE,), False, set()),
    ("Enter", (ENTER,), False, set()),
    ("Ctrl+C", (C,), False, {lw.VK_CONTROL}),
    ("Ctrl+Enter", (ENTER,), False, {lw.VK_CONTROL}),
    ("Alt alone", (lw.VK_LMENU,), False, set()),
    ("Ctrl alone", (lw.VK_LCONTROL,), False, set()),
    ("volume up", (0xAF,), False, set()),
    ("Backspace", (lw.VK_BACK,), False, set()),
]


@pytest.mark.parametrize("name,keys,alt,held", PASSED, ids=[row[0] for row in PASSED])
def test_key_filter_lets_ordinary_typing_through(name, keys, alt, held):
    api = FakeApi()
    api.keys_down = set(held)
    assert chord(KeyFilter(async_down=api.async_down), *keys, alt=alt).action == PASS


def test_alt_f4_is_blocked_only_on_the_exam_window():
    on_exam = KeyFilter(exam_foreground=lambda: True)
    on_dialog = KeyFilter(exam_foreground=lambda: False)
    assert on_exam.decide(F4, True, alt=True).action == BLOCK
    assert on_dialog.decide(F4, True, alt=True).action == PASS


def test_ctrl_alt_del_cannot_be_blocked_so_it_is_reported_and_passed():
    api = FakeApi()
    api.keys_down = {lw.VK_CONTROL}
    decision = KeyFilter(async_down=api.async_down).decide(lw.VK_DELETE, True, alt=True)
    assert (decision.action, decision.reason) == (REPORT, "ctrl_alt_del")


def test_modifiers_are_tracked_without_the_async_state():
    """Ctrl and Shift seen down through the hook count when Windows' key state is not available."""
    key_filter = KeyFilter()
    key_filter.decide(lw.VK_LCONTROL, True)
    key_filter.decide(lw.VK_LSHIFT, True)
    assert key_filter.decide(ESC, True).reason == "task_manager"
    key_filter.decide(ESC, False)
    key_filter.decide(lw.VK_LSHIFT, False)
    key_filter.decide(lw.VK_LCONTROL, False)
    assert key_filter.decide(ESC, True).action == PASS
    key_filter.decide(lw.VK_LMENU, True)
    assert key_filter.decide(TAB, True).reason == "alt_tab"


def test_a_swallowed_key_down_swallows_its_key_up_and_nothing_else_sticks():
    key_filter = KeyFilter()
    assert key_filter.decide(lw.VK_LWIN, True).action == BLOCK
    assert key_filter.decide(lw.VK_LWIN, False) == lw.Decision(BLOCK, "")  # Windows never sees a lone Win up
    # After the Win key is up, letters type normally (Win is not stuck).
    assert key_filter.decide(E, True).action == PASS
    # A key whose down Windows saw (held before the lock engaged) gets its up, so it never sticks.
    assert key_filter.decide(lw.VK_RWIN, False).action == PASS
    assert key_filter.decide(A, False).action == PASS


def test_auto_repeat_of_a_held_blocked_key_counts_once():
    key_filter = KeyFilter()
    assert key_filter.decide(lw.VK_LWIN, True).reason == "windows_key"
    for _ in range(5):
        repeat = key_filter.decide(lw.VK_LWIN, True)
        assert (repeat.action, repeat.reason) == (BLOCK, "")


def test_the_apps_own_injected_input_passes():
    key_filter = KeyFilter()
    assert key_filter.decide(lw.VK_LWIN, True, extra=lw.OWN_INPUT).action == PASS
    assert not key_filter.win  # an injected Win press never counts as held


@pytest.mark.parametrize("tool,keys,ctrl", [("narrator", (lw.VK_LWIN, ENTER), True),
                                            ("on_screen_keyboard", (lw.VK_LWIN, lw.VK_O), True),
                                            ("magnifier", (lw.VK_LWIN, lw.VK_OEM_PLUS), False),
                                            ("magnifier", (lw.VK_LWIN, lw.VK_ESCAPE), False)])
def test_allowed_assistive_technology_shortcuts_are_replayed(tool, keys, ctrl):
    api = FakeApi()
    api.keys_down = {lw.VK_CONTROL} if ctrl else set()
    allowed = chord(KeyFilter([tool], async_down=api.async_down), *keys)
    assert (allowed.action, allowed.reason, allowed.chord) == (REPLAY, tool, keys)
    # Not allowed by the policy: an ordinary blocked Win shortcut.
    refused = chord(KeyFilter([], async_down=api.async_down), *keys)
    assert refused.action == BLOCK


# ---------------------------------------------------------------- when the lock is wanted

@pytest.mark.parametrize("change,reason", [
    (dict(lifecycle="PAUSED"), "paused"),
    (dict(lifecycle="ENDED"), "ended"),
    (dict(ended=True), "ended"),
    (dict(lifecycle="BLOCKED"), "blocked"),  # kicked
    (dict(lifecycle="READY"), "not_in_exam"),
    (dict(lifecycle="PRECHECK"), "not_in_exam"),
    (dict(lifecycle=None), "not_in_exam"),
    (dict(policy=False), "policy_off"),
    (dict(cancelled=True), "app_exit"),
    (dict(shown=False), "window_hidden"),
    (dict(connected=False, offline_for=lw.OFFLINE_GRACE_S + 0.1), "offline"),
])
def test_lockdown_wanted_only_while_the_exam_runs(change, reason):
    base = dict(policy=True, lifecycle="IN_EXAM", connected=True, offline_for=0.0, shown=True, ended=False, cancelled=False)
    assert lockdown_wanted(**base) == (True, "")
    assert lockdown_wanted(**{**base, **change}) == (False, reason)


def test_a_short_disconnect_within_the_grace_keeps_the_lock():
    assert lockdown_wanted(policy=True, lifecycle="IN_EXAM", connected=False, offline_for=lw.OFFLINE_GRACE_S - 1,
                           shown=True, ended=False, cancelled=False) == (True, "")


# ---------------------------------------------------------------- engage and release

def test_engage_installs_the_hook_raises_the_window_and_release_undoes_it():
    lockdown, api, clock, reports = make()
    lockdown.update(True, EXAM)
    assert lockdown.engaged and api.hooked and api.installs == 1
    assert (EXAM, True) in api.topmost and api.forced == [EXAM]
    assert actions(reports) == ["engaged"]
    assert api.press(lw.VK_LWIN) is True and api.press(lw.VK_LWIN, down=False) is True
    assert api.press(A) is False
    lockdown.update(False, None, reason="paused")
    wait_unhooked(lockdown, api)
    assert not lockdown.engaged and api.unhooks == 1
    assert api.topmost[-1] == (EXAM, False)
    assert reports[-1] == {"action": "released", "reason": "paused"}
    assert "blocked" in actions(reports)  # the attempt before the pause is journaled with the release


def test_every_lifecycle_transition_releases_and_resuming_engages_again():
    lockdown, api, clock, reports = make()
    for reason in ("paused", "ended", "blocked", "offline", "app_exit", "window_hidden", "policy_off"):
        lockdown.update(True, EXAM)
        assert lockdown.engaged
        lockdown.update(False, EXAM, reason=reason)
        wait_unhooked(lockdown, api)
        assert reports[-1] == {"action": "released", "reason": reason}
    assert api.installs == api.unhooks == 7


def test_update_while_engaged_does_not_reinstall_and_release_is_idempotent():
    lockdown, api, clock, reports = make()
    for _ in range(5):
        lockdown.update(True, EXAM)
    assert api.installs == 1
    lockdown.release("app_exit")
    lockdown.release("app_exit")
    wait_unhooked(lockdown, api)
    assert actions(reports).count("released") == 1


def test_release_from_another_thread_unhooks():
    lockdown, api, clock, reports = make()
    lockdown.update(True, EXAM)
    worker = threading.Thread(target=lockdown.release, args=("app_exit",))
    worker.start()
    worker.join(5)
    wait_unhooked(lockdown, api)
    assert reports[-1] == {"action": "released", "reason": "app_exit"}


def test_a_new_native_window_moves_the_lock():
    lockdown, api, clock, reports = make()
    lockdown.update(True, EXAM)
    lockdown.update(True, 5555)
    assert lockdown.engaged and lockdown.hwnd == 5555 and api.installs == 2


def test_a_refused_hook_is_reported_once_keeps_detection_and_retries_later():
    api = FakeApi(refuse=True)
    lockdown, api, clock, reports = make(api)
    lockdown.update(True, EXAM)
    lockdown.update(True, EXAM)
    assert lockdown.state == lw.UNAVAILABLE
    assert reports == [{"action": "unavailable", "reason": "hook_refused"}]
    assert api.topmost == [] and api.forced == []  # nothing else changes: the old detection decides
    api.refuse = False
    clock.now += lw.RETRY_S - 1
    lockdown.update(True, EXAM)
    assert not lockdown.engaged
    clock.now += 2
    lockdown.update(True, EXAM)
    assert lockdown.engaged and actions(reports) == ["unavailable", "engaged"]


def test_unsupported_platform_reports_unavailable_once_per_exam_period():
    lockdown, api, clock, reports = make(FakeApi(supported=False))
    for _ in range(3):
        lockdown.update(True, EXAM)
    assert reports == [{"action": "unavailable", "reason": "unsupported_platform"}]
    lockdown.update(False, None, reason="paused")
    lockdown.update(True, EXAM)
    assert actions(reports) == ["unavailable", "unavailable"]


def test_an_exception_installing_the_hook_is_an_unavailable_lock():
    api = FakeApi()
    def broken(*_):
        raise OSError("no hook")
    api.run_hook_loop = broken
    lockdown, api, clock, reports = make(api)
    lockdown.update(True, EXAM)
    assert lockdown.state == lw.UNAVAILABLE and reports == [{"action": "unavailable", "reason": "hook_refused"}]


def test_a_hook_thread_that_fails_mid_exam_is_reported_unavailable_and_retried_later():
    api = FakeApi()
    crash = threading.Event()
    def failing(on_key, on_tick, tick_ms, ready):
        api.on_key, api.on_tick, api.hooked = on_key, on_tick, True
        ready(True, 7)
        crash.wait(5)
        api.hooked = False
        raise OSError("message loop failed")
    api.run_hook_loop = failing
    lockdown, api, clock, reports = make(api)
    lockdown.update(True, EXAM)
    assert lockdown.engaged
    crash.set()
    lockdown._thread.join(5)
    lockdown.update(True, EXAM)
    assert {"action": "released", "reason": "hook_failed"} in reports
    assert reports[-1] == {"action": "unavailable", "reason": "hook_failed"}
    assert lockdown.state == lw.UNAVAILABLE
    lockdown.update(True, EXAM)
    assert actions(reports).count("engaged") == 1  # not before RETRY_S


# ---------------------------------------------------------------- never trapped

def test_a_hung_gui_thread_releases_the_lock_by_itself():
    lockdown, api, clock, reports = make()
    lockdown.update(True, EXAM)
    clock.now += lw.HUNG_RELEASE_S - 0.5
    api.tick()
    assert api.hooked
    clock.now += 1.0  # no heartbeat for longer than HUNG_RELEASE_S
    api.tick()
    lockdown._thread.join(5)
    assert not api.hooked and api.topmost[-1] == (EXAM, False)
    # The GUI answers again: the release is journaled, then the lock engages again.
    lockdown.update(True, EXAM)
    assert {"action": "released", "reason": "not_responding"} in reports
    assert lockdown.engaged and api.installs == 2


def test_a_hook_windows_removed_is_noticed_by_the_probe():
    lockdown, api, clock, reports = make()
    lockdown.update(True, EXAM)
    api.deliver_probe = False
    clock.now += lw.PROBE_EVERY_S
    lockdown._heartbeat = clock.now
    api.tick()  # probe sent, never seen
    assert api.sent[-1] == (lw.VK_PROBE,)
    clock.now += lw.PROBE_LOST_S + 0.1
    lockdown._heartbeat = clock.now
    api.tick()
    lockdown._thread.join(5)
    assert not api.hooked
    lockdown.update(False, None)
    assert {"action": "unavailable", "reason": "hook_removed"} in reports
    assert {"action": "released", "reason": "hook_removed"} in reports


def test_a_delivered_probe_keeps_the_hook():
    lockdown, api, clock, reports = make()
    lockdown.update(True, EXAM)
    for _ in range(5):
        clock.now += lw.PROBE_EVERY_S
        lockdown._heartbeat = clock.now
        api.tick()
    assert api.hooked and api.sent.count((lw.VK_PROBE,)) == 5
    assert api.press(lw.VK_PROBE, extra=lw.OWN_INPUT) is True  # the probe never reaches a window


def test_a_probe_while_another_window_or_the_secure_desktop_has_input_is_not_judged():
    lockdown, api, clock, reports = make()
    lockdown.update(True, EXAM)
    api.deliver_probe = False
    clock.now += lw.PROBE_EVERY_S
    lockdown._heartbeat = clock.now
    api.tick()
    api.desktop_default = False  # Ctrl+Alt+Del screen for a while
    for _ in range(10):
        clock.now += 1
        lockdown._heartbeat = clock.now
        api.tick()
    assert api.hooked


# ---------------------------------------------------------------- reports

def test_blocked_attempts_are_grouped_into_one_report():
    lockdown, api, clock, reports = make()
    lockdown.update(True, EXAM)
    api.press(lw.VK_LWIN); api.press(lw.VK_LWIN, down=False)
    api.press(lw.VK_LMENU); api.press(TAB, alt=True); api.press(TAB, down=False, alt=True)
    api.press(TAB, alt=True); api.press(TAB, down=False, alt=True)
    clock.now += lw.REPORT_EVERY_S
    lockdown.update(True, EXAM)
    assert reports[-1] == {"action": "blocked", "attempts": 3, "keys": ["alt_tab", "windows_key"]}
    # Nothing new: nothing journaled.
    clock.now += lw.REPORT_EVERY_S
    lockdown.update(True, EXAM)
    assert actions(reports) == ["engaged", "blocked"]


def test_another_app_in_front_is_pushed_back_and_reported():
    lockdown, api, clock, reports = make()
    lockdown.update(True, EXAM)
    api.forced.clear()
    api.foreground = OTHER
    api.tick()
    assert api.forced == [EXAM] and api.foreground == EXAM
    clock.now += lw.REPORT_EVERY_S
    lockdown.update(True, EXAM)
    assert {"action": "returned", "count": 1} in reports


def test_the_apps_own_dialog_in_front_is_left_alone():
    lockdown, api, clock, reports = make()
    lockdown.update(True, EXAM)
    api.forced.clear()
    api.foreground = DIALOG  # an invigilator warning or the microphone question
    api.tick()
    assert api.forced == []


def test_no_foreground_window_is_a_switch_in_progress_not_a_leave():
    lockdown, api, clock, reports = make()
    lockdown.update(True, EXAM)
    api.foreground = 0
    api.tick()
    clock.now += lw.REPORT_EVERY_S
    lockdown.update(True, EXAM)
    assert "returned" not in actions(reports)


def test_ctrl_alt_del_and_the_secure_desktop_are_reported():
    lockdown, api, clock, reports = make()
    lockdown.update(True, EXAM)
    api.keys_down = {lw.VK_CONTROL}
    assert api.press(lw.VK_DELETE, alt=True) is False  # passed: Windows handles it anyway
    api.desktop_default = False
    api.tick()
    api.tick()
    clock.now += lw.REPORT_EVERY_S
    lockdown.update(True, EXAM)
    assert {"action": "secure_desktop", "count": 1, "ctrl_alt_del": 1} in reports
    assert api.forced == [EXAM]  # only at engage: never forced while the secure desktop has the input


def test_narrator_shortcut_is_replayed_to_windows_on_the_hook_thread():
    lockdown, api, clock, reports = make()
    lockdown.update(True, EXAM, assistive=["narrator"])
    api.keys_down = {lw.VK_CONTROL}
    assert api.press(lw.VK_LWIN) is True
    assert api.press(ENTER) is True
    assert api.sent == []  # never from inside the hook procedure
    api.tick()
    assert api.sent == [(lw.VK_LWIN, ENTER)]
    clock.now += lw.REPORT_EVERY_S
    lockdown.update(True, EXAM, assistive=["narrator"])
    assert {"action": "assistive", "tools": ["narrator"]} in reports
    assert reports[0] == {"action": "engaged", "assistive": ["narrator"]}


def test_log_only_mode_swallows_nothing_and_moves_no_window():
    lockdown, api, clock, reports = make(log_only=True)
    lockdown.update(True, EXAM)
    assert api.press(lw.VK_LWIN) is False and api.press(lw.VK_LWIN, down=False) is False
    assert api.press(TAB, alt=True) is False
    api.foreground = OTHER
    api.tick()
    assert api.topmost == [] and api.forced == []
    lockdown.release("smoke_test_done")
    wait_unhooked(lockdown, api)
    assert {"action": "would_block", "attempts": 2, "keys": ["alt_tab", "windows_key"]} in reports


def test_a_failing_report_never_breaks_release():
    api = FakeApi()
    def broken(_event):
        raise RuntimeError("journal full")
    lockdown = Lockdown(api, lambda e: None, clock=Clock(), own_pid=OWN_PID)
    lockdown.update(True, EXAM)
    lockdown.report = broken
    lockdown.release("app_exit")
    wait_unhooked(lockdown, api)
    assert not lockdown.engaged


# ---------------------------------------------------------------- the desktop app's use

class FakeWal:
    def __init__(self):
        self.rows = []

    def append(self, kind, payload, priority="normal"):
        self.rows.append((kind, payload, priority))
        return len(self.rows)


class FakeWindow:
    def __init__(self):
        self.view = object()
        self.visible = True
        self.exam_ended = False
        self.cancel = threading.Event()
        self.wal = FakeWal()
        self.supervisor = types.SimpleNamespace(desired_lifecycle_state=types.SimpleNamespace(value="IN_EXAM"))
        self.agent = types.SimpleNamespace(connected=True, lockdown_enabled=True, lockdown_assistive=("narrator",),
                                           runtime=types.SimpleNamespace(wal=self.wal, supervisor=self.supervisor))

    def isVisible(self):
        return self.visible

    def isMinimized(self):
        return False

    def winId(self):
        return EXAM


def desktop():
    window = FakeWindow()
    clock = Clock()
    api = FakeApi()
    session = DesktopLockdown(window, api, clock=clock)
    session.lockdown.own_pid = OWN_PID
    return session, window, api, clock


def test_desktop_lockdown_follows_the_exam_and_journals_lockdown_events():
    session, window, api, clock = desktop()
    session.sync()
    assert session.engaged and session.lockdown._filter.assistive == {"narrator"}
    kind, payload, priority = window.wal.rows[0]
    assert kind == "LOCKDOWN" and priority == "high"
    assert payload["event_type"] == "LOCKDOWN" and payload["capability"] == "workspace" and payload["action"] == "engaged"
    window.supervisor.desired_lifecycle_state = types.SimpleNamespace(value="PAUSED")
    session.sync()
    wait_unhooked(session.lockdown, api)
    assert window.wal.rows[-1][1]["action"] == "released" and window.wal.rows[-1][1]["reason"] == "paused"
    window.supervisor.desired_lifecycle_state = types.SimpleNamespace(value="IN_EXAM")
    session.sync()
    assert session.engaged


def test_desktop_lockdown_releases_after_the_offline_grace_only():
    session, window, api, clock = desktop()
    session.sync()
    window.agent.connected = False
    session.sync()
    clock.now += lw.OFFLINE_GRACE_S - 1
    session.sync()
    assert session.engaged
    clock.now += 2
    session.sync()
    wait_unhooked(session.lockdown, api)
    assert session.last_reason == "offline"
    window.agent.connected = True
    session.sync()
    assert session.engaged


def test_desktop_lockdown_is_off_without_the_policy_or_an_agent():
    session, window, api, clock = desktop()
    window.agent.lockdown_enabled = False
    session.sync()
    assert not session.engaged and api.installs == 0
    window.agent = None
    session.sync()
    assert not session.engaged and session.last_reason == "policy_off"


def test_a_broken_window_state_releases_instead_of_trapping():
    session, window, api, clock = desktop()
    session.sync()
    window.winId = None  # anything that raises while reading the state
    window.isVisible = lambda: (_ for _ in ()).throw(RuntimeError("gone"))
    session.sync()
    wait_unhooked(session.lockdown, api)
    assert not session.engaged


def test_exit_hooks_release_every_live_lock():
    session, window, api, clock = desktop()
    session.sync()
    lw.release_all()
    wait_unhooked(session.lockdown, api)
    assert window.wal.rows[-1][1] == {**window.wal.rows[-1][1], "action": "released", "reason": "app_exit"}
    assert lw._HOOKS_INSTALLED


def test_platform_api_is_never_real_off_windows_or_on_the_offscreen_platform(monkeypatch):
    assert isinstance(lw.platform_api("offscreen"), lw.UnsupportedApi)
    monkeypatch.setenv("PHONE_PROCTOR_LOCKDOWN", "off")
    assert isinstance(lw.platform_api("windows"), lw.UnsupportedApi)
    monkeypatch.delenv("PHONE_PROCTOR_LOCKDOWN")
    monkeypatch.setattr(lw.sys, "platform", "darwin")
    assert isinstance(lw.platform_api("cocoa"), lw.UnsupportedApi)


def test_candidate_copy_says_what_is_locked_and_how_it_is_released():
    assert "Alt+Tab" in lw.CONNECT_NOTICE and "Windows key" in lw.CONNECT_NOTICE
    assert "paused or ends" in lw.CONNECT_NOTICE and "reported" in lw.CONNECT_NOTICE
    assert "pauses or ends" in lw.EXAM_NOTICE


# ---------------------------------------------------------------- the real window (offscreen Qt)

@pytest.fixture(scope="module")
def qt_window_module():
    import os
    import subprocess
    import sys
    environment = {**os.environ, "QT_QPA_PLATFORM": "offscreen"}
    probe = subprocess.run([sys.executable, "-c",
        "from PySide6.QtWidgets import QApplication; from PySide6.QtWebEngineCore import QWebEnginePage; "
        "app = QApplication([]); print('offscreen-ready')"], env=environment, capture_output=True, text=True, timeout=20)
    if probe.returncode or "offscreen-ready" not in probe.stdout:
        pytest.skip("Offscreen PySide6/Qt is unavailable in this Python runtime")
    os.environ["QT_QPA_PLATFORM"] = "offscreen"
    from agent import desktop_client
    application = desktop_client.QApplication.instance() or desktop_client.QApplication([])
    yield desktop_client, application


def test_the_desktop_window_engages_with_the_exam_and_releases_on_close(qt_window_module, monkeypatch):
    import argparse
    desktop_client, application = qt_window_module

    class Settings:
        def __init__(self, *_): pass
        def value(self, *_): return None
        def setValue(self, *_): pass
    monkeypatch.setattr(desktop_client, "QSettings", Settings)
    window = desktop_client.DesktopWindow(argparse.Namespace(api="http://localhost", development=True, cert_dir=None))
    try:
        # Offscreen (tests): never the real Win32 API.
        assert isinstance(window.lockdown.lockdown.api, lw.UnsupportedApi)
        labels = [label.text() for label in window.findChildren(desktop_client.QLabel)]
        assert lw.CONNECT_NOTICE in labels
        api = FakeApi()
        window.lockdown = DesktopLockdown(window, api)
        fake = FakeWindow()
        window.agent = fake.agent
        window.view = object()
        window.show()
        application.processEvents()
        window.sync_lockdown()
        assert window.lockdown.engaged and window.isFullScreen()
        fake.supervisor.desired_lifecycle_state = types.SimpleNamespace(value="ENDED")
        window.sync_lockdown()
        wait_unhooked(window.lockdown.lockdown, api)
        assert not window.lockdown.engaged
        fake.supervisor.desired_lifecycle_state = types.SimpleNamespace(value="IN_EXAM")
        window.sync_lockdown()
        assert window.lockdown.engaged
        window.close()
        application.processEvents()
        wait_unhooked(window.lockdown.lockdown, api)
        assert fake.wal.rows[-1][1]["action"] == "released" and fake.wal.rows[-1][1]["reason"] == "app_exit"
    finally:
        window.agent = None
        window.lockdown.release("app_exit")
        window.deleteLater()
        application.processEvents()
