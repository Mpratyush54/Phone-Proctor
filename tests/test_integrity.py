"""Integrity signals are bounded, fallible observations, never exam gates."""
import asyncio
import ctypes
import json
import sys
import threading
from types import SimpleNamespace

import pytest

from agent import integrity
from agent.remote import RemoteAgent, wire_event
from agent.supervisor import LifecycleState
from agent.wal import EventWal


@pytest.mark.parametrize("names,expected", [
    (["AnyDesk.exe", "TeamViewer_Service.exe", "remoting_host.exe", "notepad.exe"],
     ["anydesk.exe", "remoting_host.exe", "teamviewer_service.exe"]),
    (["rustdesk.exe", "parsecd.exe", "tvnserver.exe", "winvnc.exe", "ZohoAssist.exe"],
     ["parsecd.exe", "rustdesk.exe", "tvnserver.exe", "winvnc.exe", "zohoassist.exe"]),
    (["explorer.exe", "chrome.exe"], []),
])
def test_remote_tool_matching(names, expected):
    assert integrity.match_remote_tools(names) == expected


@pytest.mark.parametrize("manufacturer,product,expected", [
    ("VMware, Inc.", "VMware Virtual Platform", True),
    ("Oracle", "VirtualBox", True), ("QEMU", "Standard PC", True),
    ("Linux", "KVM", True), ("Xen", "HVM domU", True),
    ("Parallels", "ARM Virtual Machine", True),
    ("Microsoft Corporation", "Virtual Machine", True),
    ("Microsoft Corporation", "Surface Laptop", False), ("Dell", "Latitude", False),
])
def test_hypervisor_heuristic(manufacturer, product, expected):
    assert integrity.hypervisor_hint(manufacturer, product) is expected


def test_process_list_is_injected(monkeypatch):
    monkeypatch.setattr(integrity, "process_names", lambda: ["AnyDesk.exe", "python.exe"])
    assert integrity.remote_tools() == ["anydesk.exe"]


def test_optional_psutil_and_native_fallback(monkeypatch):
    monkeypatch.setattr(integrity, "_windows", lambda: None)
    monkeypatch.setitem(sys.modules, "psutil", SimpleNamespace(
        process_iter=lambda fields: [SimpleNamespace(info={"name": "AnyDesk.exe"}), SimpleNamespace(info={"name": None})]))
    assert integrity.process_names() == ["AnyDesk.exe"]
    monkeypatch.setitem(sys.modules, "psutil", None)
    monkeypatch.setattr(integrity, "windows_processes", lambda: {42: "rustdesk.exe"})
    assert integrity.process_names() == ["rustdesk.exe"]


def test_monitor_enumeration_counts_cloned_outputs(monkeypatch):
    def monitors(_hdc, _rect, callback, _data):
        callback(None, None, None, 0)
        return True

    def devices(parent, index, pointer, _flags):
        if (parent is None and index > 0) or (parent is not None and index > 1):
            return False
        pointer._obj.DeviceName = "DISPLAY1"
        pointer._obj.StateFlags = 1
        return True

    monkeypatch.setattr(integrity, "_user32", lambda: SimpleNamespace(
        EnumDisplayMonitors=monitors, EnumDisplayDevicesW=devices))
    # ctypes callbacks need no Windows runtime when native entry points are fake.
    monkeypatch.setattr(ctypes, "WINFUNCTYPE", ctypes.CFUNCTYPE, raising=False)
    assert integrity.windows_monitor_count() == 2


def test_monitor_qt_fallback_and_remote_session(monkeypatch):
    def failed():
        raise OSError("unavailable")
    monkeypatch.setattr(integrity, "windows_monitor_count", failed)
    monkeypatch.setattr(integrity, "qt_monitor_count", lambda: 3)
    assert integrity.monitor_count() == 3
    calls = []
    monkeypatch.setattr(integrity, "_user32", lambda: SimpleNamespace(
        GetSystemMetrics=lambda metric: calls.append(metric) or 1))
    assert integrity.remote_session() is True
    assert calls == [0x1000]


class RegistryKey:
    def __init__(self, path):
        self.path = path
    def __enter__(self): return self
    def __exit__(self, *_): pass


class Registry:
    HKEY_LOCAL_MACHINE = "HKLM"
    def OpenKey(self, root, path):
        if path.startswith("SOFTWARE"):
            raise FileNotFoundError(path)
        return RegistryKey(path)
    def QueryValueEx(self, key, name):
        if name == "SystemManufacturer": return ("Microsoft Corporation", 1)
        if name == "SystemProductName": return ("Virtual Machine", 1)
        if name == "FriendlyName": return ("OBS Virtual Camera", 1)
        raise FileNotFoundError(name)
    def EnumKey(self, key, index):
        if index == 0: return "0000"
        error = OSError("end")
        error.winerror = 259
        raise error


def test_registry_hypervisor_and_camera_enumeration(monkeypatch):
    monkeypatch.setattr(integrity, "_registry", Registry)
    assert integrity.hypervisor() is True
    assert integrity.virtual_cameras() == ["OBS Virtual Camera"]
    assert integrity.match_virtual_cameras(["Integrated Camera", "ManyCam", "Camo Camera", "iVCam"]) == ["Camo Camera", "ManyCam", "iVCam"]


def test_registry_access_denied_is_unknown(monkeypatch):
    registry = Registry()
    def denied(*_): raise PermissionError("denied")
    registry.OpenKey = denied
    monkeypatch.setattr(integrity, "_registry", lambda: registry)
    result = integrity.IntegrityProbe().snapshot()
    assert result["virtual_cameras"] == result["hypervisor"] == "unknown"
    assert "virtual_cameras: PermissionError" in result["errors"]


def test_capture_affinity_ignores_own_and_hidden_windows(monkeypatch):
    def enumerate_windows(callback, _):
        for hwnd in range(1, 5): callback(hwnd, 0)
        return True
    def pid(hwnd, pointer):
        pointer._obj.value = 100 if hwnd == 1 else 200
        return 1
    def affinity(hwnd, pointer):
        pointer._obj.value = 0x11 if hwnd == 2 else 1
        return True
    titles_read = []

    def title(hwnd, buffer, size):
        titles_read.append(hwnd)
        buffer.value = "Chat with Dr. Priya Sharma"
        return 26
    monkeypatch.setattr(ctypes, "WINFUNCTYPE", ctypes.CFUNCTYPE, raising=False)
    monkeypatch.setattr(integrity.os, "getpid", lambda: 100)
    monkeypatch.setattr(integrity, "process_table", lambda: {
        100: _proc(100, "python.exe", 1), 200: _proc(200, "other.exe", 1)})
    monkeypatch.setattr(integrity, "_user32", lambda: SimpleNamespace(
        EnumWindows=enumerate_windows, IsWindowVisible=lambda hwnd: hwnd != 4,
        GetWindowThreadProcessId=pid, GetWindowDisplayAffinity=affinity, GetWindowTextW=title))
    # App names only (#123): window titles are never read, so they can never be sent.
    assert integrity.capture_excluded_windows() == [
        {"process": "other.exe", "affinity": 1},
        {"process": "other.exe", "affinity": 0x11}]
    assert titles_read == []


def _proc(pid, name, ppid, exe=None, created=None):
    return {"pid": pid, "name": name, "ppid": ppid, "exe": exe, "created": created}


APP_DIR = r"C:\Program Files\Phone-Proctor"
APP_EXE = APP_DIR + r"\Phone-Proctor.exe"


def _windows_by_pid(monkeypatch, owners, table, executable=APP_EXE, frozen=True):
    """One capture-excluded window per owner pid; `table` is the process table (process_table)."""
    def enumerate_windows(callback, _):
        for hwnd in range(1, len(owners) + 1): callback(hwnd, 0)
        return True
    def pid(hwnd, pointer):
        pointer._obj.value = owners[hwnd - 1]
        return 1
    def affinity(hwnd, pointer):
        pointer._obj.value = 0x11
        return True
    def title(hwnd, buffer, size):
        buffer.value = f"window {hwnd}"
        return 8
    monkeypatch.setattr(ctypes, "WINFUNCTYPE", ctypes.CFUNCTYPE, raising=False)
    monkeypatch.setattr(integrity.os, "getpid", lambda: 100)
    monkeypatch.setattr(integrity.sys, "executable", executable)
    monkeypatch.setattr(integrity.sys, "frozen", frozen, raising=False)
    monkeypatch.setattr(integrity, "process_table", lambda: table)
    monkeypatch.setattr(integrity, "_user32", lambda: SimpleNamespace(
        EnumWindows=enumerate_windows, IsWindowVisible=lambda hwnd: True,
        GetWindowThreadProcessId=pid, GetWindowDisplayAffinity=affinity, GetWindowTextW=title))
    return integrity.capture_excluded_windows()


#: The own-tree checks compare Windows install paths with os.path (ntpath on Windows). Capture exclusion
#: is a Windows-only feature; on POSIX os.path cannot split these C:\ fixture paths, so the tests that
#: depend on the install directory only run on Windows.
windows_paths = pytest.mark.skipif(sys.platform != "win32", reason="Windows path semantics (capture exclusion is Windows-only)")


@windows_paths
def test_capture_exclusion_leaves_out_only_the_agent_and_its_own_children(monkeypatch):
    """#124: the agent's own process tree (its Qt WebEngine helpers) is left out by PID and parent chain,
    never by name. An overlay renamed to the exam app is reported and flagged as impersonation."""
    table = {
        100: _proc(100, "Phone-Proctor.exe", 4, APP_EXE, 10.0),
        101: _proc(101, "QtWebEngineProcess.exe", 100, APP_DIR + r"\QtWebEngineProcess.exe", 11.0),
        102: _proc(102, "QtWebEngineProcess.exe", 101, APP_DIR + r"\QtWebEngineProcess.exe", 12.0),  # grandchild
        300: _proc(300, "Phone-Proctor.exe", 4, r"C:\Users\c\Downloads\Phone-Proctor.exe", 20.0),  # renamed overlay
        301: _proc(301, "QtWebEngineProcess.exe", 4, r"C:\Temp\QtWebEngineProcess.exe", 21.0),
        302: _proc(302, "cheat-overlay.exe", 4, r"C:\Temp\cheat-overlay.exe", 22.0),
    }
    found = _windows_by_pid(monkeypatch, [100, 101, 102, 300, 301, 302], table)
    assert [(row["process"], row.get("impersonation")) for row in found] == [
        ("Phone-Proctor.exe", True), ("QtWebEngineProcess.exe", True), ("cheat-overlay.exe", None)]


def test_capture_exclusion_child_outside_the_install_dir_is_reported(monkeypatch):
    """A child of the agent running an executable from elsewhere is not one of its helpers."""
    table = {
        100: _proc(100, "Phone-Proctor.exe", 4, APP_EXE, 10.0),
        101: _proc(101, "overlay.exe", 100, r"C:\Temp\overlay.exe", 11.0),
    }
    assert [row["process"] for row in _windows_by_pid(monkeypatch, [101], table)] == ["overlay.exe"]


def test_capture_exclusion_parent_chain_rejects_a_reused_parent_pid(monkeypatch):
    """A process whose recorded parent PID is the agent's, but which is older than the agent, is not
    its child (the PID was reused): reported."""
    table = {
        100: _proc(100, "Phone-Proctor.exe", 4, APP_EXE, 50.0),
        101: _proc(101, "QtWebEngineProcess.exe", 100, APP_DIR + r"\QtWebEngineProcess.exe", 40.0),
    }
    found = _windows_by_pid(monkeypatch, [101], table)
    assert [(row["process"], row.get("impersonation")) for row in found] == [("QtWebEngineProcess.exe", True)]


def test_capture_exclusion_rows_without_paths_fail_closed(monkeypatch):
    """#130: when a row's image path and start time are unknown, the parent PID alone (cheap to spoof)
    no longer proves it is the agent's: the child is reported. The agent's own PID is always left out."""
    table = {100: _proc(100, "python.exe", 4), 101: _proc(101, "QtWebEngineProcess.exe", 100),
             200: _proc(200, "python.exe", 4), 201: _proc(201, "phone-proctor.exe", 4)}
    found = _windows_by_pid(monkeypatch, [100, 101, 200, 201], table, executable=r"C:\Python\python.exe", frozen=False)
    # Unfrozen (development): python.exe is not the exam app's name; another python.exe is just another app.
    assert [(row["process"], row.get("impersonation")) for row in found] == [
        ("QtWebEngineProcess.exe", True), ("phone-proctor.exe", True), ("python.exe", None)]


def test_process_table_from_psutil_and_native_fallback(monkeypatch):
    rows = [SimpleNamespace(info={"pid": 7, "name": "a.exe", "ppid": 1, "exe": r"C:\a.exe", "create_time": 3.0}),
            SimpleNamespace(info={"pid": 8, "name": None, "ppid": 7, "exe": None, "create_time": None})]
    monkeypatch.setitem(sys.modules, "psutil", SimpleNamespace(process_iter=lambda fields: rows))
    monkeypatch.setattr(integrity, "_windows", lambda: None)
    monkeypatch.setattr(integrity, "process_details", lambda pid: (None, None))
    table = integrity.process_table()
    assert table[7] == {"pid": 7, "name": "a.exe", "ppid": 1, "exe": r"C:\a.exe", "created": 3.0}
    assert table[8]["name"] == "unknown" and table[8]["ppid"] == 7
    monkeypatch.setitem(sys.modules, "psutil", None)
    monkeypatch.setattr(integrity, "windows_process_entries", lambda: [(9, 1, "b.exe")])
    assert integrity.process_table() == {9: {"pid": 9, "name": "b.exe", "ppid": 1, "exe": None, "created": None,
                                             "native": True}}


def test_native_process_handles_close_on_failure(monkeypatch):
    closed = []
    monkeypatch.setattr(integrity, "_kernel32", lambda: SimpleNamespace(
        CreateToolhelp32Snapshot=lambda *_: 123,
        Process32FirstW=lambda *_: False, CloseHandle=closed.append))
    with pytest.raises(OSError): integrity.windows_processes()
    assert closed == [123]


def test_window_affinity_query_failure_is_unknown(monkeypatch):
    def enumerate_windows(callback, _):
        callback(42, 0)
        return True
    def pid(hwnd, pointer):
        pointer._obj.value = 200
        return 1
    monkeypatch.setattr(ctypes, "WINFUNCTYPE", ctypes.CFUNCTYPE, raising=False)
    monkeypatch.setattr(integrity, "process_table", lambda: {})
    monkeypatch.setattr(integrity.os, "getpid", lambda: 100)
    monkeypatch.setattr(integrity, "_user32", lambda: SimpleNamespace(
        EnumWindows=enumerate_windows, IsWindowVisible=lambda _: True,
        GetWindowThreadProcessId=pid, GetWindowDisplayAffinity=lambda *_: False))
    result = integrity.IntegrityProbe().snapshot()
    assert result["capture_excluded_windows"] == "unknown"
    assert "capture_excluded_windows: OSError" in result["errors"]


def test_every_probe_failure_is_isolated(monkeypatch):
    def failed(): raise RuntimeError("private machine details")
    for field in integrity.FIELDS: monkeypatch.setattr(integrity, field, failed)
    result = integrity.IntegrityProbe().snapshot()
    assert all(result[field] == "unknown" for field in integrity.FIELDS)
    assert result["errors"] == [f"{field}: RuntimeError" for field in integrity.FIELDS]


def test_non_windows_degrades_gracefully(monkeypatch):
    monkeypatch.setattr(integrity.sys, "platform", "linux")
    def no_qt(): raise OSError("no application")
    monkeypatch.setattr(integrity, "qt_monitor_count", no_qt)
    result = integrity.IntegrityProbe().snapshot()
    assert all(result[field] == "unknown" for field in integrity.FIELDS)
    assert len(result["errors"]) == 6


def test_snapshot_payload_fits_gateway_cap_with_unicode(monkeypatch):
    names = integrity.bounded_names([f"{index:02d}" + "\U0001f600" * 150 for index in range(100)])
    assert len(names) == 20 and max(map(len, names)) == 120
    for field in integrity.FIELDS: monkeypatch.setattr(integrity, field, lambda: False)
    monkeypatch.setattr(integrity, "remote_tools", lambda: names.copy())
    monkeypatch.setattr(integrity, "virtual_cameras", lambda: names.copy())
    monkeypatch.setattr(integrity, "capture_excluded_windows", lambda: [
        {"process": name, "affinity": 17} for name in names])
    hints = integrity.IntegrityProbe().snapshot()
    payload = {"event_type": "INTEGRITY_HINT", "capability": "workspace", "hints": hints, "changed": list(hints)}
    event = wire_event({"payload_json": json.dumps(payload), "event_type": "INTEGRITY_HINT",
                        "seq_no": 1, "batch_id": "batch"})
    assert event["payload"] == payload
    assert len(json.dumps(payload, ensure_ascii=False).encode()) < 13_000
    assert len(json.dumps(payload).encode()) < 13_000
    assert integrity.bounded_text("broken\ud800title") == "broken?title"


def make_agent(tmp_path, probe, consent=True):
    runtime = SimpleNamespace(
        wal=EventWal(tmp_path / "wal.sqlite"), shell=SimpleNamespace(), gateway="ws://localhost/agent",
        supervisor=SimpleNamespace(desired_lifecycle_state=LifecycleState.READY))
    agent = RemoteAgent(runtime, {}, sensor_factory=lambda: SimpleNamespace(start=lambda: None, stop=lambda: None), integrity_probe=probe,
                        integrity_consent=consent)
    return agent


def test_no_integrity_probe_without_the_integrity_notice(tmp_path, monkeypatch):
    """#123: the laptop never looks at displays, apps or windows unless the candidate agreed to laptop.integrity.v1."""
    calls = []
    def sample():
        calls.append(1)
        return {"monitor_count": 2, "errors": []}
    monkeypatch.delenv("PHONE_PROCTOR_CONSENT_INTEGRITY", raising=False)
    for consent in (False, None):  # None: the environment decides, and it is not set
        agent = make_agent(tmp_path / str(consent), SimpleNamespace(snapshot=sample), consent=consent)
        agent.runtime.supervisor.desired_lifecycle_state = LifecycleState.IN_EXAM
        try:
            asyncio.run(finish_probe(agent, 0))
            assert agent.runtime.wal.pending() == []
        finally:
            agent.runtime.wal.close()
    assert calls == []
    monkeypatch.setenv("PHONE_PROCTOR_CONSENT_INTEGRITY", "1")
    agent = make_agent(tmp_path / "env", SimpleNamespace(snapshot=sample), consent=None)
    agent.runtime.supervisor.desired_lifecycle_state = LifecycleState.IN_EXAM
    try:
        asyncio.run(finish_probe(agent, 0))
        assert len(agent.runtime.wal.pending()) == 1
    finally:
        agent.runtime.wal.close()


async def finish_probe(agent, now):
    agent.poll_integrity(now)
    if agent._integrity_task:
        await agent._integrity_task
        agent.poll_integrity(now)


def test_remote_emits_on_start_and_changes_only_regardless_of_screen_policy(tmp_path):
    snapshots = iter([{"monitor_count": 1, "errors": []}, {"monitor_count": 1, "errors": []},
                      {"monitor_count": 2, "errors": []}, {"monitor_count": 2, "errors": []}])
    threads = []
    def sample():
        threads.append(threading.get_ident())
        return next(snapshots)
    agent = make_agent(tmp_path, SimpleNamespace(snapshot=sample))
    async def exercise():
        await finish_probe(agent, 0)
        assert not threads
        agent.runtime.supervisor.desired_lifecycle_state = LifecycleState.IN_EXAM
        await finish_probe(agent, 0)
        await finish_probe(agent, 14.9)
        assert len(threads) == 1
        await finish_probe(agent, 15)
        await finish_probe(agent, 30)
        agent.runtime.supervisor.desired_lifecycle_state = LifecycleState.PAUSED
        await finish_probe(agent, 31)
        agent.runtime.supervisor.desired_lifecycle_state = LifecycleState.IN_EXAM
        await finish_probe(agent, 32)
    try:
        asyncio.run(exercise())
        rows = [json.loads(row["payload_json"]) for row in agent.runtime.wal.pending()]
        assert [row["hints"]["monitor_count"] for row in rows] == [1, 2, 2]
        assert [row["changed"] for row in rows] == [["monitor_count", "errors"], ["monitor_count"], ["monitor_count", "errors"]]
        assert all(row["capability"] == "workspace" and row["event_type"] == "INTEGRITY_HINT" for row in rows)
        assert all(thread != threading.get_ident() for thread in threads)
        assert agent.runtime.supervisor.desired_lifecycle_state is LifecycleState.IN_EXAM
        assert agent.screen_capture is None
    finally:
        agent.runtime.wal.close()


def test_remote_resends_unchanged_hints_as_a_keep_alive(tmp_path):
    """The server notes a hint stream that stops (#115): unchanged hints are re-sent every minute."""
    agent = make_agent(tmp_path, SimpleNamespace(snapshot=lambda: {"monitor_count": 1, "errors": []}))
    agent.runtime.supervisor.desired_lifecycle_state = LifecycleState.IN_EXAM
    async def exercise():
        for now in (0, 15, 30, 45, 59.9, 75, 90, 105, 120, 135):
            agent._integrity_next = 0.0  # sample on every poll in this test
            await finish_probe(agent, now)
    try:
        asyncio.run(exercise())
        rows = [json.loads(row["payload_json"]) for row in agent.runtime.wal.pending()]
        assert [row["changed"] for row in rows] == [["monitor_count", "errors"], [], []]
        assert all(isinstance(row["observed_at"], float) for row in rows)
    finally:
        agent.runtime.wal.close()


def test_remote_probe_failure_is_an_observation(tmp_path):
    def failed(): raise OSError("unavailable")
    agent = make_agent(tmp_path, SimpleNamespace(snapshot=failed))
    agent.runtime.supervisor.desired_lifecycle_state = LifecycleState.IN_EXAM
    try:
        asyncio.run(finish_probe(agent, 0))
        hints = json.loads(agent.runtime.wal.pending()[0]["payload_json"])["hints"]
        assert hints["monitor_count"] == "unknown" and hints["errors"] == ["probe: OSError"]
        assert agent.runtime.supervisor.desired_lifecycle_state is LifecycleState.IN_EXAM
    finally:
        agent.runtime.wal.close()


def test_pending_probe_does_not_block_commands_or_emit_after_pause(tmp_path):
    entered, release = threading.Event(), threading.Event()
    def slow():
        entered.set()
        release.wait(5)
        return {"monitor_count": 2, "errors": []}
    agent = make_agent(tmp_path, SimpleNamespace(snapshot=slow))
    async def exercise():
        agent.runtime.supervisor.desired_lifecycle_state = LifecycleState.IN_EXAM
        agent.poll_integrity(0)
        for _ in range(100):
            if entered.is_set(): break
            await asyncio.sleep(0.001)
        assert entered.is_set()
        original = agent._integrity_task
        agent.poll_integrity(30)
        assert agent._integrity_task is original, "slow probes must not pile up workers"
        agent.runtime.supervisor.desired_lifecycle_state = LifecycleState.PAUSED
        agent.poll_integrity(31)
        release.set()
        await original
        agent.poll_integrity(32)
        assert agent.runtime.wal.pending() == []
    try:
        asyncio.run(exercise())
    finally:
        release.set()
        agent.runtime.wal.close()


def test_integrity_wal_failure_does_not_change_lifecycle(tmp_path, monkeypatch):
    agent = make_agent(tmp_path, SimpleNamespace(snapshot=lambda: {"monitor_count": 1, "errors": []}))
    agent.runtime.supervisor.desired_lifecycle_state = LifecycleState.IN_EXAM
    def full(*_args, **_kwargs): raise OSError("full")
    monkeypatch.setattr(agent.runtime.wal, "append", full)
    try:
        asyncio.run(finish_probe(agent, 0))
        assert agent._integrity_last is None
        assert agent.runtime.supervisor.desired_lifecycle_state is LifecycleState.IN_EXAM
    finally:
        agent.runtime.wal.close()


# --- #130 item 1: the packaged agent has no psutil; the native table must still prove a child is ours ---

QT_DIR = APP_DIR + r"\PySide6"


def _own(monkeypatch, table, executable=APP_EXE, qt=None):
    monkeypatch.setattr(integrity.os, "getpid", lambda: 100)
    monkeypatch.setattr(integrity.sys, "executable", executable)
    monkeypatch.setitem(sys.modules, "PySide6", SimpleNamespace(__file__=(qt or QT_DIR) + r"\__init__.py"))
    return integrity.own_process_tree(table)


def _native(pid, name, ppid, exe=None, created=None):
    return {**_proc(pid, name, ppid, exe, created), "native": True}


@windows_paths
def test_own_tree_fails_closed_when_a_path_or_start_time_is_unknown(monkeypatch):
    """A process whose image path or start time could not be read is never the agent's own, even when its
    recorded parent PID is the agent's (PPID spoofing is cheap; the details are what prove the link)."""
    helper = APP_DIR + r"\QtWebEngineProcess.exe"
    table = {
        100: _proc(100, "Phone-Proctor.exe", 4, APP_EXE, 10.0),
        101: _proc(101, "QtWebEngineProcess.exe", 100, helper, None),   # start time unknown
        102: _proc(102, "QtWebEngineProcess.exe", 100, None, 12.0),     # path unknown
        103: _proc(103, "QtWebEngineProcess.exe", 100, None, None),     # neither (the old native table)
        104: _proc(104, "QtWebEngineProcess.exe", 100, helper, 13.0),   # proven
    }
    assert _own(monkeypatch, table) == {100, 104}


def test_own_tree_needs_the_agent_start_time_and_every_link_proven(monkeypatch):
    helper = APP_DIR + r"\QtWebEngineProcess.exe"
    no_birth = {100: _proc(100, "Phone-Proctor.exe", 4, APP_EXE, None),
                101: _proc(101, "QtWebEngineProcess.exe", 100, helper, 11.0)}
    assert _own(monkeypatch, no_birth) == {100}
    # A grandchild whose middle link is a stranger (path outside the install) is not ours either.
    table = {100: _proc(100, "Phone-Proctor.exe", 4, APP_EXE, 10.0),
             101: _proc(101, "overlay.exe", 100, r"C:\Temp\overlay.exe", 11.0),
             102: _proc(102, "QtWebEngineProcess.exe", 101, helper, 12.0)}
    assert _own(monkeypatch, table) == {100}


@windows_paths
def test_native_fallback_accepts_only_qt_webengine_helpers_inside_the_install_or_qt(monkeypatch):
    """Without psutil (or when it is denied), only qtwebengineprocess.exe from the agent's install or Qt
    folder counts as a helper; any other image, even one inside the install directory, is reported."""
    table = {
        100: _native(100, "Phone-Proctor.exe", 4, APP_EXE, 10.0),
        101: _native(101, "QtWebEngineProcess.exe", 100, APP_DIR + r"\QtWebEngineProcess.exe", 11.0),
        102: _native(102, "QtWebEngineProcess.exe", 101, QT_DIR + r"\QtWebEngineProcess.exe", 12.0),
        103: _native(103, "overlay.exe", 100, APP_DIR + r"\overlay.exe", 13.0),
        104: _native(104, "QtWebEngineProcess.exe", 100, r"C:\Temp\QtWebEngineProcess.exe", 14.0),
        105: _native(105, "QtWebEngineProcess.exe", 100, APP_DIR + r"\..\Temp\QtWebEngineProcess.exe", 15.0),
    }
    assert _own(monkeypatch, table) == {100, 101, 102}
    # psutil rows (not the fallback) keep the install-directory rule.
    table[103] = _proc(103, "helper.exe", 100, APP_DIR + r"\helper.exe", 13.0)
    assert _own(monkeypatch, table) == {100, 101, 102, 103}


def test_process_table_reads_native_details_without_psutil_and_when_psutil_is_denied(monkeypatch):
    details = {9: (r"C:\b.exe", 5.0), 8: (r"C:\c.exe", 6.0)}
    monkeypatch.setattr(integrity, "_windows", lambda: None)
    monkeypatch.setattr(integrity, "process_details", lambda pid: details.get(pid, (None, None)))
    monkeypatch.setitem(sys.modules, "psutil", None)
    monkeypatch.setattr(integrity, "windows_process_entries", lambda: [(9, 1, "b.exe"), (10, 1, "d.exe")])
    assert integrity.process_table() == {
        9: {"pid": 9, "name": "b.exe", "ppid": 1, "exe": r"C:\b.exe", "created": 5.0, "native": True},
        10: {"pid": 10, "name": "d.exe", "ppid": 1, "exe": None, "created": None, "native": True}}
    rows = [SimpleNamespace(info={"pid": 7, "name": "a.exe", "ppid": 1, "exe": r"C:\a.exe", "create_time": 3.0}),
            SimpleNamespace(info={"pid": 8, "name": "c.exe", "ppid": 7, "exe": None, "create_time": None})]
    monkeypatch.setitem(sys.modules, "psutil", SimpleNamespace(process_iter=lambda fields: rows))
    table = integrity.process_table()
    assert table[7] == {"pid": 7, "name": "a.exe", "ppid": 1, "exe": r"C:\a.exe", "created": 3.0}
    assert table[8] == {"pid": 8, "name": "c.exe", "ppid": 7, "exe": r"C:\c.exe", "created": 6.0, "native": True}


@pytest.mark.skipif(sys.platform != "win32", reason="Windows process APIs")
def test_a_foreign_child_is_not_own_without_psutil(monkeypatch):
    """Judge repro (j3/test_tree.py): a child of the agent running a foreign image (a PPID-spoofed overlay
    stand-in) was trusted when psutil was absent. The native table now carries its path and start time."""
    import subprocess
    import time
    monkeypatch.setitem(sys.modules, "psutil", None)
    child = subprocess.Popen([r"C:\Windows\System32\PING.EXE", "-n", "5", "127.0.0.1"], stdout=subprocess.DEVNULL)
    try:
        time.sleep(0.3)
        table = integrity.process_table()
        row = table[child.pid]
        assert row["native"] and row["exe"].lower().endswith(r"\system32\ping.exe")
        assert abs(row["created"] - time.time()) < 60
        assert table[integrity.os.getpid()]["created"] <= row["created"]
        assert child.pid not in integrity.own_process_tree(table)
    finally:
        child.kill()


@pytest.mark.skipif(sys.platform != "win32", reason="Windows process APIs")
def test_native_process_details_of_an_inaccessible_or_missing_process_are_unknown():
    assert integrity.process_details(0) == (None, None)            # System Idle: no handle
    assert integrity.process_details(0x7FFFFFF0) == (None, None)   # no such process
