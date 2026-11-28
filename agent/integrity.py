"""Cheap, untrusted workspace observations. Nothing here authorizes or blocks an exam.

Native calls stay off the GUI thread. Missing APIs/permissions produce ``unknown``;
these heuristics are neither proof of cheating nor an attestation of the machine.
"""
from __future__ import annotations

import ctypes
from ctypes import wintypes
import json
import os
import platform
import sys

FIELDS = ("monitor_count", "remote_session", "remote_tools", "hypervisor",
          "virtual_cameras", "capture_excluded_windows")
UNKNOWN = "unknown"
MAX_ENTRIES = 20
MAX_STRING = 120

REMOTE_NAMES = (
    "anydesk", "teamviewer", "rustdesk", "parsec", "remoting_host", "ultraviewer",
    "splashtop", "srserver", "srmanager", "strwinclt", "winvnc", "vncserver",
    "vncviewer", "tvnserver", "tvnviewer", "tightvnc", "ultravnc", "realvnc",
    "ammyy", "aa_v3", "supremo", "getscreen", "zohoassist", "za_connect",
    "zaservice", "zohours",
)
CAMERA_NAMES = ("obs virtual camera", "obs-camera", "manycam", "xsplit vcam",
                "snap camera", "e2esoft vcam", "nvidia broadcast", "logitech capture",
                "droidcam", "ivcam", "epoccam", "camo")


def bounded_text(value) -> str:
    # Native UTF-16 names can contain unpaired surrogates. Keep snapshots safe
    # for both JSON and UTF-8 transports even with a malformed driver/title.
    return str(value).encode("utf-8", errors="replace").decode("utf-8")[:MAX_STRING]


def bounded_names(names) -> list[str]:
    return sorted({bounded_text(name) for name in names if name})[:MAX_ENTRIES]


def match_remote_tools(names) -> list[str]:
    return bounded_names(name.lower() for name in names
                         if any(name.lower().removesuffix(".exe").startswith(tool) for tool in REMOTE_NAMES))


def match_virtual_cameras(names) -> list[str]:
    return bounded_names(name for name in names if any(tool in name.lower() for tool in CAMERA_NAMES))


def hypervisor_hint(manufacturer: str, product: str, platform_text: str = "") -> bool:
    text = " ".join((manufacturer, product, platform_text)).lower()
    return (any(marker in text for marker in ("vmware", "virtualbox", "innotek", "qemu", "kvm", "xen", "parallels"))
            or ("microsoft corporation" in text and "virtual machine" in text))


def _windows() -> None:
    if sys.platform != "win32":
        raise OSError("Windows probe unavailable")


def _user32():
    _windows()
    dll = ctypes.WinDLL("user32", use_last_error=True)
    # Explicit pointer-sized signatures matter on 64-bit Windows.
    signatures = {
        "EnumDisplayMonitors": ([wintypes.HDC, ctypes.c_void_p, ctypes.c_void_p, wintypes.LPARAM], wintypes.BOOL),
        "EnumDisplayDevicesW": ([wintypes.LPCWSTR, wintypes.DWORD, ctypes.c_void_p, wintypes.DWORD], wintypes.BOOL),
        "GetSystemMetrics": ([ctypes.c_int], ctypes.c_int),
        "EnumWindows": ([ctypes.c_void_p, wintypes.LPARAM], wintypes.BOOL),
        "IsWindowVisible": ([wintypes.HWND], wintypes.BOOL),
        "GetWindowThreadProcessId": ([wintypes.HWND, ctypes.POINTER(wintypes.DWORD)], wintypes.DWORD),
        "GetWindowDisplayAffinity": ([wintypes.HWND, ctypes.POINTER(wintypes.DWORD)], wintypes.BOOL),
        "GetWindowTextW": ([wintypes.HWND, wintypes.LPWSTR, ctypes.c_int], ctypes.c_int),
    }
    for name, (args, result) in signatures.items():
        fn = getattr(dll, name)
        fn.argtypes, fn.restype = args, result
    return dll


def _kernel32():
    _windows()
    dll = ctypes.WinDLL("kernel32", use_last_error=True)
    for name, args, result in (
        ("CreateToolhelp32Snapshot", [wintypes.DWORD, wintypes.DWORD], wintypes.HANDLE),
        ("Process32FirstW", [wintypes.HANDLE, ctypes.c_void_p], wintypes.BOOL),
        ("Process32NextW", [wintypes.HANDLE, ctypes.c_void_p], wintypes.BOOL),
        ("CloseHandle", [wintypes.HANDLE], wintypes.BOOL),
    ):
        fn = getattr(dll, name)
        fn.argtypes, fn.restype = args, result
    return dll


def windows_monitor_count() -> int:
    user = _user32()
    count = 0

    def visit(*_):
        nonlocal count
        count += 1
        return True

    callback = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HMONITOR, wintypes.HDC,
                                 ctypes.c_void_p, wintypes.LPARAM)(visit)
    if not user.EnumDisplayMonitors(None, None, callback, 0):
        raise OSError("EnumDisplayMonitors failed")

    class DisplayDevice(ctypes.Structure):
        _fields_ = [("cb", wintypes.DWORD), ("DeviceName", wintypes.WCHAR * 32),
                    ("DeviceString", wintypes.WCHAR * 128), ("StateFlags", wintypes.DWORD),
                    ("DeviceID", wintypes.WCHAR * 128), ("DeviceKey", wintypes.WCHAR * 128)]

    # Enumerate monitors under each desktop adapter as well: cloned outputs may
    # share one logical HMONITOR. Fall back to the adapter when it has no children.
    attached = index = 0
    while True:
        adapter = DisplayDevice()
        adapter.cb = ctypes.sizeof(adapter)
        if not user.EnumDisplayDevicesW(None, index, ctypes.byref(adapter), 0):
            break
        index += 1
        if not adapter.StateFlags & 1:
            continue
        outputs = child_index = 0
        while True:
            child = DisplayDevice()
            child.cb = ctypes.sizeof(child)
            if not user.EnumDisplayDevicesW(adapter.DeviceName, child_index, ctypes.byref(child), 0):
                break
            child_index += 1
            if child.StateFlags & 1:
                outputs += 1
        attached += max(1, outputs)
    if max(count, attached) < 1:
        raise OSError("No desktop monitors available")
    return max(count, attached)


#: Screen count published by the GUI thread (QGuiApplication screenAdded/screenRemoved).
#: The probe runs on a worker thread, where Qt objects must not be touched.
_qt_screens: int | None = None


def set_qt_screen_count(count: int) -> None:
    """Called on the GUI thread whenever the set of screens changes."""
    global _qt_screens
    _qt_screens = int(count)


def qt_monitor_count() -> int:
    count = _qt_screens
    if count is None:
        raise OSError("No Qt screen count published")
    if not count:
        raise OSError("No Qt screens")
    return count


def monitor_count() -> int:
    try:
        return windows_monitor_count()
    except Exception:
        return qt_monitor_count()


def remote_session() -> bool:
    return bool(_user32().GetSystemMetrics(0x1000))


def windows_processes() -> dict[int, str]:
    class ProcessEntry(ctypes.Structure):
        _fields_ = [("dwSize", wintypes.DWORD), ("cntUsage", wintypes.DWORD),
                    ("th32ProcessID", wintypes.DWORD), ("th32DefaultHeapID", ctypes.c_size_t),
                    ("th32ModuleID", wintypes.DWORD), ("cntThreads", wintypes.DWORD),
                    ("th32ParentProcessID", wintypes.DWORD), ("pcPriClassBase", wintypes.LONG),
                    ("dwFlags", wintypes.DWORD), ("szExeFile", wintypes.WCHAR * 260)]

    kernel = _kernel32()
    handle = kernel.CreateToolhelp32Snapshot(2, 0)
    if handle in (None, 0, -1, ctypes.c_void_p(-1).value):
        raise OSError("Process snapshot failed")
    try:
        entry = ProcessEntry()
        entry.dwSize = ctypes.sizeof(entry)
        if not kernel.Process32FirstW(handle, ctypes.byref(entry)):
            raise OSError("Process enumeration failed")
        processes = {}
        while True:
            processes[entry.th32ProcessID] = entry.szExeFile
            if not kernel.Process32NextW(handle, ctypes.byref(entry)):
                if ctypes.get_last_error() not in (0, 18):  # ERROR_NO_MORE_FILES
                    raise OSError("Process enumeration interrupted")
                return processes
    finally:
        kernel.CloseHandle(handle)


def process_names() -> list[str]:
    _windows()
    try:
        import psutil  # Optional; never a new desktop dependency.
    except ImportError:
        return list(windows_processes().values())
    return [process.info["name"] for process in psutil.process_iter(["name"]) if process.info.get("name")]


def remote_tools() -> list[str]:
    return match_remote_tools(process_names())


def _registry():
    _windows()
    import winreg
    return winreg


def hypervisor() -> bool:
    registry = _registry()
    with registry.OpenKey(registry.HKEY_LOCAL_MACHINE, r"HARDWARE\DESCRIPTION\System\BIOS") as key:
        manufacturer = registry.QueryValueEx(key, "SystemManufacturer")[0]
        product = registry.QueryValueEx(key, "SystemProductName")[0]
    return hypervisor_hint(manufacturer, product, platform.platform())


def _subkeys(registry, key):
    index = 0
    while True:
        try:
            name = registry.EnumKey(key, index)
        except OSError as error:
            if getattr(error, "winerror", None) == 259:
                return
            raise
        yield name
        index += 1


def camera_names() -> list[str]:
    registry = _registry()
    names = []
    # Windows Image and Camera setup classes, plus DirectShow's video-input
    # category (software cameras such as OBS need not have a PnP device).
    roots = ["SYSTEM\\CurrentControlSet\\Control\\Class\\" + guid for guid in
             ("{6bdd1fc6-810f-11d0-bec7-08002be10318}", "{ca3e7ab9-b4c3-4ae6-8251-579ef933890f}")]
    roots += [r"SOFTWARE\Classes\CLSID\{860BB310-5D01-11D0-BD3B-00A0C911CE86}\Instance",
              r"SOFTWARE\WOW6432Node\Classes\CLSID\{860BB310-5D01-11D0-BD3B-00A0C911CE86}\Instance"]
    for path in roots:
        try:
            root = registry.OpenKey(registry.HKEY_LOCAL_MACHINE, path)
        except FileNotFoundError:
            continue
        with root:
            for name in _subkeys(registry, root):
                with registry.OpenKey(root, name) as device:
                    for value in ("FriendlyName", "DriverDesc"):
                        try:
                            text = registry.QueryValueEx(device, value)[0]
                        except FileNotFoundError:
                            continue
                        if isinstance(text, str):
                            names.append(text)
    return names


def virtual_cameras() -> list[str]:
    return match_virtual_cameras(camera_names())


def capture_excluded_windows() -> list[dict]:
    user = _user32()
    processes = windows_processes()
    found, errors = [], []

    def visit(hwnd, _):
        try:
            if not user.IsWindowVisible(hwnd):
                return True
            pid, affinity = wintypes.DWORD(), wintypes.DWORD()
            if not user.GetWindowThreadProcessId(hwnd, ctypes.byref(pid)):
                return True  # Window closed during enumeration.
            if pid.value == os.getpid():
                return True
            # Windows may deny affinity queries for foreign windows. Do not
            # silently turn an inaccessible observation into a clean result.
            if not user.GetWindowDisplayAffinity(hwnd, ctypes.byref(affinity)):
                errors.append("affinity unavailable")
                return True
            if affinity.value in (0x11, 0x1) and len(found) < MAX_ENTRIES:
                title = ctypes.create_unicode_buffer(MAX_STRING + 1)
                user.GetWindowTextW(hwnd, title, len(title))
                found.append({"title": bounded_text(title.value),
                              "process": bounded_text(processes.get(pid.value, UNKNOWN)),
                              "affinity": affinity.value})
        except Exception:
            errors.append("window query failed")
        return True

    callback = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)(visit)
    if not user.EnumWindows(callback, 0) or errors:
        raise OSError("Window affinity enumeration unavailable")
    return sorted(found, key=lambda row: (row["process"], row["title"], row["affinity"]))


def unknown_snapshot(error: str) -> dict:
    return {**dict.fromkeys(FIELDS, UNKNOWN), "errors": [bounded_text(error)]}


class IntegrityProbe:
    def snapshot(self) -> dict:
        snapshot, errors = {}, []
        for field in FIELDS:
            try:
                snapshot[field] = globals()[field]()
            except Exception as error:
                snapshot[field] = UNKNOWN
                errors.append(f"{field}: {type(error).__name__}"[:MAX_STRING])
        snapshot["errors"] = errors[:MAX_ENTRIES]
        # Bound even the ASCII-escaped WAL/wire form, leaving plenty of room for
        # the event envelope below the gateway's 16 KiB payload cap.
        while len(json.dumps(snapshot).encode("utf-8")) > 12_000:
            lists = [value for value in snapshot.values() if isinstance(value, list) and value]
            max(lists, key=lambda value: len(json.dumps(value).encode("utf-8"))).pop()
        return snapshot
