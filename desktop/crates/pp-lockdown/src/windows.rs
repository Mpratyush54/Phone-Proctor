//! Win32 calls for the hook lock ([`crate::engine`]): the WH_KEYBOARD_LL hook and its message
//! loop, foreground forcing, topmost, secure-desktop detection, SendInput (assistive replays,
//! Escape to stuck shell UI) on an enforcer thread, covering the other monitors, capture exclusion,
//! keep-awake, and bringing the exam window onto the current virtual desktop (crate::vdesktop).
//!
//! No hook liveness check on Windows: an injected probe is never seen by the hook inside the real
//! app, and registering raw keyboard input on the hook thread stops the low-level hook from being
//! called at all (both found on Windows Server 2022). A silently removed hook is therefore not
//! detected here; foreground forcing and the workspace leave detection still apply.
//!
//! The hook procedure only converts the event, asks the filter and returns: no I/O, no SendInput.
//! It changes no system setting, registry value or other process.

use std::cell::RefCell;
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::Arc;
use std::time::{Duration, Instant};

use windows::core::{w, BOOL, PCWSTR};
use windows::Win32::Foundation::{HINSTANCE, HWND, LPARAM, LRESULT, RECT, WPARAM};
use windows::Win32::Graphics::Gdi::{EnumDisplayMonitors, GetMonitorInfoW, GetStockObject, MonitorFromWindow, BLACK_BRUSH, HBRUSH, HDC, HMONITOR, MONITORINFO, MONITOR_DEFAULTTONEAREST};
use windows::Win32::System::LibraryLoader::GetModuleHandleW;
use windows::Win32::System::Power::{SetThreadExecutionState, ES_CONTINUOUS, ES_DISPLAY_REQUIRED, ES_SYSTEM_REQUIRED};
use windows::Win32::System::StationsAndDesktops::{CloseDesktop, GetUserObjectInformationW, OpenInputDesktop, DESKTOP_CONTROL_FLAGS, DESKTOP_READOBJECTS, UOI_NAME};
use windows::Win32::System::Threading::{AttachThreadInput, GetCurrentThreadId};
use windows::Win32::UI::Input::KeyboardAndMouse::{GetAsyncKeyState, SendInput, INPUT, INPUT_0, INPUT_KEYBOARD, KEYBDINPUT, KEYBD_EVENT_FLAGS, KEYEVENTF_EXTENDEDKEY, KEYEVENTF_KEYUP, VIRTUAL_KEY};
use windows::Win32::UI::WindowsAndMessaging::*;

use crate::enforcer::{Enforcer, Submitted};
use crate::engine::{Engine, HookOs, KeyFn, ReadyFn, TickFn};
use crate::keys::{VK_LWIN, VK_RWIN};
use crate::Policy;

/// A monitor rectangle: x, y, width, height.
type Rect = (i32, i32, i32, i32);
/// The black windows covering the other monitors: the monitor rects they cover, the windows.
type Covers = (Vec<Rect>, Vec<isize>);

thread_local! {
    /// The hook thread's key handler (the hook procedure runs on the thread that installed it).
    static ON_KEY: RefCell<Option<KeyFn>> = const { RefCell::new(None) };
    /// Hook thread only.
    static COVERS: RefCell<Covers> = const { RefCell::new((Vec::new(), Vec::new())) };
}



unsafe extern "system" fn hook_proc(code: i32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    if code == HC_ACTION as i32 {
        HOOK_CALLS.set(HOOK_CALLS.get() + 1);
        let info = &*(lparam.0 as *const KBDLLHOOKSTRUCT);
        let down = matches!(wparam.0 as u32, WM_KEYDOWN | WM_SYSKEYDOWN);
        let alt = info.flags.0 & LLKHF_ALTDOWN.0 != 0;
        let (vk, extra) = (info.vkCode, info.dwExtraInfo);
        // Never let a bug swallow input: anything wrong passes the key.
        let swallow = catch_unwind(AssertUnwindSafe(|| {
            ON_KEY.with(|cell| match cell.try_borrow_mut() {
                Ok(mut handler) => handler.as_mut().map(|f| f(vk, down, alt, extra)).unwrap_or(false),
                Err(_) => false,
            })
        }))
        .unwrap_or(false);
        if swallow {
            return LRESULT(1);
        }
    }
    CallNextHookEx(None, code, wparam, lparam)
}

fn hwnd(window: u64) -> HWND {
    HWND(window as isize as *mut core::ffi::c_void)
}

/// Unhooks, kills the timer, removes the covers and lets the machine sleep again: also on panic.
struct LoopGuard {
    hook: HHOOK,
    timer: usize,
    raw_keyboard: Vec<RawRegistration>,
}

impl Drop for LoopGuard {
    fn drop(&mut self) {
        unsafe {
            if self.timer != 0 {
                let _ = KillTimer(None, self.timer);
            }
            let _ = UnhookWindowsHookEx(self.hook);
            SetThreadExecutionState(ES_CONTINUOUS);
        }
        ON_KEY.with(|cell| {
            if let Ok(mut handler) = cell.try_borrow_mut() {
                *handler = None;
            }
        });
        remove_covers();
        restore_raw_keyboard(&self.raw_keyboard);
    }
}

fn remove_covers() {
    COVERS.with(|covers| {
        if let Ok(mut covers) = covers.try_borrow_mut() {
            for window in covers.1.drain(..) {
                unsafe {
                    let _ = DestroyWindow(HWND(window as *mut core::ffi::c_void));
                }
            }
            covers.0.clear();
        }
    });
}

unsafe extern "system" fn collect_monitor(monitor: HMONITOR, _hdc: HDC, _rect: *mut RECT, data: LPARAM) -> BOOL {
    let list = &mut *(data.0 as *mut Vec<(HMONITOR, RECT)>);
    let mut info = MONITORINFO { cbSize: std::mem::size_of::<MONITORINFO>() as u32, ..Default::default() };
    if GetMonitorInfoW(monitor, &mut info).as_bool() {
        list.push((monitor, info.rcMonitor));
    }
    BOOL(1)
}

unsafe extern "system" fn cover_proc(window: HWND, msg: u32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    if msg == WM_MOUSEACTIVATE {
        return LRESULT(MA_NOACTIVATE as isize);
    }
    DefWindowProcW(window, msg, wparam, lparam)
}

fn set_topmost_now(window: u64, topmost: bool) {
    let after = if topmost { HWND_TOPMOST } else { HWND_NOTOPMOST };
    unsafe {
        let _ = SetWindowPos(hwnd(window), Some(after), 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_ASYNCWINDOWPOS);
    }
}

/// Enforcer thread: bring the exam window back, and say how it went (support trace).
///
/// 1. AttachThreadInput to the foreground thread, restore, async topmost, SetForegroundWindow.
/// 2. Still not in front (a just-launched app Windows lets keep the foreground): press and release
///    Alt as the app's own input (that grants this process the foreground right), then
///    SetForegroundWindow again.
///
/// Never BringWindowToTop: it is synchronous with the window's own (busy WebView2) thread.
fn force_now(window: u64) {
    let started = Instant::now();
    unsafe {
        let target = hwnd(window);
        let current = GetCurrentThreadId();
        let foreground = GetForegroundWindow();
        let other = if foreground.0.is_null() { 0 } else { GetWindowThreadProcessId(foreground, None) };
        let attached = other != 0 && other != current && AttachThreadInput(current, other, true).as_bool();
        if IsIconic(target).as_bool() {
            let _ = ShowWindowAsync(target, SW_RESTORE);
        }
        set_topmost_now(window, true);
        let first = SetForegroundWindow(target).as_bool();
        if attached {
            let _ = AttachThreadInput(current, other, false);
        }
        let mut escalated = false;
        if GetForegroundWindow() != target {
            escalated = true;
            send_now(&[crate::keys::VK_MENU], crate::keys::OWN_INPUT);
            let _ = SetForegroundWindow(target);
        }
        let ok = GetForegroundWindow() == target;
        crate::engine::trace(&format!(
            "force_now: {} ms, from {:#x}, attached {attached}, first {first}, escalated {escalated}, in front {ok}",
            started.elapsed().as_millis(),
            foreground.0 as isize
        ));
    }
}

/// Enforcer thread: press `chord` and release it in reverse, marked as the app's own input.
fn send_now(chord: &[u32], extra: usize) -> bool {
    let key = |vk: u32, up: bool| {
        let mut flags = if up { KEYEVENTF_KEYUP } else { KEYBD_EVENT_FLAGS(0) };
        if vk == VK_LWIN || vk == VK_RWIN {
            flags |= KEYEVENTF_EXTENDEDKEY;
        }
        INPUT { r#type: INPUT_KEYBOARD, Anonymous: INPUT_0 { ki: KEYBDINPUT { wVk: VIRTUAL_KEY(vk as u16), wScan: 0, dwFlags: flags, time: 0, dwExtraInfo: extra } } }
    };
    let inputs: Vec<INPUT> = chord.iter().map(|&vk| key(vk, false)).chain(chord.iter().rev().map(|&vk| key(vk, true))).collect();
    let sent = unsafe { SendInput(&inputs, std::mem::size_of::<INPUT>() as i32) as usize };
    if sent != inputs.len() {
        crate::engine::trace(&format!("SendInput sent {sent}/{} error {:?}", inputs.len(), windows::core::Error::from_thread()));
    }
    sent == inputs.len()
}

/// Enforcer thread: Escape to the shell's own light-dismiss UI only, never to another app.
fn dismiss_now(window: u64) {
    const SHELL: [&str; 6] = ["explorer.exe", "shellexperiencehost.exe", "startmenuexperiencehost.exe", "searchhost.exe", "searchapp.exe", "shellhost.exe"];
    let mut pid = 0u32;
    unsafe {
        GetWindowThreadProcessId(hwnd(window), Some(&mut pid));
    }
    if SHELL.contains(&process_name(pid).to_ascii_lowercase().as_str()) {
        send_now(&[crate::keys::VK_ESCAPE], crate::keys::OWN_INPUT);
    }
}

/// The name of a window station or desktop object.
fn object_name(handle: windows::Win32::Foundation::HANDLE) -> String {
    let mut name = [0u16; 128];
    let mut needed = 0u32;
    unsafe {
        if GetUserObjectInformationW(handle, UOI_NAME, Some(name.as_mut_ptr().cast()), (name.len() * 2) as u32, Some(&mut needed)).is_err() {
            return "?".into();
        }
    }
    let len = name.iter().position(|&c| c == 0).unwrap_or(name.len());
    String::from_utf16_lossy(&name[..len])
}

/// Support trace: where the hook thread lives (session, window station, desktop, job and its UI
/// limits, parent process, module). A low-level hook only sees input of its own desktop.
fn trace_context(module: Option<HINSTANCE>) {
    use windows::Win32::Foundation::HANDLE;
    use windows::Win32::System::JobObjects::{IsProcessInJob, QueryInformationJobObject, JobObjectBasicUIRestrictions, JOBOBJECT_BASIC_UI_RESTRICTIONS};
    use windows::Win32::System::RemoteDesktop::ProcessIdToSessionId;
    use windows::Win32::System::StationsAndDesktops::{GetProcessWindowStation, GetThreadDesktop};
    use windows::Win32::System::Threading::GetCurrentProcess;
    unsafe {
        let pid = std::process::id();
        let mut session = u32::MAX;
        let _ = ProcessIdToSessionId(pid, &mut session);
        let station = GetProcessWindowStation().map(|h| object_name(HANDLE(h.0))).unwrap_or_else(|_| "?".into());
        let desktop = GetThreadDesktop(GetCurrentThreadId()).map(|h| object_name(HANDLE(h.0))).unwrap_or_else(|_| "?".into());
        let mut in_job = BOOL(0);
        let _ = IsProcessInJob(GetCurrentProcess(), None, &mut in_job);
        let mut ui = JOBOBJECT_BASIC_UI_RESTRICTIONS::default();
        let ui_limits = if in_job.as_bool() {
            match QueryInformationJobObject(None, JobObjectBasicUIRestrictions, &mut ui as *mut _ as *mut _, std::mem::size_of::<JOBOBJECT_BASIC_UI_RESTRICTIONS>() as u32, None) {
                Ok(()) => format!("{:#x}", ui.UIRestrictionsClass.0),
                Err(e) => format!("query failed {e:?}"),
            }
        } else {
            "-".into()
        };
        let input_desktop = match OpenInputDesktop(DESKTOP_CONTROL_FLAGS(0), false, DESKTOP_READOBJECTS) {
            Ok(d) => {
                let name = object_name(HANDLE(d.0));
                let _ = CloseDesktop(d);
                name
            }
            Err(_) => "(cannot open)".into(),
        };
        crate::engine::trace(&format!(
            "hook thread: pid {pid} session {session} station {station} thread-desktop {desktop} input-desktop {input_desktop} in-job {} ui-limits {ui_limits} module {:?} exe {:?}",
            in_job.as_bool(),
            module.map(|m| m.0),
            std::env::current_exe().ok()
        ));
    }
}

thread_local! {
    static HOOK_CALLS: std::cell::Cell<u64> = const { std::cell::Cell::new(0) };
}

/// A raw-input registration: usage page, usage, flags, target window.
type RawRegistration = (u16, u16, u32, isize);

/// Keyboard and keypad usages (HID generic desktop page).
pub(crate) fn is_keyboard_usage(page: u16, usage: u16) -> bool {
    page == 0x01 && (usage == 0x06 || usage == 0x07)
}

/// The registrations to suspend while the hook is installed: the keyboard ones only.
pub(crate) fn keyboard_registrations(all: &[RawRegistration]) -> Vec<RawRegistration> {
    all.iter().copied().filter(|&(page, usage, _, _)| is_keyboard_usage(page, usage)).collect()
}

/// This process's raw-input registrations.
fn registered_raw_input() -> Vec<RawRegistration> {
    use windows::Win32::UI::Input::{GetRegisteredRawInputDevices, RAWINPUTDEVICE};
    let size = std::mem::size_of::<RAWINPUTDEVICE>() as u32;
    let mut count = 0u32;
    unsafe {
        GetRegisteredRawInputDevices(None, &mut count, size);
        if count == 0 {
            return Vec::new();
        }
        let mut devices = vec![RAWINPUTDEVICE::default(); count as usize];
        let got = GetRegisteredRawInputDevices(Some(devices.as_mut_ptr()), &mut count, size);
        if got == u32::MAX {
            return Vec::new();
        }
        devices.truncate(got as usize);
        devices.iter().map(|d| (d.usUsagePage, d.usUsage, d.dwFlags.0, d.hwndTarget.0 as isize)).collect()
    }
}

/// While a raw keyboard registration exists in this process, Windows does not call this process's
/// low-level keyboard hook for most keys (found on Windows Server 2022: Tauri's windowing layer
/// registers raw keyboard input, and the hook was called 8 times for dozens of keys; a probe with
/// the same registration blocked 0 of 41). Remove the keyboard registrations while locked and
/// give them back on release. Returns what was removed.
fn suspend_raw_keyboard() -> Vec<RawRegistration> {
    use windows::Win32::UI::Input::{RegisterRawInputDevices, RAWINPUTDEVICE, RIDEV_REMOVE};
    if std::env::var_os("PHONE_PROCTOR_LOCKDOWN_KEEP_RAW").is_some() {
        crate::engine::trace("raw keyboard registrations kept (diagnostic switch)");
        return Vec::new();
    }
    let removed = keyboard_registrations(&registered_raw_input());
    for &(page, usage, _, _) in &removed {
        let device = RAWINPUTDEVICE { usUsagePage: page, usUsage: usage, dwFlags: RIDEV_REMOVE, hwndTarget: HWND::default() };
        unsafe {
            if RegisterRawInputDevices(&[device], std::mem::size_of::<RAWINPUTDEVICE>() as u32).is_err() {
                crate::engine::trace(&format!("raw keyboard registration {page:#x}/{usage:#x} could not be removed"));
            }
        }
    }
    if !removed.is_empty() {
        crate::engine::trace(&format!("raw keyboard registrations suspended while locked: {removed:?}"));
    }
    removed
}

fn restore_raw_keyboard(saved: &[RawRegistration]) {
    use windows::Win32::UI::Input::{RegisterRawInputDevices, RAWINPUTDEVICE, RAWINPUTDEVICE_FLAGS};
    for &(page, usage, flags, target) in saved {
        let window = HWND(target as *mut core::ffi::c_void);
        if !window.0.is_null() && unsafe { !IsWindow(Some(window)).as_bool() } {
            continue; // its window is gone
        }
        let device = RAWINPUTDEVICE { usUsagePage: page, usUsage: usage, dwFlags: RAWINPUTDEVICE_FLAGS(flags), hwndTarget: window };
        unsafe {
            let _ = RegisterRawInputDevices(&[device], std::mem::size_of::<RAWINPUTDEVICE>() as u32);
        }
    }
}

const COVER_CLASS: PCWSTR = w!("PhoneProctorLockdownCover");

/// The executable file name of a process ("" when it cannot be read).
fn process_name(pid: u32) -> String {
    use windows::Win32::Foundation::CloseHandle;
    use windows::Win32::System::Threading::{OpenProcess, QueryFullProcessImageNameW, PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION};
    if pid == 0 {
        return String::new();
    }
    unsafe {
        let Ok(process) = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) else { return String::new() };
        let mut buffer = [0u16; 512];
        let mut size = buffer.len() as u32;
        let ok = QueryFullProcessImageNameW(process, PROCESS_NAME_WIN32, windows::core::PWSTR(buffer.as_mut_ptr()), &mut size).is_ok();
        let _ = CloseHandle(process);
        if !ok {
            return String::new();
        }
        let path = String::from_utf16_lossy(&buffer[..size as usize]);
        path.rsplit('\\').next().unwrap_or_default().to_owned()
    }
}

/// Work the hook thread must never do itself: calls that wait on another thread (the exam
/// window's busy GUI thread, another app's thread) or on the low-level hook chain (SendInput
/// waits for every LL hook, ours included). A hook thread that blocks makes Windows time the
/// hook out and silently remove it: found on Windows Server 2022 with the real app.
enum Job {
    Force(u64),
    Keys(Vec<u32>, usize),
    Dismiss(u64),
}

/// A force that has not returned after this long is stuck: its worker is abandoned and the next
/// tick's request runs on a fresh one (crate::enforcer).
const FORCE_STUCK_AFTER: Duration = Duration::from_millis(1500);

fn run_job(job: Job) {
    unsafe {
        // AttachThreadInput needs a message queue on the calling thread.
        let mut msg = MSG::default();
        let _ = PeekMessageW(&mut msg, None, 0, 0, PM_NOREMOVE);
    }
    match job {
        Job::Force(window) => force_now(window),
        Job::Keys(chord, extra) => {
            send_now(&chord, extra);
        }
        Job::Dismiss(window) => dismiss_now(window),
    }
}

pub struct Win32 {
    started: Instant,
    enforcer: Enforcer<Job>,
    desktops: crate::vdesktop::VirtualDesktops,
}

impl Win32 {
    pub fn new() -> Self {
        Win32 {
            started: Instant::now(),
            enforcer: Enforcer::new("exam-lockdown-enforcer", FORCE_STUCK_AFTER, run_job),
            desktops: crate::vdesktop::VirtualDesktops::new(),
        }
    }

    fn clock(&self) -> f64 {
        self.started.elapsed().as_secs_f64()
    }
}

impl Default for Win32 {
    fn default() -> Self {
        Self::new()
    }
}

/// The Windows lock.
pub fn backend() -> Engine {
    let os = Arc::new(Win32::new());
    let clock_os = os.clone();
    Engine::new(os, Arc::new(move || clock_os.clock()), std::process::id(), false)
}

impl HookOs for Win32 {
    fn run_hook_loop(&self, on_key: KeyFn, mut on_tick: TickFn, tick_ms: u32, ready: ReadyFn) {
        unsafe {
            let thread_id = GetCurrentThreadId();
            let mut msg = MSG::default();
            // Create this thread's message queue before anyone posts to it.
            let _ = PeekMessageW(&mut msg, None, 0, 0, PM_NOREMOVE);
            ON_KEY.with(|cell| *cell.borrow_mut() = Some(on_key));
            let raw_keyboard = suspend_raw_keyboard();
            let module = GetModuleHandleW(PCWSTR::null()).ok().map(|m| HINSTANCE(m.0));
            let hook = match SetWindowsHookExW(WH_KEYBOARD_LL, Some(hook_proc), module, 0) {
                Ok(hook) => hook,
                Err(_) => {
                    ON_KEY.with(|cell| *cell.borrow_mut() = None);
                    restore_raw_keyboard(&raw_keyboard);
                    ready(false, thread_id);
                    return;
                }
            };
            let timer = SetTimer(None, 0, tick_ms.max(10), None);
            let mut guard = LoopGuard { hook, timer, raw_keyboard };
            // No idle sleep or screen-off while locked (the lid still sleeps: the server sees the
            // disconnect). Per thread: ends with this loop.
            SetThreadExecutionState(ES_CONTINUOUS | ES_SYSTEM_REQUIRED | ES_DISPLAY_REQUIRED);
            trace_context(module);
            ready(true, thread_id);
            let mut ticks = 0u64;
            loop {
                let result = GetMessageW(&mut msg, None, 0, 0);
                if result.0 == 0 || result.0 == -1 {
                    break;
                }
                if msg.message == WM_TIMER && msg.hwnd.0.is_null() {
                    ticks += 1;
                    if ticks.is_multiple_of(50) {
                        crate::engine::trace(&format!("hook thread alive: {ticks} ticks, hook called {} times", HOOK_CALLS.get()));
                        guard.raw_keyboard.extend(suspend_raw_keyboard());
                    }
                    if !on_tick() {
                        break;
                    }
                    continue;
                }
                let _ = TranslateMessage(&msg);
                DispatchMessageW(&msg);
            }
        }
    }

    fn stop_loop(&self, thread_id: u32) {
        if thread_id != 0 {
            unsafe {
                let _ = PostThreadMessageW(thread_id, WM_QUIT, WPARAM(0), LPARAM(0));
            }
        }
    }

    fn foreground_window(&self) -> u64 {
        unsafe { GetForegroundWindow().0 as isize as u64 }
    }

    fn window_pid(&self, window: u64) -> u32 {
        let mut pid = 0u32;
        unsafe {
            GetWindowThreadProcessId(hwnd(window), Some(&mut pid));
            // WebView2 popups (a <select> list, the IME candidate window) live in the
            // msedgewebview2 processes but are owned by the exam window: they count as the app's.
            let owner = GetAncestor(hwnd(window), GA_ROOTOWNER);
            if !owner.0.is_null() && owner != hwnd(window) {
                let mut owner_pid = 0u32;
                GetWindowThreadProcessId(owner, Some(&mut owner_pid));
                if owner_pid == std::process::id() {
                    return owner_pid;
                }
            }
        }
        pid
    }

    fn force_foreground(&self, window: u64) -> bool {
        // Asked every tick while another app is in front: one attempt at a time, retried on the
        // next tick after it ends, and a stuck attempt abandoned after FORCE_STUCK_AFTER.
        match self.enforcer.submit_coalesced(Job::Force(window)) {
            Submitted::ReplacedStuck => {
                crate::engine::trace("force_foreground: the previous attempt was stuck; retrying on a fresh worker");
                true
            }
            Submitted::Failed => false,
            Submitted::Queued | Submitted::InProgress => true,
        }
    }

    fn set_topmost(&self, window: u64, topmost: bool) -> bool {
        // Asynchronous: a busy or hung GUI thread never blocks the hook thread.
        set_topmost_now(window, topmost);
        true
    }

    fn input_desktop_is_default(&self) -> bool {
        unsafe {
            let Ok(desktop) = OpenInputDesktop(DESKTOP_CONTROL_FLAGS(0), false, DESKTOP_READOBJECTS) else {
                return false; // the secure desktop cannot even be opened
            };
            let mut name = [0u16; 64];
            let mut needed = 0u32;
            let read = GetUserObjectInformationW(
                windows::Win32::Foundation::HANDLE(desktop.0),
                UOI_NAME,
                Some(name.as_mut_ptr().cast()),
                (name.len() * 2) as u32,
                Some(&mut needed),
            );
            let _ = CloseDesktop(desktop);
            if read.is_err() {
                return true;
            }
            let len = name.iter().position(|&c| c == 0).unwrap_or(name.len());
            String::from_utf16_lossy(&name[..len]).eq_ignore_ascii_case("default")
        }
    }

    fn send_keys(&self, chord: &[u32], extra: usize) -> bool {
        self.enforcer.submit(Job::Keys(chord.to_vec(), extra))
    }

    fn dismiss_shell_ui(&self, window: u64) -> bool {
        self.enforcer.submit(Job::Dismiss(window))
    }

    fn window_on_current_desktop(&self, window: u64) -> Option<bool> {
        self.desktops.on_current(window)
    }

    fn move_to_current_desktop(&self, window: u64) -> bool {
        // The black covers of the other monitors stayed on the old desktop too: the next cover
        // tick creates them again, on the current one (hook thread: they are its own windows).
        remove_covers();
        self.desktops.request_move(window)
    }

    fn async_down(&self, vk: u32) -> bool {
        unsafe { (GetAsyncKeyState(vk as i32) as u16 & 0x8000) != 0 }
    }

    fn protect(&self, window: u64, policy: &Policy) {
        // Without a screen stream, nothing may capture the exam window (screen-sharing apps,
        // recorders, PrintScreen tools). With one, the app's own capture must see it.
        if !policy.screen_streamed {
            unsafe {
                if SetWindowDisplayAffinity(hwnd(window), WDA_EXCLUDEFROMCAPTURE).is_err() {
                    let _ = SetWindowDisplayAffinity(hwnd(window), WDA_MONITOR);
                }
            }
        }
    }

    fn unprotect(&self, window: u64) {
        if window != 0 {
            unsafe {
                let _ = SetWindowDisplayAffinity(hwnd(window), WDA_NONE);
            }
        }
    }

    fn cover_other_monitors(&self, window: u64) {
        unsafe {
            let mut monitors: Vec<(HMONITOR, RECT)> = Vec::new();
            let _ = EnumDisplayMonitors(None, None, Some(collect_monitor), LPARAM(&mut monitors as *mut _ as isize));
            let exam = MonitorFromWindow(hwnd(window), MONITOR_DEFAULTTONEAREST);
            let others: Vec<Rect> =
                monitors.iter().filter(|(m, _)| *m != exam).map(|(_, r)| (r.left, r.top, r.right - r.left, r.bottom - r.top)).collect();
            let unchanged = COVERS.with(|c| c.borrow().0 == others);
            if unchanged {
                // Keep them above everything else (another topmost window may have come up).
                COVERS.with(|c| {
                    for &cover in &c.borrow().1 {
                        let _ = SetWindowPos(HWND(cover as *mut _), Some(HWND_TOPMOST), 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_ASYNCWINDOWPOS);
                    }
                });
                return;
            }
            remove_covers();
            let module = GetModuleHandleW(PCWSTR::null()).ok().map(|m| HINSTANCE(m.0));
            let class = WNDCLASSW {
                lpfnWndProc: Some(cover_proc),
                hInstance: module.unwrap_or_default(),
                lpszClassName: COVER_CLASS,
                hbrBackground: HBRUSH(GetStockObject(BLACK_BRUSH).0),
                ..Default::default()
            };
            RegisterClassW(&class); // fails harmlessly when already registered
            let mut created = Vec::new();
            for &(x, y, w, h) in &others {
                if let Ok(cover) = CreateWindowExW(
                    WS_EX_TOPMOST | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE,
                    COVER_CLASS,
                    w!("Phone-Proctor Exam"),
                    WS_POPUP,
                    x,
                    y,
                    w,
                    h,
                    None,
                    None,
                    module,
                    None,
                ) {
                    let _ = ShowWindow(cover, SW_SHOWNOACTIVATE);
                    created.push(cover.0 as isize);
                }
            }
            COVERS.with(|c| *c.borrow_mut() = (others, created));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_keyboard_registrations_are_suspended() {
        let all = [(0x01, 0x02, 0x100, 7), (0x01, 0x06, 0x100, 7), (0x01, 0x07, 0, 9), (0x0C, 0x01, 0, 7), (0x0D, 0x06, 0, 7)];
        assert_eq!(keyboard_registrations(&all), vec![(0x01, 0x06, 0x100, 7), (0x01, 0x07, 0, 9)]);
        assert!(is_keyboard_usage(0x01, 0x06) && is_keyboard_usage(0x01, 0x07));
        assert!(!is_keyboard_usage(0x01, 0x02) && !is_keyboard_usage(0x0D, 0x06));
    }
}
