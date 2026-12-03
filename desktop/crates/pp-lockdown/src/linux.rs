//! Linux lock (X11): an active keyboard + pointer grab on the exam window through GDK, so the
//! window manager never sees its shortcuts (Alt+Tab, Super, Ctrl+Alt+arrows, Print, ...) and no
//! click reaches another window; the exam window is kept full screen, above and active.
//!
//! The grab is made with GTK's own X connection (on the GTK main thread), so the exam page keeps
//! receiving keys normally (`owner_events`); the window's key handler names and swallows the
//! shortcuts ([`crate::keys::classify_x11`]).
//!
//! Wayland: compositors allow no global grab, so the lock reports `unsupported_platform`
//! honestly (also under XWayland, where the compositor's own shortcuts still work). Managed
//! Linux exam machines can run the app in a kiosk compositor (`cage`, `gnome-kiosk`) instead.
//!
//! Never trapped: the GTK tick releases the grab when the GUI heartbeat stops for 3 s; a
//! watchdog thread ends the process if the GTK main thread itself hangs for 20 s while grabbed
//! (a hung GTK thread would otherwise hold the X grab forever). A crash or kill ends the X
//! connection, and the X server drops the grab with it.

use std::cell::RefCell;
use std::collections::{HashSet, VecDeque};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::time::{Duration, Instant};

use glib::translate::from_glib_none;
use glib::ControlFlow;
use gtk::prelude::*;
use serde_json::Value;

use crate::keys::classify_x11;
use crate::tally::{Note, Tally, MAX_PENDING};
use crate::{Backend, Policy, Stop, Unavailable};

const HUNG_RELEASE_S: f64 = 3.0;
const MAIN_THREAD_HUNG_S: f64 = 20.0;
/// A grab that cannot be taken back for this long means the lock stopped working.
const GRAB_LOST_S: f64 = 5.0;
const TICK_MS: u64 = 100;

/// Whether this session can have a global grab at all.
pub fn session_is_wayland() -> bool {
    let wayland_type = std::env::var("XDG_SESSION_TYPE").map(|t| t.eq_ignore_ascii_case("wayland")).unwrap_or(false);
    let wayland_display = std::env::var("WAYLAND_DISPLAY").map(|d| !d.is_empty()).unwrap_or(false);
    wayland_type || wayland_display
}

struct Shared {
    started: Instant,
    heartbeat: AtomicU64,
    gtk_tick: AtomicU64,
    pending: Mutex<VecDeque<Note>>,
    active: AtomicBool,
    stopped: Mutex<Option<Stop>>,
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
    fn load(cell: &AtomicU64) -> f64 {
        f64::from_bits(cell.load(Ordering::SeqCst))
    }
}

/// The GTK-thread side of one engaged period.
struct GtkLock {
    window: gtk::Window,
    seat: gdk::Seat,
    handlers: Vec<glib::SignalHandlerId>,
    tick: Option<glib::SourceId>,
}

thread_local! {
    static LOCK: RefCell<Option<GtkLock>> = const { RefCell::new(None) };
}

fn grab(window: &gtk::Window, seat: &gdk::Seat) -> bool {
    let Some(gdk_window) = window.window() else { return false };
    let status = seat.grab(&gdk_window, gdk::SeatCapabilities::KEYBOARD | gdk::SeatCapabilities::ALL_POINTING, true, None, None, None);
    status == gdk::GrabStatus::Success
}

fn grabbed(window: &gtk::Window, seat: &gdk::Seat) -> bool {
    let display = window.display();
    seat.keyboard().map(|k| display.device_is_grabbed(&k)).unwrap_or(false)
}

extern "C" {
    /// libgdk-3 (gdkx11.h): a current X server timestamp, so the window manager's focus-stealing
    /// prevention accepts the activation request.
    fn gdk_x11_get_server_time(window: *mut gdk::ffi::GdkWindow) -> u32;
}

/// Whether the window manager's active window (`_NET_ACTIVE_WINDOW`) is the exam window. GTK's own
/// `is_active` ignores focus changes made while our grab is held (NotifyWhileGrabbed), so a
/// launched app taking the focus would go unnoticed.
fn wm_active(window: &gtk::Window) -> bool {
    use glib::translate::ToGlibPtr;
    let Some(ours) = window.window() else { return false };
    let ours_ptr: *mut gdk::ffi::GdkWindow = ours.to_glib_none().0;
    unsafe {
        let screen: *mut gdk::ffi::GdkScreen = ours.screen().to_glib_none().0;
        let active = gdk::ffi::gdk_screen_get_active_window(screen);
        if active.is_null() {
            return window.is_active(); // the window manager does not say: trust GTK
        }
        let same = active == ours_ptr;
        glib::gobject_ffi::g_object_unref(active as *mut glib::gobject_ffi::GObject);
        same
    }
}

/// Ask the window manager to activate the exam window again, with a current server timestamp.
fn activate(window: &gtk::Window) {
    use glib::translate::ToGlibPtr;
    let Some(ours) = window.window() else { return };
    let time = unsafe { gdk_x11_get_server_time(ours.to_glib_none().0) };
    window.present_with_time(time);
    ours.focus(time);
}

/// GTK thread: the tick source ended by itself (returned Break); never remove it again.
fn tick_ended() {
    LOCK.with(|cell| {
        if let Some(lock) = cell.borrow_mut().as_mut() {
            lock.tick = None;
        }
    });
}

/// GTK thread: undo everything. Idempotent.
fn release_on_main() {
    let lock = LOCK.with(|cell| cell.borrow_mut().take());
    if let Some(mut lock) = lock {
        if let Some(tick) = lock.tick.take() {
            tick.remove();
        }
        for handler in lock.handlers.drain(..) {
            lock.window.disconnect(handler);
        }
        lock.seat.ungrab();
        lock.window.set_keep_above(false);
        lock.window.display().flush();
    }
}

fn engage_on_main(ptr: u64, shared: Arc<Shared>) -> Result<(), Unavailable> {
    release_on_main();
    if ptr == 0 {
        return Err(Unavailable::HookFailed);
    }
    let window: gtk::Window = unsafe { from_glib_none(ptr as *mut gtk::ffi::GtkWindow) };
    let display = window.display();
    if display.type_().name() != "GdkX11Display" {
        return Err(Unavailable::UnsupportedPlatform);
    }
    let Some(seat) = display.default_seat() else { return Err(Unavailable::HookFailed) };
    window.set_keep_above(true);
    window.fullscreen();
    window.present();
    if !grab(&window, &seat) {
        return Err(Unavailable::HookRefused);
    }

    let swallowed: std::rc::Rc<RefCell<HashSet<u32>>> = Default::default();
    let mut handlers = Vec::new();
    let (press_shared, press_swallowed) = (shared.clone(), swallowed.clone());
    handlers.push(window.connect_key_press_event(move |_, event| {
        let keysym = *event.keyval();
        match classify_x11(keysym, event.state().bits()) {
            Some(reason) => {
                // Auto-repeat of a held key counts once.
                if press_swallowed.borrow_mut().insert(keysym) {
                    press_shared.note(Note::Blocked(reason));
                }
                glib::Propagation::Stop
            }
            None => glib::Propagation::Proceed,
        }
    }));
    let release_swallowed = swallowed.clone();
    handlers.push(window.connect_key_release_event(move |_, event| {
        if release_swallowed.borrow_mut().remove(&*event.keyval()) {
            glib::Propagation::Stop
        } else {
            glib::Propagation::Proceed
        }
    }));

    let tick_shared = shared.clone();
    let tick_window = window.clone();
    let tick_seat = seat.clone();
    let mut lost_since: Option<f64> = None;
    let mut ungrabbed_since: Option<f64> = None;
    let mut next_regrab = 0.0;
    let tick = glib::timeout_add_local(Duration::from_millis(TICK_MS), move || {
        let shared = &tick_shared;
        let now = shared.now();
        shared.gtk_tick.store(now.to_bits(), Ordering::SeqCst);
        if !shared.active.load(Ordering::SeqCst) {
            tick_ended();
            return ControlFlow::Break;
        }
        // Watchdog: the app's heartbeat stopped. Release by ourselves; the controller engages
        // again when it answers.
        if now - Shared::load(&shared.heartbeat) > HUNG_RELEASE_S {
            *shared.stopped.lock().unwrap_or_else(|e| e.into_inner()) = Some(Stop { reason: "not_responding", unavailable: None });
            shared.active.store(false, Ordering::SeqCst);
            // Not from inside this closure's own source: release on the next idle.
            tick_ended();
            glib::idle_add_local_once(release_on_main);
            return ControlFlow::Break;
        }
        // Foreground: another window became active (a notification, a launcher).
        if !wm_active(&tick_window) {
            if lost_since.is_none() {
                lost_since = Some(now);
                shared.note(Note::Returned);
            }
            tick_window.set_keep_above(true);
            activate(&tick_window);
        } else {
            lost_since = None;
        }
        // The grab: taken back whenever it was broken (another client's grab, unmap).
        if now >= next_regrab {
            next_regrab = now + 0.5;
            if !grabbed(&tick_window, &tick_seat) {
                if !tick_window.is_fullscreen_hint() {
                    tick_window.fullscreen();
                }
                tick_window.set_keep_above(true);
                if grab(&tick_window, &tick_seat) {
                    ungrabbed_since = None;
                } else {
                    let since = *ungrabbed_since.get_or_insert(now);
                    if now - since > GRAB_LOST_S {
                        *shared.stopped.lock().unwrap_or_else(|e| e.into_inner()) =
                            Some(Stop { reason: "hook_removed", unavailable: Some(Unavailable::HookRemoved) });
                        shared.active.store(false, Ordering::SeqCst);
                        tick_ended();
                        glib::idle_add_local_once(release_on_main);
                        return ControlFlow::Break;
                    }
                }
            } else {
                ungrabbed_since = None;
            }
        }
        ControlFlow::Continue
    });
    LOCK.with(|cell| *cell.borrow_mut() = Some(GtkLock { window, seat, handlers, tick: Some(tick) }));
    Ok(())
}

/// Window helper used by the GTK `is_fullscreen` check (GTK 3 has no getter on older versions).
trait FullscreenHint {
    fn is_fullscreen_hint(&self) -> bool;
}
impl FullscreenHint for gtk::Window {
    fn is_fullscreen_hint(&self) -> bool {
        self.window().map(|w| w.state().contains(gdk::WindowState::FULLSCREEN)).unwrap_or(false)
    }
}

fn on_main<T: Send + 'static>(f: impl FnOnce() -> T + Send + 'static, timeout: Duration) -> Option<T> {
    let (tx, rx) = mpsc::channel();
    glib::MainContext::default().invoke(move || {
        let _ = tx.send(f());
    });
    rx.recv_timeout(timeout).ok()
}

pub struct LinuxBackend {
    shared: Option<Arc<Shared>>,
    started: Instant,
    tally: Tally,
}

impl LinuxBackend {
    pub fn new() -> Self {
        LinuxBackend { shared: None, started: Instant::now(), tally: Tally::new(false) }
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
        if let Some(shared) = self.shared.take() {
            shared.active.store(false, Ordering::SeqCst);
            on_main(release_on_main, Duration::from_secs(1));
        }
    }
}

impl Default for LinuxBackend {
    fn default() -> Self {
        Self::new()
    }
}

impl Backend for LinuxBackend {
    fn engage(&mut self, window: u64, _policy: &Policy) -> Result<(), Unavailable> {
        self.finish();
        if session_is_wayland() {
            return Err(Unavailable::UnsupportedPlatform);
        }
        let started = Instant::now();
        let shared = Arc::new(Shared {
            started,
            heartbeat: AtomicU64::new(0f64.to_bits()),
            gtk_tick: AtomicU64::new(0f64.to_bits()),
            pending: Mutex::new(VecDeque::new()),
            active: AtomicBool::new(true),
            stopped: Mutex::new(None),
        });
        let main_shared = shared.clone();
        match on_main(move || engage_on_main(window, main_shared), Duration::from_secs(2)) {
            Some(Ok(())) => {}
            Some(Err(why)) => {
                shared.active.store(false, Ordering::SeqCst);
                on_main(release_on_main, Duration::from_secs(1));
                return Err(why);
            }
            None => {
                shared.active.store(false, Ordering::SeqCst);
                return Err(Unavailable::HookRefused);
            }
        }
        // The GTK thread itself must keep answering while it holds the grab.
        let watch = shared.clone();
        let _ = std::thread::Builder::new().name("exam-lockdown-watchdog".into()).spawn(move || {
            while watch.active.load(Ordering::SeqCst) {
                std::thread::sleep(Duration::from_secs(1));
                let silent = watch.now() - Shared::load(&watch.gtk_tick);
                if watch.active.load(Ordering::SeqCst) && silent > MAIN_THREAD_HUNG_S {
                    // The X server drops the grab with our connection: the machine is usable again.
                    eprintln!("exam lockdown: the window thread stopped answering while the keyboard was grabbed; exiting");
                    std::process::abort();
                }
            }
        });
        self.shared = Some(shared);
        Ok(())
    }

    fn release(&mut self) {
        self.finish();
    }

    fn drain(&mut self, force: bool) -> Vec<Value> {
        let now = self.started.elapsed().as_secs_f64();
        if let Some(shared) = &self.shared {
            shared.heartbeat.store(shared.now().to_bits(), Ordering::SeqCst);
        }
        self.take_pending();
        self.tally.flush(now, force)
    }

    fn stopped(&mut self) -> Option<Stop> {
        let stop = self.shared.as_ref()?.stopped.lock().ok()?.take()?;
        self.finish();
        Some(stop)
    }
}

impl Drop for LinuxBackend {
    fn drop(&mut self) {
        self.finish();
    }
}

/// The handle the app passes to [`Backend::engage`] for a GTK window.
pub fn gtk_window_handle(window: &impl IsA<gtk::Window>) -> u64 {
    use glib::translate::ToGlibPtr;
    let ptr: *mut gtk::ffi::GtkWindow = window.as_ref().to_glib_none().0;
    ptr as u64
}
