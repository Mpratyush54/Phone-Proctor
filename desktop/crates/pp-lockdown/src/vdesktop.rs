//! Windows virtual desktops for the lock (lockdown-spec, "Virtual desktops").
//!
//! Win+Ctrl+Left/Right are swallowed by the hook, but a four-finger touchpad swipe switches the
//! virtual desktop without any key. The exam window then stays behind on the old desktop, where
//! `SetForegroundWindow` fails silently, and the foreground is often no window at all.
//!
//! The documented `IVirtualDesktopManager` (explorer's COM service) answers whether a window is on
//! the desktop the user is looking at, and moves one of this process's own windows onto another
//! desktop. Every call is a cross-process call into explorer, which can be slow or hang, so none
//! runs on the hook thread (a hook thread that blocks is removed by Windows) or on the WebView
//! thread: a worker (crate::enforcer, abandoned after 1.5 s if stuck, panic-safe) makes the calls,
//! and the hook thread reads the last answer from an atomic.
//!
//! Moving needs the current desktop's id, which the documented interface has no call for. It is
//! taken from a window known to be on the current desktop:
//! 1. the foreground window, when there is one and explorer says it is on the current desktop;
//! 2. otherwise (the usual case right after a swipe: no foreground window) a window of our own,
//!    created for the purpose: Windows puts a newly shown window on the current desktop. It is
//!    1x1, fully transparent, click-through and never activated, and destroyed at once.

use std::cell::RefCell;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicU8, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use windows::core::{w, GUID, PCWSTR};
use windows::Win32::Foundation::{COLORREF, HINSTANCE, HWND};
use windows::Win32::System::Com::{CoCreateInstance, CoInitializeEx, CLSCTX_ALL, COINIT_MULTITHREADED};
use windows::Win32::System::LibraryLoader::GetModuleHandleW;
use windows::Win32::UI::Shell::{IVirtualDesktopManager, VirtualDesktopManager};
use windows::Win32::UI::WindowsAndMessaging::*;

use crate::enforcer::Enforcer;

const UNKNOWN: u8 = 0;
const ON: u8 = 1;
const OFF: u8 = 2;

/// A check or move still running after this long is stuck (explorer hung): abandoned, and the
/// next tick's request runs on a fresh worker.
const STUCK_AFTER: Duration = Duration::from_millis(1500);
/// How long a just-shown helper window may take to be given a desktop by explorer.
const HELPER_WAIT: Duration = Duration::from_millis(500);

thread_local! {
    /// Per worker thread: COM initialised, and the manager (dropped after an error, e.g. explorer
    /// restarted, and created again on the next call).
    static MANAGER: RefCell<(bool, Option<IVirtualDesktopManager>)> = const { RefCell::new((false, None)) };
}

fn hwnd(window: u64) -> HWND {
    HWND(window as isize as *mut core::ffi::c_void)
}

fn manager() -> Option<IVirtualDesktopManager> {
    MANAGER.with(|cell| {
        let mut cell = cell.borrow_mut();
        if !cell.0 {
            // This worker's own thread; never the WebView's (which is single-threaded COM).
            let _ = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) };
            cell.0 = true;
        }
        if cell.1.is_none() {
            cell.1 = unsafe { CoCreateInstance::<_, IVirtualDesktopManager>(&VirtualDesktopManager, None, CLSCTX_ALL) }.ok();
        }
        cell.1.clone()
    })
}

fn forget_manager() {
    MANAGER.with(|cell| cell.borrow_mut().1 = None);
}

fn on_current(manager: &IVirtualDesktopManager, window: HWND) -> Option<bool> {
    unsafe { manager.IsWindowOnCurrentVirtualDesktop(window) }.ok().map(|b| b.as_bool())
}

fn desktop_of(manager: &IVirtualDesktopManager, window: HWND) -> Option<GUID> {
    unsafe { manager.GetWindowDesktopId(window) }.ok().filter(|id| *id != GUID::zeroed())
}

/// Where the current desktop's id came from (support trace and the VM check).
pub fn current_desktop_id(manager: &IVirtualDesktopManager, exam: HWND) -> Option<(GUID, &'static str)> {
    unsafe {
        let foreground = GetForegroundWindow();
        if !foreground.0.is_null() && foreground != exam && on_current(manager, foreground) == Some(true) {
            if let Some(id) = desktop_of(manager, foreground) {
                return Some((id, "foreground"));
            }
        }
    }
    helper_desktop_id(manager).map(|id| (id, "helper window"))
}

unsafe extern "system" fn helper_proc(window: HWND, msg: u32, wparam: windows::Win32::Foundation::WPARAM, lparam: windows::Win32::Foundation::LPARAM) -> windows::Win32::Foundation::LRESULT {
    if msg == WM_MOUSEACTIVATE {
        return windows::Win32::Foundation::LRESULT(MA_NOACTIVATE as isize);
    }
    DefWindowProcW(window, msg, wparam, lparam)
}

const HELPER_CLASS: PCWSTR = w!("PhoneProctorDesktopProbe");

/// Show a tiny invisible window of our own (it goes onto the current desktop), read its desktop,
/// destroy it. Not a tool window: explorer does not track those on a desktop. WS_EX_NOACTIVATE
/// keeps it off the taskbar and never takes the focus.
fn helper_desktop_id(manager: &IVirtualDesktopManager) -> Option<GUID> {
    unsafe {
        let module = GetModuleHandleW(PCWSTR::null()).ok().map(|m| HINSTANCE(m.0));
        let class = WNDCLASSW { lpfnWndProc: Some(helper_proc), hInstance: module.unwrap_or_default(), lpszClassName: HELPER_CLASS, ..Default::default() };
        RegisterClassW(&class); // fails harmlessly when already registered
        let window = CreateWindowExW(
            WS_EX_NOACTIVATE | WS_EX_LAYERED | WS_EX_TRANSPARENT,
            HELPER_CLASS,
            w!("Phone-Proctor Exam"),
            WS_POPUP,
            0,
            0,
            1,
            1,
            None,
            None,
            module,
            None,
        )
        .ok()?;
        let _ = SetLayeredWindowAttributes(window, COLORREF(0), 0, LWA_ALPHA);
        let _ = ShowWindow(window, SW_SHOWNOACTIVATE);
        let started = Instant::now();
        let mut id = None;
        while started.elapsed() < HELPER_WAIT {
            let mut msg = MSG::default();
            while PeekMessageW(&mut msg, None, 0, 0, PM_REMOVE).as_bool() {
                let _ = TranslateMessage(&msg);
                DispatchMessageW(&msg);
            }
            id = desktop_of(manager, window);
            if id.is_some() {
                break;
            }
            std::thread::sleep(Duration::from_millis(15));
        }
        let _ = DestroyWindow(window);
        id
    }
}

/// Worker: is `window` on the current desktop; if not and a move is wanted, move it there.
fn sync(window: u64, state: &AtomicU8, about: &AtomicU64, fix: &AtomicBool) {
    let Some(manager) = manager() else {
        state.store(UNKNOWN, Ordering::SeqCst);
        return;
    };
    let target = hwnd(window);
    about.store(window, Ordering::SeqCst);
    match on_current(&manager, target) {
        Some(true) => {
            state.store(ON, Ordering::SeqCst);
            fix.store(false, Ordering::SeqCst);
        }
        Some(false) => {
            state.store(OFF, Ordering::SeqCst);
            if !fix.load(Ordering::SeqCst) {
                return;
            }
            let started = Instant::now();
            let Some((id, source)) = current_desktop_id(&manager, target) else {
                crate::engine::trace("virtual desktop: the current desktop's id could not be read; retrying");
                return;
            };
            let moved = unsafe { manager.MoveWindowToDesktop(target, &id) };
            let now_on = on_current(&manager, target);
            if now_on == Some(true) {
                state.store(ON, Ordering::SeqCst);
                fix.store(false, Ordering::SeqCst);
            }
            crate::engine::trace(&format!(
                "virtual desktop: moved the exam window to {id:?} (id from {source}): {moved:?}, on current desktop now {now_on:?}, {} ms",
                started.elapsed().as_millis()
            ));
        }
        None => {
            // Explorer restarted or the service is missing: unknown, and a fresh manager next time.
            forget_manager();
            state.store(UNKNOWN, Ordering::SeqCst);
        }
    }
}

/// The hook thread's view of virtual desktops: answers from the last check, never blocks.
pub struct VirtualDesktops {
    enforcer: Enforcer<u64>,
    state: Arc<AtomicU8>,
    about: Arc<AtomicU64>,
    fix: Arc<AtomicBool>,
}

impl VirtualDesktops {
    pub fn new() -> Self {
        let (state, about, fix) = (Arc::new(AtomicU8::new(UNKNOWN)), Arc::new(AtomicU64::new(0)), Arc::new(AtomicBool::new(false)));
        let (s, a, f) = (state.clone(), about.clone(), fix.clone());
        let enforcer = Enforcer::new("exam-lockdown-vdesktop", STUCK_AFTER, move |window: u64| sync(window, &s, &a, &f));
        VirtualDesktops { enforcer, state, about, fix }
    }

    /// Ask for a fresh check (one at a time) and answer from the last one about this window.
    pub fn on_current(&self, window: u64) -> Option<bool> {
        let _ = self.enforcer.submit_coalesced(window);
        if self.about.load(Ordering::SeqCst) != window {
            return None;
        }
        match self.state.load(Ordering::SeqCst) {
            ON => Some(true),
            OFF => Some(false),
            _ => None,
        }
    }

    /// The next check moves the window onto the current desktop (and keeps trying until it is).
    pub fn request_move(&self, window: u64) -> bool {
        self.fix.store(true, Ordering::SeqCst);
        let _ = self.enforcer.submit_coalesced(window);
        true
    }
}

impl Default for VirtualDesktops {
    fn default() -> Self {
        Self::new()
    }
}

/// "Close other apps" (crate::apps): explorer says `window` is on another virtual desktop. False
/// when it cannot tell. A cross-process call: never on the hook or WebView thread.
pub fn on_other_desktop(window: u64) -> bool {
    let Some(manager) = manager() else { return false };
    let target = hwnd(window);
    match on_current(&manager, target) {
        Some(on) => !on && desktop_of(&manager, target).is_some(),
        None => {
            forget_manager();
            false
        }
    }
}

/// Test tool (examples/vdesktop_probe): whether `window` is on the current desktop, its desktop,
/// and the current desktop's id with where it came from. Run on any thread.
#[doc(hidden)]
pub fn describe(window: u64) -> String {
    let Some(manager) = manager() else { return "IVirtualDesktopManager unavailable".into() };
    let target = hwnd(window);
    format!(
        "on_current={:?} desktop={:?} current={:?}",
        on_current(&manager, target),
        desktop_of(&manager, target),
        current_desktop_id(&manager, target)
    )
}
