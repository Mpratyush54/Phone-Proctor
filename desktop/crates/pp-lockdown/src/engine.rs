//! The hook-thread lock (lockdown-spec sections 3-6): a keyboard hook on its own thread with its
//! own message loop, a 100 ms tick on that thread (watchdog, secure desktop, foreground, liveness
//! probe, assistive replays, other monitors), and the GUI-side [`Backend`] calls.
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

use crate::keys::{Action, KeyFilter, OWN_INPUT, VK_PROBE};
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
/// How often the liveness probe is sent, and how long without seeing it means Windows removed the hook.
pub const PROBE_EVERY_S: f64 = 2.0;
pub const PROBE_LOST_S: f64 = 5.0;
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
}

/// A window that keeps the foreground this long despite being forced back is dismissed if it is
/// shell UI, at most once per this interval.
const STUBBORN_AFTER_S: f64 = 0.5;
const DISMISS_EVERY_S: f64 = 1.0;

/// Support diagnostics: `PHONE_PROCTOR_LOCKDOWN_TRACE=<file>` (or an existing
/// `%TEMP%/phone-proctor-lockdown-trace.log`) appends the probe's life to that
/// file (no keys, only the app's own probe). Off unless set.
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
    probe_seen: AtomicU64,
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
            probe_seen: AtomicU64::new(now.to_bits()),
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
        let key_clock = self.clock.clone();
        let on_key: KeyFn = Box::new(move |vk, down, alt, extra| {
            if vk == VK_PROBE && extra != OWN_INPUT {
                trace(&format!("probe key with foreign extra {extra:#x} down={down}"));
            }
            if extra == OWN_INPUT && vk == VK_PROBE {
                store(&key_shared.probe_seen, key_clock());
                trace(&format!("probe seen {:.3} down={down}", key_clock()));
                return true; // the app's own probe never reaches a window
            }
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
            engaged_at: now,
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
    /// The instant `probe_seen` starts from: "no probe pending" must be exactly that, not a
    /// second clock read a few microseconds later (that once read as a probe lost after 5 s).
    engaged_at: f64,
}

/// The 100 ms tick on the hook thread. Returns false to end the hook loop (which unhooks).
fn tick_fn(ctx: TickCtx) -> TickFn {
    let TickCtx { shared, os, clock, window, own_pid, log_only, hung_after_s, engaged_at } = ctx;
    let mut lost_since: Option<f64> = None;
    let mut secure = false;
    let mut probe_sent = engaged_at;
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
            let mut focused = false;
            if !os.input_desktop_is_default() {
                // Ctrl+Alt+Del, the lock screen or UAC: no app can block or leave it.
                if !secure {
                    secure = true;
                    shared.note(Note::SecureDesktop);
                }
            } else {
                secure = false;
                let fg = os.foreground_window();
                if fg == window || (fg != 0 && os.window_pid(fg) == own_pid) {
                    // The exam window or one of the app's own dialogs (an invigilator warning).
                    focused = true;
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
                    if fg != 0 && lost_since.is_none() {
                        // Another app took the foreground (none at all is a switch in progress).
                        lost_since = Some(now);
                        shared.note(Note::Returned);
                        trace(&format!("foreground lost {now:.3} to {fg:#x} pid {}", os.window_pid(fg)));
                    }
                    if !log_only {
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
            // Liveness probe: Windows silently removes a hook that times out.
            let seen = load(&shared.probe_seen);
            if seen < probe_sent {
                if !focused {
                    store(&shared.probe_seen, probe_sent); // the probe cannot reach the hook now: not judged
                } else if now - probe_sent > PROBE_LOST_S {
                    trace(&format!("probe lost sent={probe_sent:.3} seen={seen:.3} now={now:.3}"));
                    *shared.exit.lock().unwrap_or_else(|e| e.into_inner()) = Some(Exit::HookRemoved);
                    drop_topmost(&os);
                    return false;
                }
            } else if focused && now - probe_sent >= PROBE_EVERY_S {
                probe_sent = now;
                let sent = os.send_keys(&[VK_PROBE], OWN_INPUT);
                trace(&format!("probe sent {now:.3} ok={sent} fg={:#x}", os.foreground_window()));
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
        deliver_probe: bool,
        hooked: bool,
        installs: u32,
        unhooks: u32,
        stopped: bool,
        protected: Vec<u64>,
        unprotected: Vec<u64>,
        covers: u32,
        fail_loop: bool,
        stubborn: bool,
        dismissed: Vec<u64>,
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
                state: Mutex::new(FakeState { foreground: EXAM, desktop_default: true, deliver_probe: true, ..FakeState::default() }),
                on_key: Mutex::new(None),
                on_tick: Mutex::new(None),
                wake: std::sync::Condvar::new(),
            })
        }
        fn st(&self) -> std::sync::MutexGuard<'_, FakeState> {
            self.state.lock().unwrap()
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
                st = self.wake.wait_timeout(st, Duration::from_secs(30)).unwrap().0;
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
            if st.stubborn {
                return false; // shell UI above every topmost window keeps the foreground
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
        fn send_keys(&self, chord: &[u32], extra: usize) -> bool {
            let deliver = {
                let mut st = self.st();
                st.sent.push(chord.to_vec());
                chord == [VK_PROBE] && st.hooked && st.deliver_probe
            };
            if deliver {
                // The real hook sees the probe on the same thread, after the tick returns; the
                // tick holds no lock on on_key, so deliver it directly.
                if let Ok(mut key) = self.on_key.try_lock() {
                    if let Some(key) = key.as_mut() {
                        key(VK_PROBE, true, false, extra);
                    }
                }
            }
            true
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
        // removed after 5 s because "no probe pending" was two clock reads apart.
        let (mut engine, os, clock) = make_ticking();
        engine.engage(EXAM, &policy(&[])).unwrap();
        for _ in 0..80 {
            clock.advance(0.1);
            engine.drain(false);
            assert!(os.tick(), "the hook is still there");
        }
        assert!(os.st().sent.iter().filter(|c| **c == vec![VK_PROBE]).count() >= 3, "probes were sent and seen");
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
    fn a_hook_windows_removed_is_noticed_by_the_probe() {
        let (mut engine, os, clock) = make(false);
        engine.engage(EXAM, &policy(&[])).unwrap();
        os.st().deliver_probe = false;
        clock.advance(PROBE_EVERY_S);
        engine.drain(false);
        assert!(os.tick()); // probe sent, never seen
        assert_eq!(*os.st().sent.last().unwrap(), vec![VK_PROBE]);
        clock.advance(PROBE_LOST_S + 0.1);
        engine.drain(false);
        assert!(!os.tick());
        wait_finished(&engine);
        assert_eq!(engine.stopped(), Some(Stop { reason: "hook_removed", unavailable: Some(Unavailable::HookRemoved) }));
    }

    #[test]
    fn a_delivered_probe_keeps_the_hook_and_never_reaches_a_window() {
        let (mut engine, os, clock) = make(false);
        engine.engage(EXAM, &policy(&[])).unwrap();
        for _ in 0..5 {
            clock.advance(PROBE_EVERY_S);
            engine.drain(false);
            assert!(os.tick());
        }
        assert!(os.st().hooked);
        assert_eq!(os.st().sent.iter().filter(|c| **c == vec![VK_PROBE]).count(), 5);
        assert!(os.press(VK_PROBE, true, false, OWN_INPUT), "the probe is swallowed");
    }

    #[test]
    fn a_probe_while_the_secure_desktop_has_input_is_not_judged() {
        let (mut engine, os, clock) = make(false);
        engine.engage(EXAM, &policy(&[])).unwrap();
        os.st().deliver_probe = false;
        clock.advance(PROBE_EVERY_S);
        engine.drain(false);
        os.tick();
        os.st().desktop_default = false; // Ctrl+Alt+Del screen for a while
        for _ in 0..10 {
            clock.advance(1.0);
            engine.drain(false);
            assert!(os.tick());
        }
        assert!(os.st().hooked);
        // Back on the exam: the probe sent before the switch (never seen) is not held against the
        // hook; a fresh one is sent and seen.
        {
            let mut st = os.st();
            st.desktop_default = true;
            st.deliver_probe = true;
        }
        clock.advance(0.1);
        engine.drain(false);
        assert!(os.tick(), "the old probe is not judged when the exam comes back");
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
        clock.advance(2.0);
        assert_eq!(engine.drain(false), vec![serde_json::json!({"action": "returned", "count": 1})]);
        os.tick(); // back in front: the loss is over
        os.st().foreground = OTHER;
        os.tick();
        clock.advance(2.0);
        assert_eq!(actions(&engine.drain(false)), vec!["returned"]);
    }

    #[test]
    fn a_window_that_will_not_go_is_forced_every_tick_but_counted_once() {
        let (mut engine, os, clock) = make(false);
        engine.engage(EXAM, &policy(&[])).unwrap();
        os.st().forced.clear();
        for _ in 0..5 {
            os.st().foreground = OTHER; // e.g. an elevated Task Manager that refuses to yield
            os.tick();
        }
        assert_eq!(os.st().forced.len(), 5);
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
