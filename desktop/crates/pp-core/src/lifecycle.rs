//! Lifecycle supervisor (port of agent/supervisor.py).
//!
//! No observation until an authenticated EXAM_START. Desired and observed state plus the control
//! generation are persisted (HMAC'd, see journal) so a restart or reconnect cannot skip a gate.
//! Commands are persist-before-execute and idempotent by `idempotency_key`.

use serde_json::{json, Value};
use std::sync::Arc;

use crate::clock;
use crate::consent::{self, Capability, ConsentDecision, ConsentRecord, Readiness};
use crate::journal::Journal;
use crate::platform::Platform;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum State {
    New,
    Enrolling,
    Precheck,
    Ready,
    Degraded,
    InExam,
    Paused,
    Blocked,
    Ended,
}

impl State {
    pub fn as_str(self) -> &'static str {
        match self {
            State::New => "NEW",
            State::Enrolling => "ENROLLING",
            State::Precheck => "PRECHECK",
            State::Ready => "READY",
            State::Degraded => "DEGRADED",
            State::InExam => "IN_EXAM",
            State::Paused => "PAUSED",
            State::Blocked => "BLOCKED",
            State::Ended => "ENDED",
        }
    }
    pub fn parse(text: &str) -> Option<State> {
        Some(match text {
            "NEW" => State::New,
            "ENROLLING" => State::Enrolling,
            "PRECHECK" => State::Precheck,
            "READY" => State::Ready,
            "DEGRADED" => State::Degraded,
            "IN_EXAM" => State::InExam,
            "PAUSED" => State::Paused,
            "BLOCKED" => State::Blocked,
            "ENDED" => State::Ended,
            _ => return None,
        })
    }
    fn allowed(self) -> &'static [State] {
        use State::*;
        match self {
            New => &[Enrolling, Blocked],
            Enrolling => &[Precheck, Blocked],
            Precheck => &[Ready, Degraded, Blocked],
            Ready => &[InExam, Blocked, Ended],
            Degraded => &[InExam, Blocked, Ended, Ready],
            InExam => &[Paused, Ended, Blocked],
            Paused => &[InExam, Ended, Blocked],
            Blocked => &[Ended],
            Ended => &[],
        }
    }
}

pub const DEFAULT_WARNING: &str = "Your invigilator has sent you a warning. Please follow the exam rules.";
pub const LIFECYCLE_COMMANDS: [&str; 9] = ["EXAM_START", "START", "EXAM_PAUSE", "PAUSE", "EXAM_RESUME", "RESUME", "EXAM_END", "END", "KICK"];

/// The command was seen before: here is the original result.
#[derive(Debug)]
pub struct Duplicate(pub Value);

struct Denied(String);

pub struct Supervisor {
    journal: Arc<Journal>,
    platform: Arc<dyn Platform>,
    pub consent: ConsentRecord,
    pub decision: Option<ConsentDecision>,
    pub desired: State,
    pub observed: State,
    pub control_generation: i64,
    pub connection_generation: i64,
    pub scoring_enabled: bool,
    pub ai_started: bool,
    pub camera_retry: bool,
    /// Screen policy requires a single display (set per connection).
    pub require_single_display: bool,
    /// Workspace gate (exam window full screen + focused + confirmed).
    pub workspace_ready: Option<Box<dyn Fn() -> bool + Send + Sync>>,
}

impl Supervisor {
    pub fn new(journal: Arc<Journal>, platform: Arc<dyn Platform>, consent: ConsentRecord) -> Supervisor {
        let mut supervisor = Supervisor {
            journal,
            platform,
            consent,
            decision: None,
            desired: State::New,
            observed: State::New,
            control_generation: 0,
            connection_generation: 0,
            scoring_enabled: false,
            ai_started: false,
            camera_retry: false,
            require_single_display: false,
            workspace_ready: None,
        };
        if let Ok(Some(snapshot)) = supervisor.journal.load_snapshot() {
            supervisor.restore(&snapshot);
        }
        supervisor
    }

    pub fn snapshot(&self) -> Value {
        json!({
            "desired_lifecycle_state": self.desired.as_str(),
            "observed_lifecycle_state": self.observed.as_str(),
            "control_generation": self.control_generation,
            "connection_generation": self.connection_generation,
            "scoring_enabled": self.scoring_enabled,
        })
    }

    /// Recovery never grants permission to observe: consent and a new command are needed.
    fn restore(&mut self, snap: &Value) {
        let (Some(desired), Some(observed), Some(generation)) = (
            snap["desired_lifecycle_state"].as_str().and_then(State::parse),
            snap["observed_lifecycle_state"].as_str().and_then(State::parse),
            snap["control_generation"].as_i64().filter(|g| *g >= 0),
        ) else {
            return;
        };
        self.desired = desired;
        self.observed = observed;
        self.control_generation = generation;
        self.connection_generation = snap["connection_generation"].as_i64().unwrap_or(0);
        self.scoring_enabled = false;
        self.ai_started = false;
        self.decision = None;
        if observed == State::Ended {
            self.desired = State::Ended;
        }
    }

    fn save(&self) {
        if let Err(error) = self.journal.save_snapshot(&self.snapshot()) {
            log::warn!("supervisor snapshot not saved: {error}");
        }
    }

    fn set_observed(&mut self, state: State) {
        self.observed = state;
        let _ = self.journal.append("LIFECYCLE", self.snapshot(), "high");
        self.platform.lifecycle_changed(self.desired.as_str(), self.observed.as_str());
    }

    fn transition_desired(&mut self, next: State) -> Result<(), Denied> {
        if next != self.desired && !self.desired.allowed().contains(&next) {
            return Err(Denied(format!("illegal transition {} -> {}", self.desired.as_str(), next.as_str())));
        }
        self.desired = next;
        Ok(())
    }

    /// A fresh agent joining an exam the server already started takes the server's state (a running
    /// exam comes back DEGRADED awaiting EXAM_RESUME, a paused one PAUSED). No observation starts.
    pub fn adopt_server_exam(&mut self, desired: Option<&str>, control_generation: Option<i64>) -> bool {
        if !matches!(self.desired, State::New | State::Enrolling | State::Precheck | State::Ready | State::Degraded) {
            return false;
        }
        let (Some(desired @ ("IN_EXAM" | "PAUSED")), Some(generation)) = (desired, control_generation) else {
            return false;
        };
        if generation < self.control_generation {
            return false;
        }
        self.desired = State::parse(desired).unwrap();
        self.control_generation = generation;
        self.scoring_enabled = false;
        self.set_observed(if desired == "IN_EXAM" { State::Degraded } else { State::Paused });
        self.save();
        true
    }

    pub fn apply_consent(&mut self, policy: Option<&[Capability]>) -> ConsentDecision {
        let decision = consent::evaluate(&self.consent, policy);
        self.decision = Some(decision.clone());
        if self.observed == State::Ended {
            self.scoring_enabled = false;
            return decision;
        }
        if decision.readiness == Readiness::Blocked {
            self.scoring_enabled = false;
            self.desired = State::Blocked;
            self.set_observed(State::Blocked);
        } else if matches!(self.observed, State::New | State::Enrolling | State::Precheck) {
            if self.desired == State::New {
                let _ = self.transition_desired(State::Enrolling);
            }
            if self.desired == State::Enrolling {
                let _ = self.transition_desired(State::Precheck);
            }
            let target = if decision.readiness == Readiness::Degraded { State::Degraded } else { State::Ready };
            if self.transition_desired(target).is_ok() {
                self.set_observed(target);
            }
        }
        self.save();
        decision
    }

    pub fn may_start_ai(&self) -> bool {
        self.scoring_enabled
            && self.desired == State::InExam
            && self.observed == State::InExam
            && self.decision.as_ref().is_some_and(|d| d.readiness != Readiness::Blocked && d.may_start(Capability::Camera))
            && self.consent.granted(Capability::Camera)
    }

    /// Persist-before-execute. A duplicate key returns the prior result as `Err(Duplicate)`.
    pub fn handle_command(&mut self, command: &Value) -> Result<Value, Duplicate> {
        let key = match command["idempotency_key"].as_str() {
            Some(key) if !key.trim().is_empty() && key.len() <= 200 => key.to_owned(),
            _ => return Ok(json!({"ok": false, "error": "idempotency_key is required", "observed": self.observed.as_str()})),
        };
        if let Ok(Some((original, result))) = self.journal.receipt(&key) {
            if original["type"] != command["type"] || original.get("body").unwrap_or(&json!({})) != command.get("body").unwrap_or(&json!({})) {
                return Ok(json!({"ok": false, "error": "idempotency key reused for another command", "observed": self.observed.as_str()}));
            }
            return Err(Duplicate(result.unwrap_or_else(|| {
                json!({"ok": false, "error": "command outcome unknown after interruption; operator review required", "observed": self.observed.as_str()})
            })));
        }
        if let Err(error) = self.journal.receipt_begin(&key, command) {
            return Ok(json!({"ok": false, "error": format!("journal unavailable: {error}"), "observed": self.observed.as_str()}));
        }
        let seq = self
            .journal
            .append("COMMAND_RECEIPT", json!({"command_id": command["command_id"], "type": command["type"]}), "high")
            .unwrap_or(0);
        let mut result = match self.execute(command) {
            Ok(result) => result,
            Err(Denied(error)) => json!({"ok": false, "error": error, "seq": seq, "observed": self.observed.as_str()}),
        };
        if result["ok"] == json!(true) {
            if let Some(generation) = command["control_generation"].as_i64() {
                self.control_generation = generation;
                result["control_generation"] = json!(generation);
            }
        }
        if let Err(error) = self.journal.receipt_finish(&key, &result, &self.snapshot()) {
            log::warn!("command receipt not saved: {error}");
        }
        Ok(result)
    }

    fn execute(&mut self, command: &Value) -> Result<Value, Denied> {
        let ctype = command["type"].as_str().unwrap_or_default().to_uppercase();
        if self.desired == State::Ended {
            return Err(Denied("ended session is terminal".into()));
        }
        let lifecycle = LIFECYCLE_COMMANDS.contains(&ctype.as_str());
        match command.get("control_generation") {
            None | Some(Value::Null) => {}
            Some(value) => match value.as_i64() {
                Some(g) if value.is_i64() && g >= self.control_generation && !(lifecycle && g == self.control_generation) => {}
                _ => return Err(Denied("stale or invalid control generation".into())),
            },
        }
        match ctype.as_str() {
            "EXAM_START" | "START" => {
                self.require_consent()?;
                let retry = self.camera_retry && self.desired == State::InExam;
                if !matches!(self.desired, State::Ready | State::Degraded) && !retry {
                    return Err(Denied("session has not passed precheck".into()));
                }
                self.transition_desired(State::InExam)?;
                if let Some(failed) = self.open_camera() {
                    return Ok(failed);
                }
                self.scoring_enabled = true;
                self.control_generation += 1;
                self.set_observed(State::InExam);
                Ok(json!({"ok": true, "state": "IN_EXAM", "control_generation": self.control_generation}))
            }
            "EXAM_PAUSE" | "PAUSE" => {
                if self.desired != State::InExam {
                    return Err(Denied("only an active exam can pause".into()));
                }
                self.stop_observation();
                self.transition_desired(State::Paused)?;
                self.control_generation += 1;
                self.set_observed(State::Paused);
                Ok(json!({"ok": true, "state": "PAUSED", "control_generation": self.control_generation}))
            }
            "EXAM_RESUME" | "RESUME" => {
                self.require_consent()?;
                if !matches!(self.desired, State::Paused | State::InExam) {
                    return Err(Denied("session is not paused or awaiting recovery".into()));
                }
                self.transition_desired(State::InExam)?;
                if let Some(failed) = self.open_camera() {
                    return Ok(failed);
                }
                self.scoring_enabled = true;
                self.control_generation += 1;
                self.set_observed(State::InExam);
                Ok(json!({"ok": true, "state": "IN_EXAM", "control_generation": self.control_generation}))
            }
            "EXAM_END" | "END" => {
                self.stop_observation();
                self.transition_desired(State::Ended)?;
                self.control_generation += 1;
                self.set_observed(State::Ended);
                Ok(json!({"ok": true, "state": "ENDED", "control_generation": self.control_generation}))
            }
            "KICK" => {
                self.stop_observation();
                self.transition_desired(State::Blocked)?;
                self.control_generation += 1;
                self.set_observed(State::Blocked);
                Ok(json!({"ok": true, "state": "BLOCKED", "control_generation": self.control_generation}))
            }
            "WARN" => self.show_warning(command),
            "REQUEST_CLIP" | "UPDATE_POLICY" | "STOP_LIVE" => Err(Denied(format!("{ctype} integration is unavailable"))),
            other => Err(Denied(format!("unknown command {other}"))),
        }
    }

    /// A camera that fails to open leaves the exam IN_EXAM but DEGRADED (retryable), never BLOCKED.
    fn open_camera(&mut self) -> Option<Value> {
        match self.platform.start_camera() {
            Ok(()) => {
                self.ai_started = true;
                self.camera_retry = false;
                None
            }
            Err(error) => {
                self.scoring_enabled = false;
                self.ai_started = false;
                self.camera_retry = true;
                self.set_observed(State::Degraded);
                let _ = self.journal.append(
                    "OBSERVATION_UNAVAILABLE",
                    json!({"capability": "camera", "reason": "camera_start_failed", "observed_at": clock::now_s()}),
                    "high",
                );
                let error: String = error.chars().take(200).collect();
                Some(json!({"ok": false, "error": format!("camera unavailable: {error}"), "state": "DEGRADED", "retryable": true, "observed": "DEGRADED"}))
            }
        }
    }

    fn show_warning(&mut self, command: &Value) -> Result<Value, Denied> {
        let text = command["body"]["message"]
            .as_str()
            .map(str::trim)
            .filter(|m| !m.is_empty())
            .map(|m| m.chars().take(500).collect::<String>())
            .unwrap_or_else(|| DEFAULT_WARNING.to_owned());
        let Some(displayed_at) = self.platform.show_warning(&text) else {
            return Err(Denied("the warning could not be shown to the candidate".into()));
        };
        let _ = self.journal.append("WARNING_DISPLAYED", json!({"command_id": command["command_id"], "displayed_at": displayed_at}), "high");
        Ok(json!({"ok": true, "type": "WARN", "displayed_at": displayed_at, "observed": self.observed.as_str()}))
    }

    fn require_consent(&self) -> Result<(), Denied> {
        if let Some(ready) = &self.workspace_ready {
            if !ready() {
                return Err(Denied("the secure exam window must be in the foreground and full screen".into()));
            }
        }
        let ok = self.decision.as_ref().is_some_and(|d| d.readiness != Readiness::Blocked && d.may_start(Capability::Camera))
            && self.consent.granted(Capability::Camera);
        if !ok {
            return Err(Denied("explicit camera consent and successful precheck are required".into()));
        }
        if self.require_single_display && !self.platform.single_display() {
            return Err(Denied("the required single-display setup is unavailable".into()));
        }
        Ok(())
    }

    fn stop_observation(&mut self) {
        self.scoring_enabled = false;
        self.platform.stop_camera();
        self.ai_started = false;
    }

    /// A lost authenticated connection requires a fresh controller resume.
    pub fn suspend_observation(&mut self) {
        self.stop_observation();
        if self.desired == State::InExam && self.observed != State::Degraded {
            self.observed = State::Degraded;
            self.platform.lifecycle_changed(self.desired.as_str(), self.observed.as_str());
        }
        self.save();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::platform::FakePlatform;

    fn supervisor(dir: &tempfile::TempDir) -> (Supervisor, Arc<FakePlatform>, Arc<Journal>) {
        let (journal, _) = Journal::open(&dir.path().join("j.sqlite"), [3; 32]).unwrap();
        let journal = Arc::new(journal);
        let platform = Arc::new(FakePlatform::default());
        let consent = ConsentRecord { camera: true, screen: true, ..Default::default() };
        let s = Supervisor::new(journal.clone(), platform.clone(), consent);
        (s, platform, journal)
    }

    fn cmd(kind: &str, key: &str, generation: i64) -> Value {
        json!({"type": kind, "idempotency_key": key, "command_id": key, "control_generation": generation, "session_id": "s"})
    }

    #[test]
    fn start_pause_resume_end() {
        let dir = tempfile::tempdir().unwrap();
        let (mut s, platform, _) = supervisor(&dir);
        assert!(!s.may_start_ai());
        s.apply_consent(Some(&[Capability::Camera, Capability::Screen]));
        assert_eq!(s.observed, State::Ready);
        let r = s.handle_command(&cmd("EXAM_START", "a", 1)).unwrap();
        assert_eq!(r["ok"], true, "{r}");
        assert!(s.may_start_ai() && *platform.camera_open.lock().unwrap());
        assert_eq!(s.control_generation, 1);
        assert_eq!(s.handle_command(&cmd("EXAM_PAUSE", "b", 2)).unwrap()["state"], "PAUSED");
        assert!(!*platform.camera_open.lock().unwrap());
        assert_eq!(s.handle_command(&cmd("EXAM_RESUME", "c", 3)).unwrap()["state"], "IN_EXAM");
        assert_eq!(s.handle_command(&cmd("EXAM_END", "d", 4)).unwrap()["state"], "ENDED");
        let after = s.handle_command(&cmd("EXAM_START", "e", 5)).unwrap();
        assert_eq!(after["ok"], false);
        assert_eq!(after["error"], "ended session is terminal");
    }

    #[test]
    fn stale_generation_and_duplicates() {
        let dir = tempfile::tempdir().unwrap();
        let (mut s, _, _) = supervisor(&dir);
        s.apply_consent(Some(&[Capability::Camera]));
        s.handle_command(&cmd("EXAM_START", "a", 5)).unwrap();
        let stale = s.handle_command(&cmd("EXAM_PAUSE", "b", 5)).unwrap();
        assert_eq!(stale["error"], "stale or invalid control generation", "a lifecycle command needs a newer generation");
        let first = s.handle_command(&cmd("EXAM_PAUSE", "c", 6)).unwrap();
        let again = s.handle_command(&cmd("EXAM_PAUSE", "c", 6)).unwrap_err();
        assert_eq!(again.0, first);
        let reused = s.handle_command(&cmd("EXAM_END", "c", 7)).unwrap();
        assert_eq!(reused["error"], "idempotency key reused for another command");
        assert_eq!(s.handle_command(&json!({"type": "EXAM_END"})).unwrap()["error"], "idempotency_key is required");
    }

    #[test]
    fn camera_failure_degrades_and_retries() {
        let dir = tempfile::tempdir().unwrap();
        let (mut s, platform, journal) = supervisor(&dir);
        s.apply_consent(Some(&[Capability::Camera]));
        *platform.camera_fails.lock().unwrap() = true;
        let r = s.handle_command(&cmd("EXAM_START", "a", 1)).unwrap();
        assert_eq!(r["retryable"], true);
        assert_eq!(s.observed, State::Degraded);
        assert_eq!(s.desired, State::InExam);
        assert!(journal.pending(50).unwrap().iter().any(|row| row.payload["reason"] == "camera_start_failed"));
        *platform.camera_fails.lock().unwrap() = false;
        assert_eq!(s.handle_command(&cmd("EXAM_START", "b", 2)).unwrap()["ok"], true);
    }

    #[test]
    fn warnings_need_a_display() {
        let dir = tempfile::tempdir().unwrap();
        let (mut s, platform, _) = supervisor(&dir);
        let r = s.handle_command(&json!({"type": "WARN", "idempotency_key": "w", "command_id": "w", "body": {"message": "  Eyes on screen  "}})).unwrap();
        assert_eq!(r["ok"], true);
        assert!(r["displayed_at"].is_number());
        assert_eq!(platform.warnings.lock().unwrap()[0], "Eyes on screen");
    }

    #[test]
    fn workspace_gate_and_restart_recovery() {
        let dir = tempfile::tempdir().unwrap();
        {
            let (mut s, _, _) = supervisor(&dir);
            s.apply_consent(Some(&[Capability::Camera]));
            s.workspace_ready = Some(Box::new(|| false));
            let r = s.handle_command(&cmd("EXAM_START", "a", 1)).unwrap();
            assert_eq!(r["error"], "the secure exam window must be in the foreground and full screen");
            s.workspace_ready = None;
            s.handle_command(&cmd("EXAM_START", "b", 1)).unwrap();
        }
        let (s, _, _) = supervisor(&dir);
        assert_eq!(s.desired, State::InExam);
        assert!(!s.may_start_ai(), "a restart never resumes observation by itself");
        assert_eq!(s.control_generation, 1);
    }

    #[test]
    fn adopts_a_running_exam() {
        let dir = tempfile::tempdir().unwrap();
        let (mut s, _, _) = supervisor(&dir);
        assert!(s.adopt_server_exam(Some("IN_EXAM"), Some(4)));
        assert_eq!((s.desired, s.observed, s.control_generation), (State::InExam, State::Degraded, 4));
        assert!(!s.adopt_server_exam(Some("PAUSED"), Some(9)), "only from pre-exam states");
        let dir2 = tempfile::tempdir().unwrap();
        let (mut fresh, _, _) = supervisor(&dir2);
        assert!(!fresh.adopt_server_exam(Some("READY"), Some(1)));
        assert!(!fresh.adopt_server_exam(Some("PAUSED"), None));
    }
}
