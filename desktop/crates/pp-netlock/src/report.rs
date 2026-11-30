//! The app's NETWORK_LOCK journal events (network-lock-spec §5).
//!
//! The app reports what it observed of the lock, never a verdict about the candidate: the state the
//! service gave, the reason, the filter and endpoint counts, and the tamper facts. A lift the app did
//! not ask for while the exam runs (the service stopped, filters removed, heartbeat lost) is reported
//! `tampered`; the server decides what that means (NETWORK_LOCK_TAMPERED).

use serde_json::{json, Value};

/// Re-send the current state this often while the exam runs.
pub const KEEPALIVE_S: f64 = 60.0;

#[derive(Debug, Clone, PartialEq)]
pub struct LockView {
    pub state: &'static str,
    pub reason: String,
    pub filters: usize,
    pub endpoints: usize,
    pub detail: Option<Value>,
}

impl LockView {
    pub fn new(state: &'static str, reason: &str) -> Self {
        LockView { state, reason: reason.into(), filters: 0, endpoints: 0, detail: None }
    }
    pub fn counts(mut self, filters: usize, endpoints: usize) -> Self {
        self.filters = filters;
        self.endpoints = endpoints;
        self
    }
    pub fn detail(mut self, detail: Option<Value>) -> Self {
        self.detail = detail;
        self
    }
    /// Whether the lock could be applied now (the server's `available`).
    pub fn available(&self) -> bool {
        matches!(self.state, "ready" | "engaged" | "released")
    }
    pub fn payload(&self, observed_at: f64) -> Value {
        let mut v = json!({
            "state": self.state, "available": self.available(), "reason": self.reason,
            "filters": self.filters, "endpoints": self.endpoints, "observed_at": observed_at,
        });
        if let Some(detail) = &self.detail {
            v["observations"] = detail.clone();
        }
        v
    }
}

/// Decides when a NETWORK_LOCK event is due: on every change, and every [`KEEPALIVE_S`] while the
/// exam runs.
#[derive(Debug, Default)]
pub struct Reporter {
    last: Option<LockView>,
    last_at: f64,
}

impl Reporter {
    pub fn new() -> Self {
        Self::default()
    }

    /// A new observation: the payload to journal, when it differs from the last one.
    pub fn observe(&mut self, view: LockView, now: f64) -> Option<Value> {
        if self.last.as_ref() == Some(&view) {
            return None;
        }
        let payload = view.payload(now);
        self.last = Some(view);
        self.last_at = now;
        Some(payload)
    }

    /// The keep-alive, when one is due.
    pub fn keepalive(&mut self, in_exam: bool, now: f64) -> Option<Value> {
        let view = self.last.as_ref()?;
        if !in_exam || now - self.last_at < KEEPALIVE_S {
            return None;
        }
        self.last_at = now;
        Some(view.payload(now))
    }

    pub fn current(&self) -> Option<&LockView> {
        self.last.as_ref()
    }
}

/// How a lift the service made by itself is reported: during the exam (the app wanted the lock)
/// it is tampering; otherwise a plain release.
pub fn service_lift(wanted_engaged: bool, reason: &str) -> LockView {
    if wanted_engaged { LockView::new("tampered", reason) } else { LockView::new("released", reason) }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn payload_has_the_spec_fields() {
        let p = LockView::new("engaged", "start").counts(12, 3).payload(100.5);
        assert_eq!(p, json!({"state":"engaged","available":true,"reason":"start","filters":12,"endpoints":3,"observed_at":100.5}));
        let p = LockView::new("unavailable", "service_missing").payload(1.0);
        assert_eq!(p["available"], false);
        let p = LockView::new("tampered", "interface_added").detail(Some(json!({"interfaces_added":["tun0"]}))).payload(1.0);
        assert_eq!(p["available"], false);
        assert_eq!(p["observations"]["interfaces_added"][0], "tun0");
        for (state, available) in [("ready", true), ("released", true), ("failed", false), ("tampered", false)] {
            assert_eq!(LockView::new(state, "x").available(), available, "{state}");
        }
    }

    #[test]
    fn reports_changes_once_and_keeps_alive_only_in_the_exam() {
        let mut r = Reporter::new();
        assert!(r.observe(LockView::new("ready", "connected"), 0.0).is_some());
        assert!(r.observe(LockView::new("ready", "connected"), 1.0).is_none(), "unchanged");
        assert!(r.keepalive(false, 500.0).is_none(), "no keep-alive outside the exam");
        assert!(r.observe(LockView::new("engaged", "start").counts(10, 2), 10.0).is_some());
        assert!(r.keepalive(true, 69.0).is_none());
        let k = r.keepalive(true, 70.0).unwrap();
        assert_eq!((k["state"].as_str(), k["observed_at"].as_f64()), (Some("engaged"), Some(70.0)));
        assert!(r.keepalive(true, 100.0).is_none(), "the keep-alive restarts the clock");
        assert!(r.observe(LockView::new("engaged", "start").counts(11, 2), 101.0).is_some(), "a count change is a change");
    }

    #[test]
    fn a_lift_the_app_did_not_ask_for_is_tampering_only_during_the_exam() {
        assert_eq!(service_lift(true, "filters_removed").state, "tampered");
        assert_eq!(service_lift(false, "service_stopping").state, "released");
    }
}
