//! The hook-thread lock (lockdown-spec sections 3-6): a keyboard hook on its own thread with its
//! own message loop, a 100 ms tick on that thread (watchdog, secure desktop, foreground, liveness
//! check, assistive replays, other monitors), and the GUI-side [`Backend`] calls.
//!
//! Every OS call is behind [`HookOs`], so this logic runs (and is tested) on any OS with a fake;
//! `windows.rs` is the real Win32 implementation.

use std::collections::VecDeque;
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc;
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;
use std::time::Duration;

use serde_json::Value;

use crate::keys::{Action, KeyFilter, OWN_INPUT};
use crate::tally::{Note, Tally, MAX_PENDING};
use crate::{Backend, Policy, Stop, Unavailable};

pub type KeyFn = Box<dyn FnMut(u32, bool, bool, usize) -> bool + Send>;
pub type TickFn = Box<dyn FnMut() -> bool + Send>;
pub type ReadyFn = Box<dyn FnOnce(bool, u32) + Send>;
pub type Clock = Arc<dyn Fn() -> f64 + Send + Sync>;

pub const TICK_MS: u32 = 100;
/// The GUI renews its heartbeat every 250 ms; this long without one and the hook thread releases
/// the lock by itself (`not_responding`), so a hung app never traps the candidate.
pub const HUNG_RELEASE_S: f64 = 3.0;
/// This many keyboard events in a row that the system processed but the hook never saw mean
/// Windows removed the hook (it does so silently when a hook exceeds `LowLevelHooksTimeout`).
pub const MISSED_KEYS_LIMIT: u32 = 4;
/// Re-assert topmost / re-cover the other monitors at most this often.
const TOPMOST_EVERY_S: f64 = 1.0;
const COVER_EVERY_S: f64 = 1.0;

/// The OS calls the hook lock makes (`windows::Win32` on Windows, a fake in tests).
pub trait HookOs: Send + Sync + 'static {
    /// Install the hook on the calling thread, call `ready`, then pump messages, calling `on_tick`
    /// every `tick_ms` until it returns false or `stop_loop` is called. Always unhooks on return.
    fn run_hook_loop(&self, on_key: KeyFn, on_tick: TickFn, tick_ms: u32, ready: ReadyFn);
    fn stop_loop(&self, thread_id: u32);
    fn foreground_window(&self) -> u64;
    fn window_pid(&self, window: u64) -> u32;
    fn force_foreground(&self, window: u64) -> bool;
    fn set_topmost(&self, window: u64, topmost: bool) -> bool;
    /// False while the secure desktop (Ctrl+Alt+Del, lock screen, UAC) has the input.
    fn input_desktop_is_default(&self) -> bool;
    fn send_keys(&self, chord: &[u32], extra: usize) -> bool;
    fn async_down(&self, vk: u32) -> bool;
    /// Hook thread: keyboard events in a row that the system processed (raw input) but the hook
    /// procedure never saw. 0 when the OS cannot tell.
    fn keys_missed_by_hook(&self) -> u32 {
        0
    }
    /// Engage-time protections (capture exclusion), undone by `unprotect`. GUI thread.
    fn protect(&self, _window: u64, _policy: &Policy) {}
    fn unprotect(&self, _window: u64) {}
    /// Hook thread, about once a second while the exam has the input: cover the other monitors.
    fn cover_other_monitors(&self, _window: u64) {}
    /// Hook thread: `window` kept the foreground although the exam window was forced back. If it
    /// is the shell's own UI (a flyout, the Start menu: above every topmost window and not
    /// yielding to SetForegroundWindow), dismiss it (Escape, marked as the app's own input).
    fn dismiss_shell_ui(&self, _window: u64) -> bool {
        false
    }
    /// Hook thread, every tick: whether `window` is on the virtual desktop the user is looking at.
    /// `None` when the OS cannot tell (no virtual desktops, the shell's service is unavailable).
    /// Must never block: Windows answers from the last check a worker made.
    fn window_on_current_desktop(&self, _window: u64) -> Option<bool> {
        None
    }
    /// Hook thread: move `window` (one of the app's own) onto the virtual desktop the user is
    /// looking at. Must never block (Windows: done on a worker).
    fn move_to_current_desktop(&self, _window: u64) -> bool {
        false
    }
}

/// A window that keeps the foreground this long despite being forced back is dismissed if it is
/// shell UI, at most once per this interval.
const STUBBORN_AFTER_S: f64 = 0.5;
/// No foreground window at all for this long, although the exam window is forced back every
/// tick, is a leave (a switch in progress settles well within it).
const NO_FOREGROUND_LEAVE_S: f64 = 1.0;
/// A leave is counted when it ends, or after this long: time for the (asynchronous) virtual desktop
/// check to say whether it was a switch to another desktop.
const CLASSIFY_LEAVE_S: f64 = 0.5;
const DISMISS_EVERY_S: f64 = 1.0;

/// Support diagnostics: `PHONE_PROCTOR_LOCKDOWN_TRACE=<file>` (or an existing
/// `%TEMP%/phone-proctor-lockdown-trace.log`) appends the lock's foreground losses and
/// liveness verdicts to that file (never which keys were typed). Off unless set.
pub(crate) fn trace(line: &str) {
    use std::io::Write;
    static PATH: std::sync::OnceLock<Option<String>> = std::sync::OnceLock::new();
    let path = PATH.get_or_init(|| {
        std::env::var("PHONE_PROCTOR_LOCKDOWN_TRACE").ok().or_else(|| {
            // Or a trace file someone created in the temp folder (the app may be started with a clean environment).
            let file = std::env::temp_dir().join("phone-proctor-lockdown-trace.log");
            file.exists().then(|| file.to_string_lossy().into_owned())
        })
    });
    if let Some(path) = path {
        if let Ok(mut file) = std::fs::OpenOptions::new().create(true).append(true).open(path) {
            let _ = writeln!(file, "{line}");
        }
    }
}

fn load(cell: &AtomicU64) -> f64 {
    f64::from_bits(cell.load(Ordering::SeqCst))
}
fn store(cell: &AtomicU64, value: f64) {
    cell.store(value.to_bits(), Ordering::SeqCst)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Exit {
    NotResponding,
    HookRemoved,
}

/// State shared by the GUI thread and the hook thread for one engaged period.
struct Shared {
    stop: AtomicBool,
    finished: AtomicBool,
    heartbeat: AtomicU64,
    pending: Mutex<VecDeque<Note>>,
    replays: Mutex<VecDeque<[u32; 2]>>,
    exit: Mutex<Option<Exit>>,
}

impl Shared {
    fn note(&self, note: Note) {
        if let Ok(mut pending) = self.pending.try_lock() {
            if pending.len() < MAX_PENDING {
                pending.push_back(note);
            }
        }
    }
}

struct Run {
    shared: Arc<Shared>,
    thread: Option<JoinHandle<()>>,
    thread_id: u32,
    done: mpsc::Receiver<()>,
}

pub struct Engine {
    os: Arc<dyn HookOs>,
    clock: Clock,
    own_pid: u32,
    pub log_only: bool,
    pub tick_ms: u32,
    pub hung_after_s: f64,
    pub start_timeout: Duration,
    run: Option<Run>,
    window: u64,
    tally: Tally,
}

impl Engine {
    pub fn new(os: Arc<dyn HookOs>, clock: Clock, own_pid: u32, log_only: bool) -> Self {
        Engine {
            os,
            clock,
            own_pid,
            log_only,
            tick_ms: TICK_MS,
            hung_after_s: HUNG_RELEASE_S,
            start_timeout: Duration::from_secs(2),
            run: None,
            window: 0,
            tally: Tally::new(log_only),
        }
    }

    pub fn engaged(&self) -> bool {
        self.run.is_some()
    }

    fn take_pending(&mut self) {
        if let Some(run) = &self.run {
            let notes: Vec<Note> = run.shared.pending.lock().map(|mut p| p.drain(..).collect()).unwrap_or_default();
            for note in notes {
                self.tally.add(note);
            }
        }
    }

    /// Stop the hook thread (if any), drop topmost and the protections. Never blocks for long.
    fn finish(&mut self) {
        self.take_pending();
        let Some(mut run) = self.run.take() else { return };
        run.shared.stop.store(true, Ordering::SeqCst);
        self.os.stop_loop(run.thread_id);
        // The hook thread unhooks within one message; a stuck one is left to the OS (it is
        // removed with the thread), never waited on forever.
        if run.done.recv_timeout(Duration::from_secs(1)).is_ok() {
            if let Some(thread) = run.thread.take() {
                let _ = thread.join();
            }
        }
        if !self.log_only && self.window != 0 {
            self.os.set_topmost(self.window, false);
        }
        self.os.unprotect(self.window);
        if let Ok(mut pending) = run.shared.pending.lock() {
            for note in pending.drain(..) {
                self.tally.add(note);
            }
        };
    }
}

impl Backend for Engine {
    fn engage(&mut self, window: u64, policy: &Policy) -> Result<(), Unavailable> {
        if self.run.is_some() {
            self.finish();
        }
        let now = (self.clock)();
        let shared = Arc::new(Shared {
            stop: AtomicBool::new(false),
            finished: AtomicBool::new(false),
            heartbeat: AtomicU64::new(now.to_bits()),
            pending: Mutex::new(VecDeque::new()),
            replays: Mutex::new(VecDeque::new()),
            exit: Mutex::new(None),
        });
        let (os, own_pid, log_only) = (self.os.clone(), self.own_pid, self.log_only);

        let fg_os = os.clone();
        let exam_foreground = Box::new(move || {
            let fg = fg_os.foreground_window();
            fg == window || (fg != 0 && fg_os.window_pid(fg) == own_pid)
        });
        let async_os = os.clone();
        let mut filter = KeyFilter::new(&policy.assistive, exam_foreground, Some(Box::new(move |vk| async_os.async_down(vk))));

        // The hook procedure's logic: decide and return, nothing else (no I/O, no SendInput).
        let key_shared = shared.clone();
        let on_key: KeyFn = Box::new(move |vk, down, alt, extra| {
            if key_shared.stop.load(Ordering::SeqCst) {
                return false;
            }
            let decision = filter.decide(vk, down, alt, extra);
            if !decision.reason.is_empty() {
                match decision.action {
                    Action::Block => key_shared.note(Note::Blocked(decision.reason)),
                    Action::Report => key_shared.note(Note::CtrlAltDel),
                    Action::Replay => {
                        if let (false, Some(chord)) = (log_only, decision.chord) {
                            if let Ok(mut replays) = key_shared.replays.try_lock() {
                                replays.push_back(chord);
                            }
                        }
                        key_shared.note(Note::Replayed(decision.reason));
                    }
                    Action::Pass => {}
                }
            }
            !log_only && matches!(decision.action, Action::Block | Action::Replay)
        });

        let on_tick = tick_fn(TickCtx {
            shared: shared.clone(),
            os: os.clone(),
            clock: self.clock.clone(),
            window,
            own_pid,
            log_only,
            hung_after_s: self.hung_after_s,
        });

        let (ready_tx, ready_rx) = mpsc::channel::<(bool, u32)>();
        let (done_tx, done_rx) = mpsc::channel::<()>();
        let thread_shared = shared.clone();
        let tick_ms = self.tick_ms;
        let thread = std::thread::Builder::new().name("exam-lockdown-hook".into()).spawn(move || {
            let ready: ReadyFn = Box::new(move |ok, thread_id| {
                let _ = ready_tx.send((ok, thread_id));
            });
            // A failure to install or a panic is an unavailable lock, never a crash.
            let _ = catch_unwind(AssertUnwindSafe(|| os.run_hook_loop(on_key, on_tick, tick_ms, ready)));
            thread_shared.finished.store(true, Ordering::SeqCst);
            let _ = done_tx.send(());
        });
        let Ok(thread) = thread else { return Err(Unavailable::HookFailed) };
        match ready_rx.recv_timeout(self.start_timeout) {
            Ok((true, thread_id)) => {
                self.run = Some(Run { shared, thread: Some(thread), thread_id, done: done_rx });
                self.window = window;
                if !self.log_only {
                    self.os.set_topmost(window, true);
                    self.os.force_foreground(window);
                    self.os.protect(window, policy);
                }
                Ok(())
            }
            Ok((false, thread_id)) => {
                shared.stop.store(true, Ordering::SeqCst);
                self.os.stop_loop(thread_id);
                Err(Unavailable::HookRefused)
            }
            Err(_) => {
                shared.stop.store(true, Ordering::SeqCst);
                Err(Unavailable::HookRefused)
            }
        }
    }

    fn release(&mut self) {
        self.finish();
    }

    fn drain(&mut self, force: bool) -> Vec<Value> {
        let now = (self.clock)();
        if let Some(run) = &self.run {
            store(&run.shared.heartbeat, now);
        }
        self.take_pending();
        self.tally.flush(now, force)
    }

    fn stopped(&mut self) -> Option<Stop> {
        let run = self.run.as_ref()?;
        if !run.shared.finished.load(Ordering::SeqCst) {
            return None;
        }
        let exit = *run.shared.exit.lock().unwrap_or_else(|e| e.into_inner());
        self.finish();
        Some(match exit {
            Some(Exit::NotResponding) => Stop { reason: "not_responding", unavailable: None },
            Some(Exit::HookRemoved) => Stop { reason: "hook_removed", unavailable: Some(Unavailable::HookRemoved) },
            None => Stop { reason: "hook_failed", unavailable: Some(Unavailable::HookFailed) },
        })
    }
}

impl Drop for Engine {
    fn drop(&mut self) {
        self.finish();
    }
}

struct TickCtx {
    shared: Arc<Shared>,
    os: Arc<dyn HookOs>,
    clock: Clock,
    window: u64,
    own_pid: u32,
    log_only: bool,
    hung_after_s: f64,
}

/// The 100 ms tick on the hook thread. Returns false to end the hook loop (which unhooks).
fn tick_fn(ctx: TickCtx) -> TickFn {
    let TickCtx { shared, os, clock, window, own_pid, log_only, hung_after_s } = ctx;
    let mut lost_since: Option<f64> = None;
    // The leave in progress: counted yet, and seen on another virtual desktop.
    let mut leave_noted = false;
    let mut leave_desktop = false;
    let mut no_foreground_since: Option<f64> = None;
    let mut secure = false;
    let mut next_topmost = 0.0;
    let mut next_cover = 0.0;
    let mut next_dismiss = 0.0;
    Box::new(move || {
        if shared.stop.load(Ordering::SeqCst) {
            return false;
        }
        let now = clock();
        let drop_topmost = |os: &Arc<dyn HookOs>| {
            if !log_only {
                os.set_topmost(window, false);
            }
        };
        let result = catch_unwind(AssertUnwindSafe(|| {
            // Watchdog: the GUI stopped answering. Release by ourselves; engage again when it answers.
            if now - load(&shared.heartbeat) > hung_after_s {
                *shared.exit.lock().unwrap_or_else(|e| e.into_inner()) = Some(Exit::NotResponding);
                drop_topmost(&os);
                return false;
            }
            // Foreground.
            if !os.input_desktop_is_default() {
                // Ctrl+Alt+Del, the lock screen or UAC: no app can block or leave it.
                if !secure {
                    secure = true;
                    shared.note(Note::SecureDesktop);
                }
            } else {
                secure = false;
                let fg = os.foreground_window();
                // A touchpad swipe to another virtual desktop is not a key the hook can swallow:
                // the exam window stays behind on the old desktop, where forcing it to the front
                // fails silently, and the foreground is often nothing at all.
                let off_desktop = os.window_on_current_desktop(window) == Some(false);
                let ours = fg == window || (fg != 0 && os.window_pid(fg) == own_pid);
                if fg == 0 {
                    no_foreground_since.get_or_insert(now);
                } else {
                    no_foreground_since = None;
                }
                let leave_note = |desktop: bool| if desktop { Note::VirtualDesktop } else { Note::Returned };
                if ours && !off_desktop {
                    // The exam window or one of the app's own dialogs (an invigilator warning).
                    if lost_since.is_some() && !leave_noted {
                        shared.note(leave_note(leave_desktop));
                    }
                    lost_since = None;
                    if !log_only && now >= next_topmost {
                        next_topmost = now + TOPMOST_EVERY_S;
                        os.set_topmost(window, true);
                    }
                    if !log_only && now >= next_cover {
                        next_cover = now + COVER_EVERY_S;
                        os.cover_other_monitors(window);
                    }
                } else {
                    // Another virtual desktop, or another app in front, is a leave at once. No
                    // foreground at all is a switch in progress, unless it lasts.
                    let no_foreground_for = no_foreground_since.map_or(0.0, |since| now - since);
                    if lost_since.is_none() && (off_desktop || fg != 0 || no_foreground_for >= NO_FOREGROUND_LEAVE_S) {
                        lost_since = Some(now);
                        leave_noted = false;
                        leave_desktop = false;
                        trace(&format!("foreground lost {now:.3} to {fg:#x} pid {} (other desktop: {off_desktop})", if fg == 0 { 0 } else { os.window_pid(fg) }));
                    }
                    if let Some(since) = lost_since {
                        // Counted once per leave: as a desktop switch if the check says so before
                        // it is counted (it answers a tick or two late).
                        leave_desktop |= off_desktop;
                        if !leave_noted && (leave_desktop || now - since >= CLASSIFY_LEAVE_S) {
                            leave_noted = true;
                            shared.note(leave_note(leave_desktop));
                        }
                    }
                    if !log_only {
                        if off_desktop {
                            // Onto the desktop the candidate is looking at, then to the front.
                            os.move_to_current_desktop(window);
                        }
                        os.force_foreground(window);
                        // Shell UI (a flyout above every topmost window) that will not yield.
                        let stubborn = lost_since.is_some_and(|since| now - since >= STUBBORN_AFTER_S);
                        if fg != 0 && stubborn && now >= next_dismiss {
                            next_dismiss = now + DISMISS_EVERY_S;
                            os.dismiss_shell_ui(fg);
                        }
                    }
                }
            }
            // Liveness: Windows silently removes a hook that times out. Keys the system processed
            // that never reached the hook mean it is gone (judged on the normal desktop only).
            if !secure {
                let missed = os.keys_missed_by_hook();
                if missed >= MISSED_KEYS_LIMIT {
                    trace(&format!("hook removed: {missed} keys bypassed it at {now:.3}"));
                    *shared.exit.lock().unwrap_or_else(|e| e.into_inner()) = Some(Exit::HookRemoved);
                    drop_topmost(&os);
                    return false;
                }
            }
            // Assistive replays: never from inside the hook procedure.
            let replays: Vec<[u32; 2]> = shared.replays.lock().map(|mut r| r.drain(..).collect()).unwrap_or_default();
            for chord in replays {
                os.send_keys(&chord, OWN_INPUT);
            }
            true
        }));
        result.unwrap_or(true)
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::keys::*;
    use std::collections::HashSet;

    const EXAM: u64 = 1001;
    const OTHER: u64 = 2002;
    const DIALOG: u64 = 3003;
    const OWN_PID: u32 = 10;
    const OTHER_PID: u32 = 20;
    const A: u32 = 0x41;

    #[derive(Default)]
    struct FakeState {
        refuse: bool,
        panic_on_install: bool,
        foreground: u64,
        topmost: Vec<(u64, bool)>,
        forced: Vec<u64>,
        sent: Vec<Vec<u32>>,
        desktop_default: bool,
        keys_down: HashSet<u32>,
        missed: u32,
        hooked: bool,
        installs: u32,
        unhooks: u32,
        stopped: bool,
        protected: Vec<u64>,
        unprotected: Vec<u64>,
        covers: u32,
        fail_loop: bool,
        stubborn: bool,
        /// The next this many forces fail (the app keeps the foreground for now).
        fail_forces: u32,
        dismissed: Vec<u64>,
        /// Virtual desktops: `None` when the fake OS has none (it cannot tell).
        current_desktop: Option<u32>,
        /// The virtual desktop the exam window is on.
        exam_desktop: u32,
        moved: Vec<u64>,
        /// The next this many desktop checks cannot tell yet (the worker answers a tick or two late).
        unknown_checks: u32,
    }

    /// Stands in for user32: records every call; the hook loop blocks until stopped like the real one.
    struct FakeOs {
        state: Mutex<FakeState>,
        on_key: Mutex<Option<KeyFn>>,
        on_tick: Mutex<Option<TickFn>>,
        wake: std::sync::Condvar,
    }

    impl FakeOs {
        fn new() -> Arc<FakeOs> {
            Arc::new(FakeOs {
                state: Mutex::new(FakeState { foreground: EXAM, desktop_default: true, ..FakeState::default() }),
                on_key: Mutex::new(None),
                on_tick: Mutex::new(None),
                wake: std::sync::Condvar::new(),
            })
        }
        /// Poison-tolerant: a failed assertion must not turn into an abort when the engine drops.
        fn st(&self) -> std::sync::MutexGuard<'_, FakeState> {
            self.state.lock().unwrap_or_else(|e| e.into_inner())
        }
        fn press(&self, vk: u32, down: bool, alt: bool, extra: usize) -> bool {
            let mut key = self.on_key.lock().unwrap();
            (key.as_mut().expect("hooked"))(vk, down, alt, extra)
        }
        fn down(&self, vk: u32) -> bool {
            self.press(vk, true, false, 0)
        }
        /// Run one tick like the hook thread's timer; false ends the loop.
        fn tick(&self) -> bool {
            let keep = { (self.on_tick.lock().unwrap().as_mut().expect("hooked"))() };
            if !keep {
                self.st().stopped = true;
                self.wake.notify_all();
            }
            keep
        }
    }

    impl HookOs for FakeOs {
        fn run_hook_loop(&self, on_key: KeyFn, on_tick: TickFn, _tick_ms: u32, ready: ReadyFn) {
            {
                let st = self.st();
                if st.panic_on_install {
                    drop(st);
                    panic!("no hook");
                }
                if st.refuse {
                    drop(st);
                    ready(false, 0);
                    return;
                }
            }
            *self.on_key.lock().unwrap() = Some(on_key);
            *self.on_tick.lock().unwrap() = Some(on_tick);
            {
                let mut st = self.st();
                st.hooked = true;
                st.stopped = false;
                st.installs += 1;
            }
            ready(true, 42);
            let mut st = self.st();
            while !st.stopped && !st.fail_loop {
                st = self.wake.wait_timeout(st, Duration::from_secs(30)).unwrap_or_else(|e| e.into_inner()).0;
            }
            st.hooked = false;
            st.unhooks += 1;
            let fail = st.fail_loop;
            drop(st);
            if fail {
                panic!("message loop failed");
            }
        }
        fn stop_loop(&self, _thread_id: u32) {
            self.st().stopped = true;
            self.wake.notify_all();
        }
        fn foreground_window(&self) -> u64 {
            self.st().foreground
        }
        fn window_pid(&self, window: u64) -> u32 {
            match window {
                EXAM | DIALOG => OWN_PID,
                OTHER => OTHER_PID,
                _ => 0,
            }
        }
        fn force_foreground(&self, window: u64) -> bool {
            let mut st = self.st();
            st.forced.push(window);
            if window == EXAM && st.current_desktop.is_some_and(|d| d != st.exam_desktop) {
                // Like SetForegroundWindow on a window of another virtual desktop: fails silently.
                return false;
            }
            if st.stubborn {
                return false; // shell UI above every topmost window keeps the foreground
            }
            if st.fail_forces > 0 {
                st.fail_forces -= 1;
                return false; // e.g. a just-launched app that Windows lets keep the foreground
            }
            st.foreground = window;
            true
        }
        fn dismiss_shell_ui(&self, window: u64) -> bool {
            self.st().dismissed.push(window);
            true
        }
        fn set_topmost(&self, window: u64, topmost: bool) -> bool {
            self.st().topmost.push((window, topmost));
            true
        }
        fn input_desktop_is_default(&self) -> bool {
            self.st().desktop_default
        }
        fn send_keys(&self, chord: &[u32], _extra: usize) -> bool {
            self.st().sent.push(chord.to_vec());
            true
        }
        fn keys_missed_by_hook(&self) -> u32 {
            self.st().missed
        }
        fn async_down(&self, vk: u32) -> bool {
            self.st().keys_down.contains(&vk)
        }
        fn protect(&self, window: u64, _policy: &Policy) {
            self.st().protected.push(window);
        }
        fn unprotect(&self, window: u64) {
            self.st().unprotected.push(window);
        }
        fn cover_other_monitors(&self, _window: u64) {
            self.st().covers += 1;
        }
        fn window_on_current_desktop(&self, window: u64) -> Option<bool> {
            let mut st = self.st();
            if st.unknown_checks > 0 {
                st.unknown_checks -= 1;
                return None;
            }
            let current = st.current_desktop?;
            Some(window != EXAM || st.exam_desktop == current)
        }
        fn move_to_current_desktop(&self, window: u64) -> bool {
            let mut st = self.st();
            st.moved.push(window);
            match st.current_desktop {
                Some(current) if window == EXAM => {
                    st.exam_desktop = current;
                    true
                }
                _ => false,
            }
        }
    }

    struct TestClock(Arc<Mutex<f64>>);
    impl TestClock {
        fn advance(&self, by: f64) {
            *self.0.lock().unwrap() += by;
        }
    }

    fn make(log_only: bool) -> (Engine, Arc<FakeOs>, TestClock) {
        let os = FakeOs::new();
        let now = Arc::new(Mutex::new(1000.0));
        let clock_now = now.clone();
        let engine = Engine::new(os.clone(), Arc::new(move || *clock_now.lock().unwrap()), OWN_PID, log_only);
        (engine, os, TestClock(now))
    }

    /// Like a real monotonic clock, every read is a little later than the one before.
    fn make_ticking() -> (Engine, Arc<FakeOs>, TestClock) {
        let os = FakeOs::new();
        let now = Arc::new(Mutex::new(1000.0));
        let clock_now = now.clone();
        let clock: Clock = Arc::new(move || {
            let mut now = clock_now.lock().unwrap();
            *now += 1e-6;
            *now
        });
        (Engine::new(os.clone(), clock, OWN_PID, false), os, TestClock(now))
    }

    #[test]
    fn a_quiet_lock_with_a_real_clock_is_not_judged_removed() {
        // Found on Windows Server 2022: with no key pressed after engaging, the hook was reported
        // removed after 5 s (an injected probe that the hook never saw). A quiet lock stays.
        let (mut engine, os, clock) = make_ticking();
        engine.engage(EXAM, &policy(&[])).unwrap();
        for _ in 0..80 {
            clock.advance(0.1);
            engine.drain(false);
            assert!(os.tick(), "the hook is still there");
        }
    }

    #[test]
    fn a_force_that_fails_is_retried_until_the_exam_is_really_in_front() {
        let (mut engine, os, clock) = make(false);
        engine.engage(EXAM, &policy(&[])).unwrap();
        let mut events = engine.drain(true);
        {
            let mut st = os.st();
            st.forced.clear();
            st.foreground = OTHER;
            st.fail_forces = 3;
        }
        for _ in 0..3 {
            os.tick();
            assert_eq!(os.st().foreground, OTHER, "still in front after a failed force");
        }
        os.tick();
        assert_eq!(os.st().foreground, EXAM, "the fourth attempt brought the exam back");
        assert_eq!(os.st().forced.len(), 4, "one attempt per tick until it worked");
        os.tick();
        assert_eq!(os.st().forced.len(), 4, "no more forcing once the exam is in front");
        clock.advance(2.0);
        events.extend(engine.drain(true));
        assert_eq!(events, vec![serde_json::json!({"action": "returned", "count": 1})], "one loss, however many attempts");
    }

    #[test]
    fn shell_ui_that_will_not_yield_is_dismissed_at_most_once_a_second() {
        let (mut engine, os, clock) = make(false);
        engine.engage(EXAM, &policy(&[])).unwrap();
        let mut events = engine.drain(true);
        {
            let mut st = os.st();
            st.foreground = OTHER;
            st.stubborn = true;
        }
        os.tick();
        assert!(os.st().dismissed.is_empty(), "first forced back");
        for (advance, dismissed) in [(0.6, 1), (0.2, 1), (1.0, 2)] {
            clock.advance(advance);
            events.extend(engine.drain(false));
            os.tick();
            assert_eq!(os.st().dismissed, vec![OTHER; dismissed], "at most once a second");
        }
        clock.advance(2.0);
        events.extend(engine.drain(true));
        assert_eq!(events, vec![serde_json::json!({"action": "returned", "count": 1})], "one loss");
    }

    fn policy(assistive: &[&str]) -> Policy {
        Policy { enabled: true, assistive: assistive.iter().map(|s| s.to_string()).collect(), screen_streamed: true }
    }

    fn wait_unhooked(os: &FakeOs) {
        for _ in 0..500 {
            if !os.st().hooked {
                return;
            }
            std::thread::sleep(Duration::from_millis(2));
        }
        panic!("still hooked");
    }

    fn wait_finished(engine: &Engine) {
        for _ in 0..500 {
            if engine.run.as_ref().map(|r| r.shared.finished.load(Ordering::SeqCst)).unwrap_or(true) {
                return;
            }
            std::thread::sleep(Duration::from_millis(2));
        }
        panic!("hook thread still running");
    }

    fn actions(events: &[Value]) -> Vec<String> {
        events.iter().map(|e| e["action"].as_str().unwrap_or("").to_owned()).collect()
    }

    #[test]
    fn engage_installs_the_hook_raises_the_window_and_release_undoes_it() {
        let (mut engine, os, _clock) = make(false);
        engine.engage(EXAM, &policy(&[])).unwrap();
        assert!(engine.engaged() && os.st().hooked && os.st().installs == 1);
        assert!(os.st().topmost.contains(&(EXAM, true)));
        assert_eq!(os.st().forced, vec![EXAM]);
        assert_eq!(os.st().protected, vec![EXAM]);
        assert!(os.down(VK_LWIN));
        assert!(os.press(VK_LWIN, false, false, 0));
        assert!(!os.down(A));
        engine.release();
        wait_unhooked(&os);
        assert!(!engine.engaged());
        assert_eq!(os.st().unhooks, 1);
        assert_eq!(*os.st().topmost.last().unwrap(), (EXAM, false));
        assert_eq!(os.st().unprotected, vec![EXAM]);
        // The attempt before the release is journaled when the controller flushes.
        let events = engine.drain(true);
        assert_eq!(events, vec![serde_json::json!({"action": "blocked", "attempts": 1, "keys": ["windows_key"]})]);
    }

    #[test]
    fn release_is_idempotent_and_engage_again_reinstalls() {
        let (mut engine, os, _clock) = make(false);
        for _ in 0..3 {
            engine.engage(EXAM, &policy(&[])).unwrap();
            engine.release();
            engine.release();
            wait_unhooked(&os);
        }
        let st = os.st();
        assert_eq!((st.installs, st.unhooks), (3, 3));
    }

    #[test]
    fn a_refused_hook_is_hook_refused_and_changes_nothing() {
        let (mut engine, os, _clock) = make(false);
        os.st().refuse = true;
        assert_eq!(engine.engage(EXAM, &policy(&[])), Err(Unavailable::HookRefused));
        assert!(!engine.engaged());
        assert!(os.st().topmost.is_empty() && os.st().forced.is_empty() && os.st().protected.is_empty());
    }

    #[test]
    fn a_panic_installing_the_hook_is_an_unavailable_lock_not_a_crash() {
        let (mut engine, os, _clock) = make(false);
        os.st().panic_on_install = true;
        engine.start_timeout = Duration::from_millis(500);
        assert_eq!(engine.engage(EXAM, &policy(&[])), Err(Unavailable::HookRefused));
    }

    #[test]
    fn a_hook_thread_that_fails_mid_exam_is_reported_hook_failed() {
        let (mut engine, os, _clock) = make(false);
        engine.engage(EXAM, &policy(&[])).unwrap();
        assert!(engine.stopped().is_none());
        os.st().fail_loop = true;
        os.wake.notify_all();
        wait_finished(&engine);
        let stop = engine.stopped().expect("stopped");
        assert_eq!(stop, Stop { reason: "hook_failed", unavailable: Some(Unavailable::HookFailed) });
        assert!(!engine.engaged());
        assert_eq!(*os.st().topmost.last().unwrap(), (EXAM, false));
    }

    #[test]
    fn a_tick_after_release_ends_the_hook_loop() {
        let (mut engine, os, _clock) = make(false);
        engine.engage(EXAM, &policy(&[])).unwrap();
        engine.release();
        wait_unhooked(&os);
        assert!(!os.tick(), "even if WM_QUIT were lost, the next timer tick unhooks");
    }

    #[test]
    fn a_hung_gui_releases_the_lock_by_itself() {
        let (mut engine, os, clock) = make(false);
        engine.engage(EXAM, &policy(&[])).unwrap();
        clock.advance(HUNG_RELEASE_S - 0.5);
        assert!(os.tick());
        assert!(os.st().hooked);
        clock.advance(1.0); // no heartbeat for longer than HUNG_RELEASE_S
        assert!(!os.tick());
        wait_finished(&engine);
        assert!(!os.st().hooked);
        assert_eq!(*os.st().topmost.last().unwrap(), (EXAM, false));
        assert_eq!(engine.stopped(), Some(Stop { reason: "not_responding", unavailable: None }));
    }

    #[test]
    fn the_gui_heartbeat_keeps_the_lock() {
        let (mut engine, os, clock) = make(false);
        engine.engage(EXAM, &policy(&[])).unwrap();
        for _ in 0..20 {
            clock.advance(1.0);
            engine.drain(false);
            assert!(os.tick());
        }
        assert!(os.st().hooked);
    }

    #[test]
    fn keys_that_bypass_the_hook_mean_windows_removed_it() {
        let (mut engine, os, clock) = make(false);
        engine.engage(EXAM, &policy(&[])).unwrap();
        os.st().missed = MISSED_KEYS_LIMIT - 1;
        assert!(os.tick(), "a few keys can race the hook");
        os.st().missed = MISSED_KEYS_LIMIT;
        clock.advance(0.1);
        engine.drain(false);
        assert!(!os.tick());
        wait_finished(&engine);
        assert_eq!(*os.st().topmost.last().unwrap(), (EXAM, false));
        assert_eq!(engine.stopped(), Some(Stop { reason: "hook_removed", unavailable: Some(Unavailable::HookRemoved) }));
    }

    #[test]
    fn nothing_is_injected_to_check_the_hook() {
        let (mut engine, os, clock) = make(false);
        engine.engage(EXAM, &policy(&[])).unwrap();
        for _ in 0..50 {
            clock.advance(0.5);
            engine.drain(false);
            assert!(os.tick());
        }
        assert!(os.st().sent.is_empty(), "no probe keys: the check is passive");
    }

    #[test]
    fn keys_missed_on_the_secure_desktop_are_not_judged() {
        let (mut engine, os, clock) = make(false);
        engine.engage(EXAM, &policy(&[])).unwrap();
        {
            let mut st = os.st();
            st.desktop_default = false; // Ctrl+Alt+Del screen: its keys never reach any hook
            st.missed = 50;
        }
        for _ in 0..10 {
            clock.advance(1.0);
            engine.drain(false);
            assert!(os.tick());
        }
        assert!(os.st().hooked);
    }

    #[test]
    fn blocked_attempts_are_grouped_into_one_report() {
        let (mut engine, os, clock) = make(false);
        engine.engage(EXAM, &policy(&[])).unwrap();
        engine.drain(true);
        os.down(VK_LWIN);
        os.press(VK_LWIN, false, false, 0);
        os.down(VK_LMENU);
        os.press(VK_TAB, true, true, 0);
        os.press(VK_TAB, false, true, 0);
        os.press(VK_TAB, true, true, 0);
        os.press(VK_TAB, false, true, 0);
        clock.advance(2.0);
        assert_eq!(engine.drain(false), vec![serde_json::json!({"action": "blocked", "attempts": 3, "keys": ["alt_tab", "windows_key"]})]);
        clock.advance(2.0);
        assert!(engine.drain(false).is_empty(), "nothing new: nothing journaled");
    }

    #[test]
    fn another_app_in_front_is_pushed_back_and_reported_once_per_loss() {
        let (mut engine, os, clock) = make(false);
        engine.engage(EXAM, &policy(&[])).unwrap();
        os.st().forced.clear();
        os.st().foreground = OTHER;
        os.tick();
        assert_eq!(os.st().forced, vec![EXAM]);
        assert_eq!(os.st().foreground, EXAM);
        os.tick(); // back in front: the loss is over, and counted
        clock.advance(2.0);
        assert_eq!(engine.drain(false), vec![serde_json::json!({"action": "returned", "count": 1})]);
        os.st().foreground = OTHER;
        os.tick();
        os.tick();
        clock.advance(2.0);
        assert_eq!(actions(&engine.drain(false)), vec!["returned"]);
    }

    #[test]
    fn a_window_that_will_not_go_is_forced_every_tick_but_counted_once() {
        let (mut engine, os, clock) = make(false);
        engine.engage(EXAM, &policy(&[])).unwrap();
        os.st().forced.clear();
        for _ in 0..8 {
            os.st().foreground = OTHER; // e.g. an elevated Task Manager that refuses to yield
            os.tick();
            clock.advance(0.1);
        }
        assert_eq!(os.st().forced.len(), 8);
        clock.advance(2.0);
        assert_eq!(engine.drain(false), vec![serde_json::json!({"action": "returned", "count": 1})]);
    }

    #[test]
    fn the_apps_own_dialog_in_front_is_left_alone_and_covers_run() {
        let (mut engine, os, _clock) = make(false);
        engine.engage(EXAM, &policy(&[])).unwrap();
        os.st().forced.clear();
        os.st().foreground = DIALOG;
        os.tick();
        assert!(os.st().forced.is_empty());
        assert_eq!(os.st().covers, 1);
    }

    #[test]
    fn no_foreground_window_is_a_switch_in_progress_not_a_leave() {
        let (mut engine, os, clock) = make(false);
        engine.engage(EXAM, &policy(&[])).unwrap();
        os.st().foreground = 0;
        os.tick();
        clock.advance(2.0);
        assert!(!actions(&engine.drain(false)).contains(&"returned".to_owned()));
    }

    /// The candidate swipes (four-finger touchpad gesture) to virtual desktop 2: nothing is in the
    /// foreground there, and the exam window stays behind on desktop 1.
    fn swipe_to_another_desktop(os: &FakeOs) {
        let mut st = os.st();
        st.current_desktop = Some(2);
        st.foreground = 0;
    }

    #[test]
    fn a_swipe_to_another_virtual_desktop_brings_the_exam_onto_it_and_counts_once() {
        let (mut engine, os, clock) = make(false);
        os.st().current_desktop = Some(1);
        os.st().exam_desktop = 1;
        engine.engage(EXAM, &policy(&[])).unwrap();
        let mut events = engine.drain(true);
        os.st().forced.clear();
        swipe_to_another_desktop(&os);
        os.tick();
        assert_eq!(os.st().moved, vec![EXAM], "moved onto the desktop the candidate is looking at");
        assert_eq!(os.st().exam_desktop, 2);
        assert_eq!(os.st().foreground, EXAM, "and forced back in front");
        for _ in 0..5 {
            clock.advance(0.1);
            events.extend(engine.drain(false));
            os.tick();
        }
        assert_eq!(os.st().moved.len(), 1, "nothing more to do once it is back");
        clock.advance(2.0);
        events.extend(engine.drain(true));
        assert_eq!(events, vec![serde_json::json!({"action": "returned", "count": 1, "virtual_desktop": 1})]);
    }

    #[test]
    fn a_swipe_to_a_desktop_with_another_app_in_front_is_still_a_virtual_desktop_return() {
        let (mut engine, os, clock) = make(false);
        os.st().current_desktop = Some(1);
        os.st().exam_desktop = 1;
        engine.engage(EXAM, &policy(&[])).unwrap();
        let mut events = engine.drain(true);
        swipe_to_another_desktop(&os);
        os.st().foreground = OTHER; // a browser left open on desktop 2
        os.tick();
        let (desktop, foreground) = {
            let st = os.st();
            (st.exam_desktop, st.foreground)
        };
        assert_eq!((desktop, foreground), (2, EXAM));
        clock.advance(2.0);
        events.extend(engine.drain(true));
        assert_eq!(events, vec![serde_json::json!({"action": "returned", "count": 1, "virtual_desktop": 1})]);
    }

    #[test]
    fn a_desktop_check_that_answers_late_still_counts_the_switch_as_one() {
        let (mut engine, os, clock) = make(false);
        os.st().current_desktop = Some(1);
        os.st().exam_desktop = 1;
        engine.engage(EXAM, &policy(&[])).unwrap();
        let mut events = engine.drain(true);
        swipe_to_another_desktop(&os);
        {
            let mut st = os.st();
            st.foreground = OTHER; // an app on desktop 2 is in front at once
            st.unknown_checks = 2;
        }
        for _ in 0..6 {
            os.tick();
            clock.advance(0.1);
        }
        assert_eq!(os.st().exam_desktop, 2, "moved once the check answered");
        clock.advance(2.0);
        events.extend(engine.drain(true));
        assert_eq!(events, vec![serde_json::json!({"action": "returned", "count": 1, "virtual_desktop": 1})]);
    }

    #[test]
    fn log_only_counts_a_virtual_desktop_switch_but_moves_nothing() {
        let (mut engine, os, clock) = make(true);
        os.st().current_desktop = Some(1);
        os.st().exam_desktop = 1;
        engine.engage(EXAM, &policy(&[])).unwrap();
        swipe_to_another_desktop(&os);
        os.tick();
        os.tick();
        assert!(os.st().moved.is_empty() && os.st().forced.is_empty());
        clock.advance(2.0);
        assert!(engine.drain(true).contains(&serde_json::json!({"action": "returned", "count": 1, "virtual_desktop": 1})));
    }

    #[test]
    fn no_foreground_window_for_a_second_is_a_leave_even_when_desktops_are_unknown() {
        // The fake cannot tell virtual desktops apart (as when the shell's service is missing):
        // a foreground that stays empty although the exam is forced back is still a leave.
        let (mut engine, os, clock) = make(false);
        engine.engage(EXAM, &policy(&[])).unwrap();
        let mut events = engine.drain(true);
        {
            let mut st = os.st();
            st.foreground = 0;
            st.fail_forces = 1000;
        }
        os.tick();
        clock.advance(0.5);
        events.extend(engine.drain(false));
        os.tick();
        assert!(!actions(&events).contains(&"returned".to_owned()), "half a second: still a switch in progress");
        clock.advance(0.6);
        events.extend(engine.drain(false));
        os.tick();
        for _ in 0..10 {
            clock.advance(0.1);
            events.extend(engine.drain(false));
            os.tick();
        }
        assert!(os.st().forced.len() >= 12, "forced back on every tick meanwhile");
        clock.advance(2.0);
        events.extend(engine.drain(true));
        assert_eq!(events, vec![serde_json::json!({"action": "returned", "count": 1})], "one leave, counted once");
    }

    #[test]
    fn the_exam_on_the_current_desktop_is_not_moved() {
        let (mut engine, os, clock) = make(false);
        os.st().current_desktop = Some(1);
        os.st().exam_desktop = 1;
        engine.engage(EXAM, &policy(&[])).unwrap();
        for _ in 0..10 {
            clock.advance(0.5);
            engine.drain(false);
            os.tick();
        }
        assert!(os.st().moved.is_empty());
        assert!(engine.drain(true).is_empty());
    }

    #[test]
    fn ctrl_alt_del_and_the_secure_desktop_are_reported_and_never_forced() {
        let (mut engine, os, clock) = make(false);
        engine.engage(EXAM, &policy(&[])).unwrap();
        os.st().keys_down.insert(VK_CONTROL);
        assert!(!os.press(VK_DELETE, true, true, 0), "passed: Windows handles it anyway");
        os.st().desktop_default = false;
        os.tick();
        os.tick();
        clock.advance(2.0);
        assert!(engine.drain(false).contains(&serde_json::json!({"action": "secure_desktop", "count": 1, "ctrl_alt_del": 1})));
        assert_eq!(os.st().forced, vec![EXAM], "only at engage");
    }

    #[test]
    fn narrator_shortcut_is_replayed_on_the_tick_not_in_the_hook() {
        let (mut engine, os, clock) = make(false);
        engine.engage(EXAM, &policy(&["narrator"])).unwrap();
        os.st().keys_down.insert(VK_CONTROL);
        assert!(os.down(VK_LWIN));
        assert!(os.down(VK_RETURN));
        assert!(os.st().sent.is_empty(), "never from inside the hook procedure");
        os.tick();
        assert_eq!(os.st().sent, vec![vec![VK_LWIN, VK_RETURN]]);
        clock.advance(2.0);
        assert!(engine.drain(false).contains(&serde_json::json!({"action": "assistive", "tools": ["narrator"]})));
    }

    #[test]
    fn log_only_swallows_nothing_and_moves_no_window() {
        let (mut engine, os, _clock) = make(true);
        engine.engage(EXAM, &policy(&[])).unwrap();
        assert!(!os.down(VK_LWIN));
        assert!(!os.press(VK_LWIN, false, false, 0));
        assert!(!os.press(VK_TAB, true, true, 0));
        os.st().foreground = OTHER;
        os.tick();
        assert!(os.st().topmost.is_empty() && os.st().forced.is_empty());
        engine.release();
        assert!(engine.drain(true).contains(&serde_json::json!({"action": "would_block", "attempts": 2, "keys": ["alt_tab", "windows_key"]})));
    }

    #[test]
    fn release_from_another_thread_unhooks() {
        let (engine, os, _clock) = make(false);
        let engine = Arc::new(Mutex::new(engine));
        engine.lock().unwrap().engage(EXAM, &policy(&[])).unwrap();
        let worker = engine.clone();
        std::thread::spawn(move || worker.lock().unwrap().release()).join().unwrap();
        wait_unhooked(&os);
        assert!(!engine.lock().unwrap().engaged());
    }

    #[test]
    fn dropping_the_engine_releases() {
        let (mut engine, os, _clock) = make(false);
        engine.engage(EXAM, &policy(&[])).unwrap();
        drop(engine);
        wait_unhooked(&os);
        assert_eq!(*os.st().topmost.last().unwrap(), (EXAM, false));
    }
}
