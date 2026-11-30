//! Keyboard and window lockdown (docs/desktop-app/lockdown-spec.md).
//!
//! Phase 1 ships the module boundary only:
//! - [`Policy`]: what the server sent in the gateway `resumed` payload (`lockdown_enabled`,
//!   `lockdown_assistive`), re-read on every reconnect. Off until the server has sent it.
//! - [`Inputs`] + [`evaluate`]: the engage/release rule table of spec section 2, a pure function
//!   the GUI calls on its 250 ms heartbeat. Fail-open: anything unknown means "release".
//! - [`Backend`]: the per-OS hook (Windows low-level keyboard hook + topmost window, macOS
//!   CGEventTap + presentation options, Linux X11 grabs). Phase 1 has only [`UnsupportedBackend`],
//!   which reports `unavailable/unsupported_platform` once per wanted period, exactly as a real
//!   backend that cannot engage would.
//! - [`Controller`]: drives a backend from the evaluated decision and produces the LOCKDOWN journal
//!   events of spec section 8 (`engaged`, `released`, `unavailable`, ...).
//!
//! Phase 2 adds `windows.rs`, `macos.rs`, `linux.rs` implementing [`Backend`] and ports the
//! acceptance table of tests/test_lockdown_windows.py.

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
        Some(Policy { enabled, assistive })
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
    /// Support switch: `PHONE_PROCTOR_LOCKDOWN=off`.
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

/// Why a backend could not engage (spec section 7).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Unavailable {
    HookRefused,
    HookFailed,
    HookRemoved,
    UnsupportedPlatform,
    NotResponding,
}

impl Unavailable {
    pub fn reason(self) -> &'static str {
        match self {
            Unavailable::HookRefused => "hook_refused",
            Unavailable::HookFailed => "hook_failed",
            Unavailable::HookRemoved => "hook_removed",
            Unavailable::UnsupportedPlatform => "unsupported_platform",
            Unavailable::NotResponding => "not_responding",
        }
    }
}

/// A per-OS lock. Implementations must make `release` idempotent and callable from any thread,
/// and release on Drop (panics, window close).
pub trait Backend: Send {
    /// Engage on the given native window handle (HWND / NSWindow / X11 window id).
    fn engage(&mut self, window: u64, policy: &Policy) -> Result<(), Unavailable>;
    fn release(&mut self);
    /// Heartbeat from the GUI tick; returns events gathered since the last call (blocked keys,
    /// returns to the window, secure-desktop switches), at most every 2 s.
    fn drain(&mut self) -> Vec<Value>;
}

/// Phase 1 backend: never engages, reports `unsupported_platform`.
#[derive(Default)]
pub struct UnsupportedBackend;

impl Backend for UnsupportedBackend {
    fn engage(&mut self, _window: u64, _policy: &Policy) -> Result<(), Unavailable> {
        Err(Unavailable::UnsupportedPlatform)
    }
    fn release(&mut self) {}
    fn drain(&mut self) -> Vec<Value> {
        Vec::new()
    }
}

/// Drives a backend from [`evaluate`] and produces journal payloads (`event_type: LOCKDOWN`).
pub struct Controller<B: Backend> {
    backend: B,
    engaged_on: Option<u64>,
    /// `unavailable` was reported for the current wanted period.
    reported_unavailable: bool,
    wanted: bool,
    retry_at: f64,
}

impl<B: Backend> Controller<B> {
    pub fn new(backend: B) -> Self {
        Controller { backend, engaged_on: None, reported_unavailable: false, wanted: false, retry_at: 0.0 }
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

    /// One heartbeat. `window` is the current native handle (None: no window). `now` is a
    /// monotonic clock in seconds, `epoch` the server-corrected wall clock for `observed_at`.
    pub fn tick(&mut self, inputs: &Inputs, window: Option<u64>, now: f64, epoch: f64) -> Vec<Value> {
        let mut events: Vec<Value> = self.backend.drain().into_iter().map(|e| Self::event_from_backend(e, epoch)).collect();
        let decision = evaluate(inputs);
        let wanted = decision.is_ok();
        if wanted != self.wanted {
            self.wanted = wanted;
            self.reported_unavailable = false;
            self.retry_at = 0.0;
        }
        match decision {
            Err(reason) => {
                if self.engaged_on.take().is_some() {
                    self.backend.release();
                    events.push(Self::event("released", json!({"reason": reason.reason()}), epoch));
                }
            }
            Ok(()) => {
                if let (Some(current), Some(handle)) = (self.engaged_on, window) {
                    if current != handle {
                        self.backend.release();
                        self.engaged_on = None;
                        events.push(Self::event("released", json!({"reason": Release::WindowChanged.reason()}), epoch));
                    }
                }
                if self.engaged_on.is_none() && now >= self.retry_at {
                    if let Some(handle) = window {
                        let policy = inputs.policy.clone().unwrap_or_default();
                        match self.backend.engage(handle, &policy) {
                            Ok(()) => {
                                self.engaged_on = Some(handle);
                                events.push(Self::event("engaged", json!({"assistive": policy.assistive}), epoch));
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

    /// Every exit path: idempotent.
    pub fn release_all(&mut self, reason: Release, epoch: f64) -> Option<Value> {
        self.backend.release();
        self.engaged_on.take().map(|_| Self::event("released", json!({"reason": reason.reason()}), epoch))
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
            policy: Some(Policy { enabled: true, assistive: vec![] }),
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
            (Box::new(|i| i.policy = None), Release::PolicyOff),
            (Box::new(|i| i.policy = Some(Policy::default())), Release::PolicyOff),
            (Box::new(|i| i.support_off = true), Release::PolicyOff),
            (Box::new(|i| i.desired_state = "PAUSED".into()), Release::Paused),
            (Box::new(|i| i.desired_state = "BLOCKED".into()), Release::Blocked),
            (Box::new(|i| i.desired_state = "READY".into()), Release::NotInExam),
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
        let policy = Policy::from_resumed(&json!({"lockdown_enabled": true, "lockdown_assistive": ["narrator", "rm -rf", 3]})).unwrap();
        assert_eq!(policy, Policy { enabled: true, assistive: vec!["narrator".into()] });
        assert_eq!(Policy::from_resumed(&json!({"camera_enabled": true})), None);
    }

    #[test]
    fn unsupported_backend_reports_once_per_wanted_period() {
        let mut controller = Controller::new(UnsupportedBackend);
        let first = controller.tick(&locked(), Some(1), 0.0, 100.0);
        assert_eq!(first.len(), 1);
        assert_eq!(first[0]["action"], "unavailable");
        assert_eq!(first[0]["reason"], "unsupported_platform");
        assert!(controller.tick(&locked(), Some(1), 100.0, 200.0).is_empty());
        let mut paused = locked();
        paused.desired_state = "PAUSED".into();
        assert!(controller.tick(&paused, Some(1), 101.0, 201.0).is_empty());
        let again = controller.tick(&locked(), Some(1), 102.0, 202.0);
        assert_eq!(again.len(), 1, "a new wanted period reports again");
    }

    struct Fake {
        engaged: bool,
        releases: usize,
    }
    impl Backend for Fake {
        fn engage(&mut self, _w: u64, _p: &Policy) -> Result<(), Unavailable> {
            self.engaged = true;
            Ok(())
        }
        fn release(&mut self) {
            self.engaged = false;
            self.releases += 1;
        }
        fn drain(&mut self) -> Vec<Value> {
            vec![]
        }
    }

    #[test]
    fn engages_releases_and_follows_window_changes() {
        let mut controller = Controller::new(Fake { engaged: false, releases: 0 });
        let events = controller.tick(&locked(), Some(7), 0.0, 1.0);
        assert_eq!(events[0]["action"], "engaged");
        assert!(controller.engaged());
        let events = controller.tick(&locked(), Some(8), 0.25, 1.25);
        assert_eq!(events[0]["reason"], "window_changed");
        assert_eq!(events[1]["action"], "engaged");
        let mut ended = locked();
        ended.ended = true;
        let events = controller.tick(&ended, Some(8), 0.5, 1.5);
        assert_eq!(events[0]["action"], "released");
        assert_eq!(events[0]["reason"], "ended");
        assert!(!controller.engaged());
        assert!(controller.release_all(Release::AppExit, 2.0).is_none(), "release is idempotent");
    }
}
