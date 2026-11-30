//! Win32 calls for the hook lock ([`crate::engine`]): the WH_KEYBOARD_LL hook and its message
//! loop, foreground forcing, topmost, secure-desktop detection, SendInput (probe and assistive
//! replays), covering the other monitors, capture exclusion and keep-awake.
//!
//! The hook procedure only converts the event, asks the filter and returns: no I/O, no SendInput.
//! It changes no system setting, registry value or other process.

use std::cell::RefCell;
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::Arc;
use std::time::Instant;

use windows::core::{w, BOOL, PCWSTR};
use windows::Win32::Foundation::{HINSTANCE, HWND, LPARAM, LRESULT, RECT, WPARAM};
use windows::Win32::Graphics::Gdi::{EnumDisplayMonitors, GetMonitorInfoW, GetStockObject, MonitorFromWindow, BLACK_BRUSH, HBRUSH, HDC, HMONITOR, MONITORINFO, MONITOR_DEFAULTTONEAREST};
use windows::Win32::System::LibraryLoader::GetModuleHandleW;
use windows::Win32::System::Power::{SetThreadExecutionState, ES_CONTINUOUS, ES_DISPLAY_REQUIRED, ES_SYSTEM_REQUIRED};
use windows::Win32::System::StationsAndDesktops::{CloseDesktop, GetUserObjectInformationW, OpenInputDesktop, DESKTOP_CONTROL_FLAGS, DESKTOP_READOBJECTS, UOI_NAME};
use windows::Win32::System::Threading::{AttachThreadInput, GetCurrentThreadId};
use windows::Win32::UI::Input::KeyboardAndMouse::{GetAsyncKeyState, SendInput, INPUT, INPUT_0, INPUT_KEYBOARD, KEYBDINPUT, KEYBD_EVENT_FLAGS, KEYEVENTF_EXTENDEDKEY, KEYEVENTF_KEYUP, VIRTUAL_KEY};
use windows::Win32::UI::WindowsAndMessaging::*;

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

pub struct Win32 {
    started: Instant,
}

impl Win32 {
    pub fn new() -> Self {
        Win32 { started: Instant::now() }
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
            let module = GetModuleHandleW(PCWSTR::null()).ok().map(|m| HINSTANCE(m.0));
            let hook = match SetWindowsHookExW(WH_KEYBOARD_LL, Some(hook_proc), module, 0) {
                Ok(hook) => hook,
                Err(_) => {
                    ON_KEY.with(|cell| *cell.borrow_mut() = None);
                    ready(false, thread_id);
                    return;
                }
            };
            let timer = SetTimer(None, 0, tick_ms.max(10), None);
            let _guard = LoopGuard { hook, timer };
            // No idle sleep or screen-off while locked (the lid still sleeps: the server sees the
            // disconnect). Per thread: ends with this loop.
            SetThreadExecutionState(ES_CONTINUOUS | ES_SYSTEM_REQUIRED | ES_DISPLAY_REQUIRED);
            ready(true, thread_id);
            loop {
                let result = GetMessageW(&mut msg, None, 0, 0);
                if result.0 == 0 || result.0 == -1 {
                    break;
                }
                if msg.message == WM_TIMER && msg.hwnd.0.is_null() {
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
        unsafe {
            let target = hwnd(window);
            let current = GetCurrentThreadId();
            let foreground = GetForegroundWindow();
            let other = if foreground.0.is_null() { 0 } else { GetWindowThreadProcessId(foreground, None) };
            // Share the foreground thread's input state for a moment so Windows lets this process
            // take the foreground back (the AttachThreadInput technique).
            let attached = other != 0 && other != current && AttachThreadInput(current, other, true).as_bool();
            if IsIconic(target).as_bool() {
                let _ = ShowWindowAsync(target, SW_RESTORE);
            }
            self.set_topmost(window, true);
            let _ = BringWindowToTop(target);
            let ok = SetForegroundWindow(target).as_bool();
            if attached {
                let _ = AttachThreadInput(current, other, false);
            }
            ok
        }
    }

    fn set_topmost(&self, window: u64, topmost: bool) -> bool {
        // Asynchronous: a busy or hung GUI thread never blocks the hook thread.
        let after = if topmost { HWND_TOPMOST } else { HWND_NOTOPMOST };
        unsafe { SetWindowPos(hwnd(window), Some(after), 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_ASYNCWINDOWPOS).is_ok() }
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

    fn dismiss_shell_ui(&self, window: u64) -> bool {
        // Only the shell's own light-dismiss UI (flyouts, Start, search): never another app.
        const SHELL: [&str; 6] = ["explorer.exe", "shellexperiencehost.exe", "startmenuexperiencehost.exe", "searchhost.exe", "searchapp.exe", "shellhost.exe"];
        let name = process_name(self.window_pid(window)).to_ascii_lowercase();
        if SHELL.contains(&name.as_str()) {
            return self.send_keys(&[crate::keys::VK_ESCAPE], crate::keys::OWN_INPUT);
        }
        false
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
