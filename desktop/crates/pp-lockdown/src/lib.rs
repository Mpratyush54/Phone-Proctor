//! Keyboard and window lockdown (docs/desktop-app/lockdown-spec.md).
//!
//! - [`Policy`]: what the server sent in the gateway `resumed` payload (`lockdown_enabled`,
//!   `lockdown_assistive`, `screen_enabled`), re-read on every reconnect. Off until the server
//!   has sent it.
//! - [`Inputs`] + [`evaluate`]: the engage/release rule table of spec section 2, a pure function
//!   the GUI calls on its 250 ms heartbeat. Fail-open: anything unknown means "release".
//! - [`Backend`]: the per-OS lock, from [`platform_backend`]:
//!   - Windows (`windows.rs` + [`engine`]): WH_KEYBOARD_LL hook on its own thread, topmost exam
//!     window forced back to the foreground, secure-desktop detection, liveness probe, watchdog,
//!     other monitors covered, capture exclusion when the screen is not streamed;
//!   - macOS (`macos.rs`): kiosk presentation options + CGEventTap (Accessibility permission);
//!   - Linux (`linux.rs`): X11 keyboard + pointer grab through GDK; Wayland reports
//!     `unsupported_platform` (no global grabs there).
//! - [`keys`]: which keys each OS swallows (pure, tested everywhere). [`tally`]: grouping.
//! - [`Controller`]: drives a backend from the evaluated decision and produces the LOCKDOWN journal
//!   events of spec section 8 (`engaged`, `released`, `unavailable`, `blocked`, ...).
//!
//! Every wire value (`action`, `reason`, `keys`) is one the server already knows
//! (server/src/signals.ts LOCKDOWN_ACTIONS / LOCKDOWN_KEYS / LOCKDOWN_REASONS): the protocol is
//! unchanged.

pub mod apps;
pub mod enforcer;
pub mod engine;
pub mod keys;
pub mod tally;
#[cfg(target_os = "linux")]
pub mod linux;
#[cfg(target_os = "macos")]
pub mod macos;
#[cfg(windows)]
pub mod vdesktop;
#[cfg(windows)]
pub mod windows;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

/// Assistive tools a policy may let through while locked.
pub const ASSISTIVE_TOOLS: [&str; 3] = ["narrator", "magnifier", "on_screen_keyboard"];
/// Disconnected for longer than this releases the lock (`offline`).
pub const OFFLINE_GRACE_S: f64 = 30.0;
/// After a failed engage, wait this long before trying again (spec section 7).
pub const RETRY_AFTER_S: f64 = 30.0;

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Policy {
    pub enabled: bool,
    pub assistive: Vec<String>,
    /// The exam streams the laptop screen to invigilators (`screen_enabled`). Then the exam
    /// window must stay capturable; otherwise it is excluded from screen capture (Windows), so
    /// no screen-sharing app can send the questions out.
    pub screen_streamed: bool,
}

impl Policy {
    /// Read the policy from a gateway `resumed` payload. `None` when the server sent no policy
    /// (an older server): the lock stays off.
    pub fn from_resumed(payload: &Value) -> Option<Policy> {
        let enabled = payload.get("lockdown_enabled")?.as_bool()?;
        let assistive = payload
            .get("lockdown_assistive")
            .and_then(Value::as_array)
            .map(|items| {
                items
                    .iter()
                    .filter_map(Value::as_str)
                    .filter(|tool| ASSISTIVE_TOOLS.contains(tool))
                    .map(str::to_owned)
                    .collect()
            })
            .unwrap_or_default();
        // Unknown means streamed: never hide the exam from the invigilators' screen view.
        let screen_streamed = payload.get("screen_enabled").and_then(Value::as_bool).unwrap_or(true);
        Some(Policy { enabled, assistive, screen_streamed })
    }
}

/// Everything the engage rule looks at, sampled by the GUI heartbeat.
#[derive(Debug, Clone, Default)]
pub struct Inputs {
    pub exiting: bool,
    pub ended: bool,
    /// `None` until the server sent a policy: the lock stays off.
    pub policy: Option<Policy>,
    /// Desired lifecycle state as the agent holds it (`IN_EXAM`, `PAUSED`, ...).
    pub desired_state: String,
    pub connected: bool,
    /// Seconds since the connection was lost (0 while connected).
    pub disconnected_for_s: f64,
    pub window_exists: bool,
    pub window_visible: bool,
    pub window_minimized: bool,
    /// Support switch: `PHONE_PROCTOR_LOCKDOWN=off`. Honoured, but reported to the server as
    /// `unavailable` (`policy_off`) whenever the server wants the lock: never silent.
    pub support_off: bool,
}

/// Why the lock is (or must be) released. The strings are the journal `reason` values.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Release {
    AppExit,
    Ended,
    PolicyOff,
    Paused,
    Blocked,
    NotInExam,
    Offline,
    WindowHidden,
    Disconnected,
    WindowChanged,
    Error,
}

impl Release {
    pub fn reason(self) -> &'static str {
        match self {
            Release::AppExit => "app_exit",
            Release::Ended => "ended",
            Release::PolicyOff => "policy_off",
            Release::Paused => "paused",
            Release::Blocked => "blocked",
            Release::NotInExam => "not_in_exam",
            Release::Offline => "offline",
            Release::WindowHidden => "window_hidden",
            Release::Disconnected => "disconnected",
            Release::WindowChanged => "window_changed",
            Release::Error => "error",
        }
    }
}

/// Spec section 2, in table order: the first failing condition names the release reason.
pub fn evaluate(inputs: &Inputs) -> Result<(), Release> {
    if inputs.exiting {
        return Err(Release::AppExit);
    }
    if inputs.ended || inputs.desired_state == "ENDED" {
        return Err(Release::Ended);
    }
    match &inputs.policy {
        Some(policy) if policy.enabled && !inputs.support_off => {}
        _ => return Err(Release::PolicyOff),
    }
    match inputs.desired_state.as_str() {
        "PAUSED" => return Err(Release::Paused),
        "BLOCKED" => return Err(Release::Blocked),
        "IN_EXAM" => {}
        _ => return Err(Release::NotInExam),
    }
    if !inputs.connected && !(inputs.disconnected_for_s <= OFFLINE_GRACE_S) {
        return Err(Release::Offline);
    }
    if !inputs.window_exists || !inputs.window_visible || inputs.window_minimized {
        return Err(Release::WindowHidden);
    }
    Ok(())
}

/// Why a backend could not engage or stopped working (spec section 7).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Unavailable {
    HookRefused,
    HookFailed,
    HookRemoved,
    UnsupportedPlatform,
    NotResponding,
    /// The local support switch (`PHONE_PROCTOR_LOCKDOWN=off`) turned it off.
    SupportSwitch,
}

impl Unavailable {
    pub fn reason(self) -> &'static str {
        match self {
            Unavailable::HookRefused => "hook_refused",
            Unavailable::HookFailed => "hook_failed",
            Unavailable::HookRemoved => "hook_removed",
            Unavailable::UnsupportedPlatform => "unsupported_platform",
            Unavailable::NotResponding => "not_responding",
            Unavailable::SupportSwitch => "policy_off",
        }
    }
}

/// A backend's lock ended by itself (watchdog, hook removed by the OS, hook thread failed).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Stop {
    /// The `released` reason.
    pub reason: &'static str,
    /// Also reported as `unavailable` (the lock had worked and stopped).
    pub unavailable: Option<Unavailable>,
}

/// A per-OS lock. Implementations must make `release` idempotent and release on Drop (panics,
/// window close).
pub trait Backend: Send {
    /// Engage on the given native window handle (HWND / NSWindow* / GtkWindow*).
    fn engage(&mut self, window: u64, policy: &Policy) -> Result<(), Unavailable>;
    fn release(&mut self);
    /// The GUI heartbeat (every 250 ms; a backend's watchdog releases when it stops): the grouped
    /// events gathered since the last flush (`action` + fields), at most every 2 s unless `force`.
    fn drain(&mut self, force: bool) -> Vec<Value>;
    /// Polled while engaged: the lock ended by itself.
    fn stopped(&mut self) -> Option<Stop> {
        None
    }
}

impl Backend for Box<dyn Backend> {
    fn engage(&mut self, window: u64, policy: &Policy) -> Result<(), Unavailable> {
        (**self).engage(window, policy)
    }
    fn release(&mut self) {
        (**self).release()
    }
    fn drain(&mut self, force: bool) -> Vec<Value> {
        (**self).drain(force)
    }
    fn stopped(&mut self) -> Option<Stop> {
        (**self).stopped()
    }
}

/// No lock on this platform: reports `unsupported_platform` once per wanted period.
#[derive(Default)]
pub struct UnsupportedBackend;

impl Backend for UnsupportedBackend {
    fn engage(&mut self, _window: u64, _policy: &Policy) -> Result<(), Unavailable> {
        Err(Unavailable::UnsupportedPlatform)
    }
    fn release(&mut self) {}
    fn drain(&mut self, _force: bool) -> Vec<Value> {
        Vec::new()
    }
}

/// The real lock for the OS this app runs on.
pub fn platform_backend() -> Box<dyn Backend> {
    #[cfg(windows)]
    {
        Box::new(windows::backend())
    }
    #[cfg(target_os = "macos")]
    {
        Box::new(macos::MacBackend::new())
    }
    #[cfg(target_os = "linux")]
    {
        Box::new(linux::LinuxBackend::new())
    }
    #[cfg(not(any(windows, target_os = "macos", target_os = "linux")))]
    {
        Box::new(UnsupportedBackend)
    }
}

/// A second `hook_removed` this soon after the last one waits [`RETRY_AFTER_S`] (a machine whose
/// hook timeout was tampered with would otherwise re-engage every few seconds).
const REMOVED_AGAIN_S: f64 = 60.0;

/// Drives a backend from [`evaluate`] and produces journal payloads (`event_type: LOCKDOWN`).
pub struct Controller<B: Backend> {
    backend: B,
    engaged_on: Option<u64>,
    /// `unavailable` was reported for the current wanted period.
    reported_unavailable: bool,
    /// The server wants the lock (the wanted period, whatever the local switch says).
    wanted: bool,
    retry_at: f64,
    last_removed: f64,
}

impl<B: Backend> Controller<B> {
    pub fn new(backend: B) -> Self {
        Controller { backend, engaged_on: None, reported_unavailable: false, wanted: false, retry_at: 0.0, last_removed: f64::NEG_INFINITY }
    }

    pub fn engaged(&self) -> bool {
        self.engaged_on.is_some()
    }

    fn event(action: &str, extra: Value, now_epoch_s: f64) -> Value {
        let mut event = json!({"event_type": "LOCKDOWN", "capability": "workspace", "action": action, "observed_at": now_epoch_s});
        if let (Some(map), Some(extra)) = (event.as_object_mut(), extra.as_object()) {
            for (key, value) in extra {
                map.insert(key.clone(), value.clone());
            }
        }
        event
    }

    fn drained(&mut self, force: bool, epoch: f64) -> Vec<Value> {
        self.backend.drain(force).into_iter().map(|e| Self::event_from_backend(e, epoch)).collect()
    }

    /// One heartbeat. `window` is the current native handle (None: no window). `now` is a
    /// monotonic clock in seconds, `epoch` the server-corrected wall clock for `observed_at`.
    pub fn tick(&mut self, inputs: &Inputs, window: Option<u64>, now: f64, epoch: f64) -> Vec<Value> {
        let mut events = Vec::new();
        // A lock that ended by itself: the watchdog, the OS removing the hook, a failed thread.
        if self.engaged_on.is_some() {
            if let Some(stop) = self.backend.stopped() {
                self.engaged_on = None;
                events.extend(self.drained(true, epoch));
                events.push(Self::event("released", json!({"reason": stop.reason}), epoch));
                if let Some(why) = stop.unavailable {
                    events.push(Self::event("unavailable", json!({"reason": why.reason()}), epoch));
                    let again = why == Unavailable::HookRemoved && now - self.last_removed < REMOVED_AGAIN_S;
                    if why == Unavailable::HookFailed || again {
                        self.retry_at = now + RETRY_AFTER_S;
                    }
                    if why == Unavailable::HookRemoved {
                        self.last_removed = now;
                    }
                }
            }
        }
        events.extend(self.drained(false, epoch));
        let decision = evaluate(inputs);
        let server_wants = if inputs.support_off { evaluate(&Inputs { support_off: false, ..inputs.clone() }).is_ok() } else { decision.is_ok() };
        if server_wants != self.wanted {
            self.wanted = server_wants;
            self.reported_unavailable = false;
            self.retry_at = 0.0;
        }
        match decision {
            Err(reason) => {
                if self.engaged_on.take().is_some() {
                    self.backend.release();
                    events.extend(self.drained(true, epoch));
                    events.push(Self::event("released", json!({"reason": reason.reason()}), epoch));
                }
                if server_wants && inputs.support_off && !self.reported_unavailable {
                    // Never silent: the server learns the lock is off on this laptop.
                    self.reported_unavailable = true;
                    events.push(Self::event("unavailable", json!({"reason": Unavailable::SupportSwitch.reason()}), epoch));
                }
            }
            Ok(()) => {
                if let (Some(current), Some(handle)) = (self.engaged_on, window) {
                    if current != handle {
                        self.backend.release();
                        self.engaged_on = None;
                        events.extend(self.drained(true, epoch));
                        events.push(Self::event("released", json!({"reason": Release::WindowChanged.reason()}), epoch));
                    }
                }
                if self.engaged_on.is_none() && now >= self.retry_at {
                    if let Some(handle) = window {
                        let policy = inputs.policy.clone().unwrap_or_default();
                        match self.backend.engage(handle, &policy) {
                            Ok(()) => {
                                self.engaged_on = Some(handle);
                                self.reported_unavailable = false;
                                events.push(Self::event("engaged", json!({"assistive": policy.assistive}), epoch));
                                // Anything the backend noted while engaging (macOS: a partial lock).
                                events.extend(self.drained(true, epoch));
                            }
                            Err(why) => {
                                // unsupported_platform waits for the next wanted period; others retry after 30 s.
                                self.retry_at = if why == Unavailable::UnsupportedPlatform { f64::INFINITY } else { now + RETRY_AFTER_S };
                                if !self.reported_unavailable {
                                    self.reported_unavailable = true;
                                    events.push(Self::event("unavailable", json!({"reason": why.reason()}), epoch));
                                }
                            }
                        }
                    }
                }
            }
        }
        events
    }

    fn event_from_backend(mut event: Value, epoch: f64) -> Value {
        if let Some(map) = event.as_object_mut() {
            map.insert("event_type".into(), json!("LOCKDOWN"));
            map.insert("capability".into(), json!("workspace"));
            map.entry("observed_at").or_insert(json!(epoch));
        }
        event
    }

    /// Every exit path: idempotent. The pending attempts, then `released`.
    pub fn release_all(&mut self, reason: Release, epoch: f64) -> Vec<Value> {
        self.backend.release();
        let mut events = self.drained(true, epoch);
        if self.engaged_on.take().is_some() {
            events.push(Self::event("released", json!({"reason": reason.reason()}), epoch));
        }
        events
    }
}

impl<B: Backend> Drop for Controller<B> {
    fn drop(&mut self) {
        self.backend.release();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn locked() -> Inputs {
        Inputs {
            policy: Some(Policy { enabled: true, assistive: vec![], screen_streamed: true }),
            desired_state: "IN_EXAM".into(),
            connected: true,
            window_exists: true,
            window_visible: true,
            ..Inputs::default()
        }
    }

    #[test]
    fn engages_only_when_every_condition_holds() {
        assert_eq!(evaluate(&locked()), Ok(()));
        let cases: Vec<(Box<dyn Fn(&mut Inputs)>, Release)> = vec![
            (Box::new(|i| i.exiting = true), Release::AppExit),
            (Box::new(|i| i.ended = true), Release::Ended),
            (Box::new(|i| i.desired_state = "ENDED".into()), Release::Ended),
            (Box::new(|i| i.policy = None), Release::PolicyOff),
            (Box::new(|i| i.policy = Some(Policy::default())), Release::PolicyOff),
            (Box::new(|i| i.support_off = true), Release::PolicyOff),
            (Box::new(|i| i.desired_state = "PAUSED".into()), Release::Paused),
            (Box::new(|i| i.desired_state = "BLOCKED".into()), Release::Blocked),
            (Box::new(|i| i.desired_state = "READY".into()), Release::NotInExam),
            (Box::new(|i| i.desired_state = "PRECHECK".into()), Release::NotInExam),
            (Box::new(|i| i.desired_state = String::new()), Release::NotInExam),
            (Box::new(|i| { i.connected = false; i.disconnected_for_s = 31.0 }), Release::Offline),
            (Box::new(|i| i.window_minimized = true), Release::WindowHidden),
            (Box::new(|i| i.window_visible = false), Release::WindowHidden),
            (Box::new(|i| i.window_exists = false), Release::WindowHidden),
        ];
        for (change, reason) in cases {
            let mut inputs = locked();
            change(&mut inputs);
            assert_eq!(evaluate(&inputs), Err(reason));
        }
        let mut brief = locked();
        brief.connected = false;
        brief.disconnected_for_s = 30.0;
        assert_eq!(evaluate(&brief), Ok(()), "a 30 s outage keeps the lock");
        let mut nan = locked();
        nan.connected = false;
        nan.disconnected_for_s = f64::NAN;
        assert_eq!(evaluate(&nan), Err(Release::Offline), "unknown means released");
    }

    #[test]
    fn policy_comes_from_resumed_and_filters_tools() {
        let policy = Policy::from_resumed(&json!({"lockdown_enabled": true, "lockdown_assistive": ["narrator", "rm -rf", 3], "screen_enabled": false})).unwrap();
        assert_eq!(policy, Policy { enabled: true, assistive: vec!["narrator".into()], screen_streamed: false });
        assert_eq!(Policy::from_resumed(&json!({"camera_enabled": true})), None);
        assert!(Policy::from_resumed(&json!({"lockdown_enabled": true})).unwrap().screen_streamed, "unknown means streamed");
    }

    #[test]
    fn unsupported_backend_reports_once_per_wanted_period() {
        let mut controller = Controller::new(UnsupportedBackend);
        let first = controller.tick(&locked(), Some(1), 0.0, 100.0);
        assert_eq!(first.len(), 1);
        assert_eq!(first[0]["action"], "unavailable");
        assert_eq!(first[0]["reason"], "unsupported_platform");
        assert_eq!(first[0]["event_type"], "LOCKDOWN");
        assert_eq!(first[0]["capability"], "workspace");
        assert!(controller.tick(&locked(), Some(1), 100.0, 200.0).is_empty());
        let mut paused = locked();
        paused.desired_state = "PAUSED".into();
        assert!(controller.tick(&paused, Some(1), 101.0, 201.0).is_empty());
        let again = controller.tick(&locked(), Some(1), 102.0, 202.0);
        assert_eq!(again.len(), 1, "a new wanted period reports again");
    }

    #[derive(Default)]
    struct Fake {
        engaged: bool,
        releases: usize,
        refuse: Option<Unavailable>,
        stop: Option<Stop>,
        notes: Vec<Value>,
    }
    impl Backend for Fake {
        fn engage(&mut self, _w: u64, _p: &Policy) -> Result<(), Unavailable> {
            if let Some(why) = self.refuse {
                return Err(why);
            }
            self.engaged = true;
            Ok(())
        }
        fn release(&mut self) {
            self.engaged = false;
            self.releases += 1;
        }
        fn drain(&mut self, _force: bool) -> Vec<Value> {
            std::mem::take(&mut self.notes)
        }
        fn stopped(&mut self) -> Option<Stop> {
            let stop = self.stop.take();
            if stop.is_some() {
                self.engaged = false;
            }
            stop
        }
    }

    fn actions(events: &[Value]) -> Vec<(String, String)> {
        events.iter().map(|e| (e["action"].as_str().unwrap_or("").into(), e["reason"].as_str().unwrap_or("").into())).collect()
    }

    #[test]
    fn the_support_switch_is_reported_never_silent() {
        let mut controller = Controller::new(Fake::default());
        let mut off = locked();
        off.support_off = true;
        let events = controller.tick(&off, Some(1), 0.0, 1.0);
        assert_eq!(actions(&events), vec![("unavailable".into(), "policy_off".into())]);
        assert!(!controller.engaged() && !controller.backend.engaged);
        assert!(controller.tick(&off, Some(1), 1.0, 2.0).is_empty(), "once per wanted period");
        // Not wanted by the server (paused): nothing to report.
        let mut controller = Controller::new(Fake::default());
        off.desired_state = "PAUSED".into();
        assert!(controller.tick(&off, Some(1), 0.0, 1.0).is_empty());
    }

    #[test]
    fn engages_releases_and_follows_window_changes() {
        let mut controller = Controller::new(Fake::default());
        let events = controller.tick(&locked(), Some(7), 0.0, 1.0);
        assert_eq!(events[0]["action"], "engaged");
        assert!(controller.engaged() && controller.backend.engaged);
        let events = controller.tick(&locked(), Some(8), 0.25, 1.25);
        assert_eq!(events[0]["reason"], "window_changed");
        assert_eq!(events[1]["action"], "engaged");
        let mut ended = locked();
        ended.ended = true;
        let events = controller.tick(&ended, Some(8), 0.5, 1.5);
        assert_eq!(events[0]["action"], "released");
        assert_eq!(events[0]["reason"], "ended");
        assert!(!controller.engaged() && !controller.backend.engaged);
        assert!(controller.release_all(Release::AppExit, 2.0).is_empty(), "release is idempotent");
    }

    #[test]
    fn every_lifecycle_transition_releases_and_resuming_engages_again() {
        let mut controller = Controller::new(Fake::default());
        let transitions: Vec<(Box<dyn Fn(&mut Inputs)>, &str)> = vec![
            (Box::new(|i| i.desired_state = "PAUSED".into()), "paused"),
            (Box::new(|i| i.desired_state = "BLOCKED".into()), "blocked"),
            (Box::new(|i| { i.connected = false; i.disconnected_for_s = 40.0 }), "offline"),
            (Box::new(|i| i.window_minimized = true), "window_hidden"),
            (Box::new(|i| i.policy = Some(Policy::default())), "policy_off"),
            (Box::new(|i| i.exiting = true), "app_exit"),
            (Box::new(|i| i.ended = true), "ended"),
        ];
        let mut t = 0.0;
        for (change, reason) in transitions {
            t += 1.0;
            assert_eq!(actions(&controller.tick(&locked(), Some(7), t, t))[0].0, "engaged");
            let mut inputs = locked();
            change(&mut inputs);
            assert_eq!(actions(&controller.tick(&inputs, Some(7), t + 0.5, t)), vec![("released".into(), reason.into())]);
            assert!(!controller.engaged() && !controller.backend.engaged);
        }
    }

    #[test]
    fn pending_attempts_are_flushed_before_released() {
        let mut controller = Controller::new(Fake::default());
        controller.tick(&locked(), Some(7), 0.0, 1.0);
        controller.backend.notes.push(json!({"action": "blocked", "attempts": 1, "keys": ["alt_tab"]}));
        let events = controller.release_all(Release::AppExit, 2.0);
        assert_eq!(actions(&events), vec![("blocked".into(), "".into()), ("released".into(), "app_exit".into())]);
        assert_eq!(events[0]["event_type"], "LOCKDOWN");
        assert_eq!(events[0]["observed_at"], 2.0);
    }

    #[test]
    fn a_refused_hook_is_reported_once_and_retried_after_30_s() {
        let mut controller = Controller::new(Fake { refuse: Some(Unavailable::HookRefused), ..Fake::default() });
        assert_eq!(actions(&controller.tick(&locked(), Some(7), 0.0, 0.0)), vec![("unavailable".into(), "hook_refused".into())]);
        assert!(controller.tick(&locked(), Some(7), 1.0, 1.0).is_empty());
        controller.backend.refuse = None;
        assert!(controller.tick(&locked(), Some(7), RETRY_AFTER_S - 1.0, 0.0).is_empty(), "not before 30 s");
        assert_eq!(actions(&controller.tick(&locked(), Some(7), RETRY_AFTER_S + 0.1, 0.0))[0].0, "engaged");
    }

    #[test]
    fn a_hook_refused_again_after_the_retry_is_not_reported_again() {
        let mut controller = Controller::new(Fake { refuse: Some(Unavailable::HookRefused), ..Fake::default() });
        let mut all = Vec::new();
        for i in 0..4 {
            all.extend(controller.tick(&locked(), Some(7), i as f64 * (RETRY_AFTER_S + 1.0), 0.0));
        }
        assert_eq!(actions(&all), vec![("unavailable".into(), "hook_refused".into())]);
    }

    #[test]
    fn a_lock_that_stopped_by_itself_is_released_reported_and_engaged_again() {
        let mut controller = Controller::new(Fake::default());
        controller.tick(&locked(), Some(7), 0.0, 0.0);
        // The GUI hung: the watchdog released; the GUI answers again and the lock comes back.
        controller.backend.stop = Some(Stop { reason: "not_responding", unavailable: None });
        let events = controller.tick(&locked(), Some(7), 5.0, 5.0);
        assert_eq!(actions(&events), vec![("released".into(), "not_responding".into()), ("engaged".into(), "".into())]);
        // Windows removed the hook: unavailable, engaged again at once.
        controller.backend.stop = Some(Stop { reason: "hook_removed", unavailable: Some(Unavailable::HookRemoved) });
        let events = controller.tick(&locked(), Some(7), 100.0, 100.0);
        assert_eq!(
            actions(&events),
            vec![("released".into(), "hook_removed".into()), ("unavailable".into(), "hook_removed".into()), ("engaged".into(), "".into())]
        );
        // Removed again within a minute: wait 30 s before trying again.
        controller.backend.stop = Some(Stop { reason: "hook_removed", unavailable: Some(Unavailable::HookRemoved) });
        let events = controller.tick(&locked(), Some(7), 110.0, 110.0);
        assert_eq!(actions(&events).len(), 2);
        assert!(!controller.engaged());
        assert!(controller.tick(&locked(), Some(7), 120.0, 120.0).is_empty());
        assert_eq!(actions(&controller.tick(&locked(), Some(7), 141.0, 141.0))[0].0, "engaged");
        // The hook thread failed: unavailable, retried after 30 s.
        controller.backend.stop = Some(Stop { reason: "hook_failed", unavailable: Some(Unavailable::HookFailed) });
        let events = controller.tick(&locked(), Some(7), 200.0, 200.0);
        assert_eq!(actions(&events), vec![("released".into(), "hook_failed".into()), ("unavailable".into(), "hook_failed".into())]);
        assert!(controller.tick(&locked(), Some(7), 210.0, 210.0).is_empty());
        assert_eq!(actions(&controller.tick(&locked(), Some(7), 231.0, 231.0))[0].0, "engaged");
    }

    #[test]
    fn no_window_means_no_engage() {
        let mut controller = Controller::new(Fake::default());
        assert!(controller.tick(&locked(), None, 0.0, 0.0).is_empty());
        assert!(!controller.engaged());
    }

    #[test]
    fn dropping_the_controller_releases() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        use std::sync::Arc;
        struct Counting(Arc<AtomicUsize>);
        impl Backend for Counting {
            fn engage(&mut self, _w: u64, _p: &Policy) -> Result<(), Unavailable> {
                Ok(())
            }
            fn release(&mut self) {
                self.0.fetch_add(1, Ordering::SeqCst);
            }
            fn drain(&mut self, _f: bool) -> Vec<Value> {
                vec![]
            }
        }
        let releases = Arc::new(AtomicUsize::new(0));
        let mut controller = Controller::new(Counting(releases.clone()));
        controller.tick(&locked(), Some(7), 0.0, 0.0);
        drop(controller);
        assert_eq!(releases.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn a_boxed_backend_is_a_backend() {
        let mut controller: Controller<Box<dyn Backend>> = Controller::new(Box::new(UnsupportedBackend));
        assert_eq!(actions(&controller.tick(&locked(), Some(1), 0.0, 0.0)), vec![("unavailable".into(), "unsupported_platform".into())]);
    }
}
