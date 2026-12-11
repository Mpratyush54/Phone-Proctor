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
//! taken from:
//! 1. the foreground window, when there is one and explorer says it is on the current desktop;
//! 2. otherwise (the usual case right after a swipe: no foreground window) the id explorer itself
//!    keeps for the shell under HKCU (`...\Explorer\VirtualDesktops\CurrentVirtualDesktop`; on
//!    Windows 10 under `...\Explorer\SessionInfo\<session>\VirtualDesktops`). Only read, never
//!    written. If it is ever stale the move changes nothing, the check after it says so, and the
//!    next tick tries again.
//!
//! A window of our own created to find the current desktop (Windows puts a new window there) does
//! not work: explorer gives a desktop id only to windows it shows on the taskbar, so a hidden helper
//! has none (found on Windows 11 26300).

use std::cell::RefCell;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicU8, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use windows::core::{GUID, HSTRING};
use windows::Win32::Foundation::HWND;
use windows::Win32::System::Com::{CoCreateInstance, CoInitializeEx, CLSCTX_ALL, COINIT_MULTITHREADED};
use windows::Win32::System::Registry::{RegGetValueW, HKEY_CURRENT_USER, RRF_RT_REG_BINARY};
use windows::Win32::System::RemoteDesktop::ProcessIdToSessionId;
use windows::Win32::UI::Shell::{IVirtualDesktopManager, VirtualDesktopManager};
use windows::Win32::UI::WindowsAndMessaging::GetForegroundWindow;

use crate::enforcer::Enforcer;

const UNKNOWN: u8 = 0;
const ON: u8 = 1;
const OFF: u8 = 2;

/// A check or move still running after this long is stuck (explorer hung): abandoned, and the
/// next tick's request runs on a fresh worker.
const STUCK_AFTER: Duration = Duration::from_millis(1500);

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

/// Before a process that used these calls on its main thread exits: leak this thread's manager, so
/// no COM proxy is released while the process is torn down (test tool).
#[doc(hidden)]
pub fn leak_thread_manager() {
    let _ = MANAGER.try_with(|cell| std::mem::forget(cell.borrow_mut().1.take()));
}

fn on_current(manager: &IVirtualDesktopManager, window: HWND) -> Option<bool> {
    unsafe { manager.IsWindowOnCurrentVirtualDesktop(window) }.ok().map(|b| b.as_bool())
}

fn desktop_of(manager: &IVirtualDesktopManager, window: HWND) -> Option<GUID> {
    unsafe { manager.GetWindowDesktopId(window) }.ok().filter(|id| *id != GUID::zeroed())
}

/// The current desktop's id, and where it came from (support trace and the test tool).
pub fn current_desktop_id(manager: &IVirtualDesktopManager, exam: HWND) -> Option<(GUID, &'static str)> {
    unsafe {
        let foreground = GetForegroundWindow();
        if !foreground.0.is_null() && foreground != exam && on_current(manager, foreground) == Some(true) {
            if let Some(id) = desktop_of(manager, foreground) {
                return Some((id, "foreground"));
            }
        }
    }
    registry_current_desktop().map(|id| (id, "explorer's registry value"))
}

/// Explorer's own record of the desktop shown (read only).
fn registry_current_desktop() -> Option<GUID> {
    let read = |key: &str| -> Option<GUID> {
        let mut data = [0u8; 16];
        let mut size = data.len() as u32;
        let status = unsafe {
            RegGetValueW(HKEY_CURRENT_USER, &HSTRING::from(key), &HSTRING::from("CurrentVirtualDesktop"), RRF_RT_REG_BINARY, None, Some(data.as_mut_ptr().cast()), Some(&mut size))
        };
        if status.is_err() || size != 16 {
            return None;
        }
        guid_from_bytes(&data).filter(|g| *g != GUID::zeroed())
    };
    const EXPLORER: &str = r"Software\Microsoft\Windows\CurrentVersion\Explorer";
    read(&format!(r"{EXPLORER}\VirtualDesktops")).or_else(|| {
        let mut session = 0u32;
        unsafe { ProcessIdToSessionId(std::process::id(), &mut session) }.ok()?;
        read(&format!(r"{EXPLORER}\SessionInfo\{session}\VirtualDesktops"))
    })
}

/// A GUID as stored in binary (Data1..Data3 little-endian, Data4 as bytes).
pub fn guid_from_bytes(bytes: &[u8]) -> Option<GUID> {
    let b: &[u8; 16] = bytes.try_into().ok()?;
    Some(GUID {
        data1: u32::from_le_bytes([b[0], b[1], b[2], b[3]]),
        data2: u16::from_le_bytes([b[4], b[5]]),
        data3: u16::from_le_bytes([b[6], b[7]]),
        data4: [b[8], b[9], b[10], b[11], b[12], b[13], b[14], b[15]],
    })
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

/// Test tool: how long each explorer call takes (ms), on this thread.
#[doc(hidden)]
pub fn bench(window: u64) -> String {
    let t = Instant::now();
    let Some(manager) = manager() else { return "IVirtualDesktopManager unavailable".into() };
    let created = t.elapsed().as_millis();
    let t = Instant::now();
    let on = on_current(&manager, hwnd(window));
    let check = t.elapsed().as_millis();
    let t = Instant::now();
    let on_again = on_current(&manager, hwnd(window));
    let check_again = t.elapsed().as_millis();
    let t = Instant::now();
    let id = desktop_of(&manager, hwnd(window));
    let desktop = t.elapsed().as_millis();
    let t = Instant::now();
    let registry = registry_current_desktop();
    let reg = t.elapsed().as_millis();
    format!("create={created}ms on_current={on:?} {check}ms again={on_again:?} {check_again}ms desktop={id:?} {desktop}ms registry={registry:?} {reg}ms")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn explorers_binary_desktop_id_reads_as_the_guid_explorer_reports() {
        // Read on Windows 11 26300: the registry bytes, and the id IVirtualDesktopManager gave for a
        // window on that desktop.
        let bytes = [0xE4, 0x67, 0x0C, 0x0B, 0x08, 0x94, 0x4B, 0x47, 0xAF, 0xF9, 0x73, 0xAD, 0x25, 0x8C, 0x63, 0x95];
        assert_eq!(format!("{:?}", guid_from_bytes(&bytes).unwrap()), "0B0C67E4-9408-474B-AFF9-73AD258C6395");
        assert!(guid_from_bytes(&bytes[..15]).is_none());
    }
}
