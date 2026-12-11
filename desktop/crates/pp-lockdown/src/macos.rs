//! macOS lock: kiosk presentation options (no Dock, no menu bar, no Cmd+Tab process switching,
//! no Force Quit, no log-out, no hiding), the exam window at screen-saver level and activated
//! again whenever another app takes over, and a CGEventTap for the shortcuts the kiosk options
//! leave (Spotlight, screenshots, Mission Control, Spaces, Launchpad: [`crate::keys::classify_mac`]).
//!
//! The event tap needs the Accessibility permission. Without it the kiosk part still engages,
//! the system permission prompt is shown once, the tap is retried every 30 s, and the server is
//! told the lock is partial (`unavailable` / `hook_refused`: the wire vocabulary has no
//! `permission_missing`).
//!
//! UNTESTED ON A REAL MAC: compile-checked only (cargo check --target aarch64-apple-darwin).
//!
//! Never trapped: the tick releases everything when the GUI heartbeat stops for 3 s; if the main
//! thread itself hangs for 20 s while locked the process exits (macOS drops the presentation
//! options and the tap with the process).

use std::collections::{HashSet, VecDeque};
use std::ffi::c_void;
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::atomic::{AtomicBool, AtomicPtr, AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::time::{Duration, Instant};

use objc2::runtime::{AnyObject, Bool};
use objc2::{class, msg_send};
use serde_json::{json, Value};

use crate::keys::classify_mac;
use crate::tally::{Note, Tally, MAX_PENDING};
use crate::{Backend, Policy, Stop, Unavailable};

type CFTypeRef = *const c_void;
type CFMachPortRef = *mut c_void;
type CFRunLoopRef = *mut c_void;
type CGEventRef = *mut c_void;
type TapCallback = extern "C" fn(proxy: *mut c_void, kind: u32, event: CGEventRef, user: *mut c_void) -> CGEventRef;

#[link(name = "CoreGraphics", kind = "framework")]
extern "C" {
    fn CGEventTapCreate(tap: u32, place: u32, options: u32, events: u64, callback: TapCallback, user: *mut c_void) -> CFMachPortRef;
    fn CGEventTapEnable(tap: CFMachPortRef, enable: bool);
    fn CGEventGetIntegerValueField(event: CGEventRef, field: u32) -> i64;
    fn CGEventGetFlags(event: CGEventRef) -> u64;
}

#[link(name = "CoreFoundation", kind = "framework")]
extern "C" {
    static kCFRunLoopCommonModes: CFTypeRef;
    static kCFBooleanTrue: CFTypeRef;
    static kCFTypeDictionaryKeyCallBacks: u8;
    static kCFTypeDictionaryValueCallBacks: u8;
    fn CFMachPortCreateRunLoopSource(alloc: CFTypeRef, port: CFMachPortRef, order: isize) -> CFTypeRef;
    fn CFMachPortInvalidate(port: CFMachPortRef);
    fn CFRunLoopGetCurrent() -> CFRunLoopRef;
    fn CFRunLoopAddSource(run_loop: CFRunLoopRef, source: CFTypeRef, mode: CFTypeRef);
    fn CFRunLoopRun();
    fn CFRunLoopStop(run_loop: CFRunLoopRef);
    fn CFRelease(object: CFTypeRef);
    fn CFDictionaryCreate(alloc: CFTypeRef, keys: *const CFTypeRef, values: *const CFTypeRef, count: isize, key_callbacks: *const u8, value_callbacks: *const u8) -> CFTypeRef;
}

#[link(name = "ApplicationServices", kind = "framework")]
extern "C" {
    static kAXTrustedCheckOptionPrompt: CFTypeRef;
    fn AXIsProcessTrusted() -> bool;
    fn AXIsProcessTrustedWithOptions(options: CFTypeRef) -> bool;
}

extern "C" {
    static _dispatch_main_q: u8;
    fn dispatch_async_f(queue: *const u8, context: *mut c_void, work: extern "C" fn(*mut c_void));
    fn pthread_main_np() -> i32;
}

const KCG_SESSION_EVENT_TAP: u32 = 1;
const KCG_HEAD_INSERT: u32 = 0;
const KCG_TAP_DEFAULT: u32 = 0;
const KEY_DOWN: u32 = 10;
const KEY_UP: u32 = 11;
const TAP_DISABLED_BY_TIMEOUT: u32 = 0xFFFF_FFFE;
const TAP_DISABLED_BY_USER: u32 = 0xFFFF_FFFF;
const KEYCODE_FIELD: u32 = 9;

/// NSApplicationPresentationOptions: HideDock | HideMenuBar | DisableAppleMenu |
/// DisableProcessSwitching | DisableForceQuit | DisableSessionTermination | DisableHideApplication.
const KIOSK: usize = 2 | 8 | 16 | 32 | 64 | 128 | 256;
const SCREEN_SAVER_LEVEL: isize = 1000;
const HUNG_RELEASE_S: f64 = 3.0;
const MAIN_THREAD_HUNG_S: f64 = 20.0;
const TAP_RETRY_S: u64 = 30;

/// Run `f` on the main thread (directly when already there) and wait up to `timeout`.
fn on_main<T: Send + 'static>(f: impl FnOnce() -> T + Send + 'static, timeout: Duration) -> Option<T> {
    if unsafe { pthread_main_np() } != 0 {
        return Some(f());
    }
    extern "C" fn trampoline(context: *mut c_void) {
        let job: Box<Box<dyn FnOnce()>> = unsafe { Box::from_raw(context as *mut Box<dyn FnOnce()>) };
        let _ = catch_unwind(AssertUnwindSafe(job));
    }
    let (tx, rx) = mpsc::channel();
    let job: Box<dyn FnOnce()> = Box::new(move || {
        let _ = tx.send(f());
    });
    unsafe { dispatch_async_f(&_dispatch_main_q, Box::into_raw(Box::new(job)) as *mut c_void, trampoline) };
    rx.recv_timeout(timeout).ok()
}

struct Shared {
    started: Instant,
    heartbeat: AtomicU64,
    main_tick: AtomicU64,
    active: AtomicBool,
    pending: Mutex<VecDeque<Note>>,
    swallowed: Mutex<HashSet<u16>>,
    tap: AtomicPtr<c_void>,
    run_loop: AtomicPtr<c_void>,
    tap_refused: AtomicBool,
    stopped: Mutex<Option<Stop>>,
    window: u64,
    previous_options: AtomicU64,
    previous_level: AtomicU64,
}

impl Shared {
    fn now(&self) -> f64 {
        self.started.elapsed().as_secs_f64()
    }
    fn note(&self, note: Note) {
        if let Ok(mut pending) = self.pending.lock() {
            if pending.len() < MAX_PENDING {
                pending.push_back(note);
            }
        }
    }
}

extern "C" fn tap_callback(_proxy: *mut c_void, kind: u32, event: CGEventRef, user: *mut c_void) -> CGEventRef {
    let result = catch_unwind(AssertUnwindSafe(|| {
        let shared = unsafe { &*(user as *const Shared) };
        if kind == TAP_DISABLED_BY_TIMEOUT || kind == TAP_DISABLED_BY_USER {
            let tap = shared.tap.load(Ordering::SeqCst);
            if !tap.is_null() && shared.active.load(Ordering::SeqCst) {
                unsafe { CGEventTapEnable(tap, true) };
            }
            return event;
        }
        if !shared.active.load(Ordering::SeqCst) || (kind != KEY_DOWN && kind != KEY_UP) {
            return event;
        }
        let keycode = unsafe { CGEventGetIntegerValueField(event, KEYCODE_FIELD) } as u16;
        let mut swallowed = match shared.swallowed.lock() {
            Ok(s) => s,
            Err(_) => return event,
        };
        if kind == KEY_UP {
            return if swallowed.remove(&keycode) { std::ptr::null_mut() } else { event };
        }
        match classify_mac(keycode, unsafe { CGEventGetFlags(event) }) {
            Some(reason) => {
                if swallowed.insert(keycode) {
                    shared.note(Note::Blocked(reason));
                }
                std::ptr::null_mut()
            }
            None => event,
        }
    }));
    result.unwrap_or(event)
}

/// The tap thread: create the tap (retrying while the permission is missing), run its loop.
fn tap_thread(shared: Arc<Shared>) {
    let mut prompted = false;
    while shared.active.load(Ordering::SeqCst) {
        if unsafe { AXIsProcessTrusted() } {
            let mask = (1u64 << KEY_DOWN) | (1u64 << KEY_UP);
            let user = Arc::as_ptr(&shared) as *mut c_void;
            let tap = unsafe { CGEventTapCreate(KCG_SESSION_EVENT_TAP, KCG_HEAD_INSERT, KCG_TAP_DEFAULT, mask, tap_callback, user) };
            if !tap.is_null() {
                unsafe {
                    let source = CFMachPortCreateRunLoopSource(std::ptr::null(), tap, 0);
                    let run_loop = CFRunLoopGetCurrent();
                    CFRunLoopAddSource(run_loop, source, kCFRunLoopCommonModes);
                    shared.tap.store(tap, Ordering::SeqCst);
                    shared.run_loop.store(run_loop, Ordering::SeqCst);
                    CGEventTapEnable(tap, true);
                    if shared.active.load(Ordering::SeqCst) {
                        CFRunLoopRun();
                    }
                    shared.tap.store(std::ptr::null_mut(), Ordering::SeqCst);
                    shared.run_loop.store(std::ptr::null_mut(), Ordering::SeqCst);
                    CGEventTapEnable(tap, false);
                    CFMachPortInvalidate(tap);
                    CFRelease(source);
                    CFRelease(tap);
                }
                return;
            }
        } else if !prompted {
            prompted = true;
            unsafe {
                let keys = [kAXTrustedCheckOptionPrompt];
                let values = [kCFBooleanTrue];
                let options = CFDictionaryCreate(std::ptr::null(), keys.as_ptr(), values.as_ptr(), 1, &kCFTypeDictionaryKeyCallBacks, &kCFTypeDictionaryValueCallBacks);
                AXIsProcessTrustedWithOptions(options);
                CFRelease(options);
            }
        }
        shared.tap_refused.store(true, Ordering::SeqCst);
        for _ in 0..TAP_RETRY_S {
            if !shared.active.load(Ordering::SeqCst) {
                return;
            }
            std::thread::sleep(Duration::from_secs(1));
        }
    }
}

fn app() -> *mut AnyObject {
    unsafe { msg_send![class!(NSApplication), sharedApplication] }
}

/// An invalid combination raises an Objective-C exception: never let it reach Rust.
fn set_presentation_options(app: *mut AnyObject, options: usize) -> bool {
    #[cfg(feature = "objc-exceptions")]
    unsafe {
        objc2::exception::catch(AssertUnwindSafe(|| {
            let _: () = msg_send![app, setPresentationOptions: options];
        }))
        .is_ok()
    }
    #[cfg(not(feature = "objc-exceptions"))]
    unsafe {
        let _: () = msg_send![app, setPresentationOptions: options];
        true
    }
}

/// Main thread: kiosk options, screen-saver level, activate.
fn engage_on_main(shared: &Shared) -> bool {
    let app = app();
    let window = shared.window as *mut AnyObject;
    if app.is_null() || window.is_null() {
        return false;
    }
    unsafe {
        let previous: usize = msg_send![app, presentationOptions];
        shared.previous_options.store(previous as u64, Ordering::SeqCst);
        let level: isize = msg_send![window, level];
        shared.previous_level.store(level as u64, Ordering::SeqCst);
        if !set_presentation_options(app, KIOSK) {
            return false;
        }
        let _: () = msg_send![window, setLevel: SCREEN_SAVER_LEVEL];
        let _: () = msg_send![app, activateIgnoringOtherApps: Bool::YES];
        let _: () = msg_send![window, makeKeyAndOrderFront: std::ptr::null::<AnyObject>()];
    }
    true
}

/// Main thread: back to how it was.
fn release_on_main(shared: &Shared) {
    let app = app();
    let window = shared.window as *mut AnyObject;
    unsafe {
        if !app.is_null() {
            set_presentation_options(app, shared.previous_options.load(Ordering::SeqCst) as usize);
        }
        if !window.is_null() {
            let level = shared.previous_level.load(Ordering::SeqCst) as isize;
            let _: () = msg_send![window, setLevel: level];
        }
    }
}

/// Main thread, every 250 ms: another app active means the exam window is brought back.
fn tick_on_main(shared: &Shared, lost: &mut bool) {
    shared.main_tick.store(shared.now().to_bits(), Ordering::SeqCst);
    let app = app();
    if app.is_null() {
        return;
    }
    let active: Bool = unsafe { msg_send![app, isActive] };
    if active.as_bool() {
        *lost = false;
        return;
    }
    if !*lost {
        *lost = true;
        shared.note(Note::Returned);
    }
    let window = shared.window as *mut AnyObject;
    unsafe {
        let _: () = msg_send![app, activateIgnoringOtherApps: Bool::YES];
        if !window.is_null() {
            let _: () = msg_send![window, makeKeyAndOrderFront: std::ptr::null::<AnyObject>()];
        }
    }
}

pub struct MacBackend {
    shared: Option<Arc<Shared>>,
    started: Instant,
    tally: Tally,
    reported_partial: bool,
}

impl MacBackend {
    pub fn new() -> Self {
        MacBackend { shared: None, started: Instant::now(), tally: Tally::new(false), reported_partial: false }
    }

    fn take_pending(&mut self) {
        if let Some(shared) = &self.shared {
            let notes: Vec<Note> = shared.pending.lock().map(|mut p| p.drain(..).collect()).unwrap_or_default();
            for note in notes {
                self.tally.add(note);
            }
        }
    }

    fn finish(&mut self) {
        self.take_pending();
        let Some(shared) = self.shared.take() else { return };
        shared.active.store(false, Ordering::SeqCst);
        let run_loop = shared.run_loop.load(Ordering::SeqCst);
        if !run_loop.is_null() {
            unsafe { CFRunLoopStop(run_loop) };
        }
        let main = shared.clone();
        on_main(move || release_on_main(&main), Duration::from_secs(1));
    }
}

impl Default for MacBackend {
    fn default() -> Self {
        Self::new()
    }
}

impl Backend for MacBackend {
    fn engage(&mut self, window: u64, _policy: &Policy) -> Result<(), Unavailable> {
        self.finish();
        let shared = Arc::new(Shared {
            started: Instant::now(),
            heartbeat: AtomicU64::new(0f64.to_bits()),
            main_tick: AtomicU64::new(0f64.to_bits()),
            active: AtomicBool::new(true),
            pending: Mutex::new(VecDeque::new()),
            swallowed: Mutex::new(HashSet::new()),
            tap: AtomicPtr::new(std::ptr::null_mut()),
            run_loop: AtomicPtr::new(std::ptr::null_mut()),
            tap_refused: AtomicBool::new(false),
            stopped: Mutex::new(None),
            window,
            previous_options: AtomicU64::new(0),
            previous_level: AtomicU64::new(0),
        });
        let main = shared.clone();
        match on_main(move || engage_on_main(&main), Duration::from_secs(2)) {
            Some(true) => {}
            _ => {
                shared.active.store(false, Ordering::SeqCst);
                let main = shared.clone();
                on_main(move || release_on_main(&main), Duration::from_secs(1));
                return Err(Unavailable::HookRefused);
            }
        }
        let tap = shared.clone();
        let _ = std::thread::Builder::new().name("exam-lockdown-tap".into()).spawn(move || tap_thread(tap));
        // Tick: foreground on the main thread, heartbeat watchdog, hung-main-thread watchdog.
        let tick = shared.clone();
        let _ = std::thread::Builder::new().name("exam-lockdown-tick".into()).spawn(move || {
            let lost = Arc::new(Mutex::new(false));
            while tick.active.load(Ordering::SeqCst) {
                std::thread::sleep(Duration::from_millis(250));
                let now = tick.now();
                if now - f64::from_bits(tick.heartbeat.load(Ordering::SeqCst)) > HUNG_RELEASE_S {
                    *tick.stopped.lock().unwrap_or_else(|e| e.into_inner()) = Some(Stop { reason: "not_responding", unavailable: None });
                    tick.active.store(false, Ordering::SeqCst);
                    let run_loop = tick.run_loop.load(Ordering::SeqCst);
                    if !run_loop.is_null() {
                        unsafe { CFRunLoopStop(run_loop) };
                    }
                    let main = tick.clone();
                    on_main(move || release_on_main(&main), Duration::from_secs(1));
                    return;
                }
                if now - f64::from_bits(tick.main_tick.load(Ordering::SeqCst)) > MAIN_THREAD_HUNG_S && now > MAIN_THREAD_HUNG_S {
                    eprintln!("exam lockdown: the main thread stopped answering while locked; exiting");
                    std::process::abort();
                }
                let (main, lost) = (tick.clone(), lost.clone());
                on_main(move || tick_on_main(&main, &mut lost.lock().unwrap()), Duration::from_millis(200));
            }
        });
        self.shared = Some(shared);
        self.reported_partial = false;
        Ok(())
    }

    fn release(&mut self) {
        self.finish();
    }

    fn drain(&mut self, force: bool) -> Vec<Value> {
        let now = self.started.elapsed().as_secs_f64();
        let mut events = Vec::new();
        if let Some(shared) = &self.shared {
            shared.heartbeat.store(shared.now().to_bits(), Ordering::SeqCst);
            if shared.tap_refused.load(Ordering::SeqCst) && !self.reported_partial {
                // Kiosk mode is on, but the keyboard tap is not (no Accessibility permission).
                self.reported_partial = true;
                events.push(json!({"action": "unavailable", "reason": Unavailable::HookRefused.reason()}));
            }
        }
        self.take_pending();
        events.extend(self.tally.flush(now, force));
        events
    }

    fn stopped(&mut self) -> Option<Stop> {
        let stop = self.shared.as_ref()?.stopped.lock().ok()?.take()?;
        self.finish();
        Some(stop)
    }
}

impl Drop for MacBackend {
    fn drop(&mut self) {
        self.finish();
    }
}
