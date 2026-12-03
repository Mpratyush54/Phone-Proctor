//! "Close other apps" (docs/desktop-app/lockdown-spec.md): when the exam policy has the laptop lock
//! on, the candidate closes every other app before the exam window opens.
//!
//! A thread of its own lists the other apps every second (pp_lockdown::apps: cross-process calls,
//! so never on the WebView thread or the 250 ms workspace heartbeat). While any is open:
//! - before the exam window opens, the main window shows the list instead of opening it;
//! - after it opened (still before the start), the main window comes forward with the list again;
//! - the workspace is not "present" (exam_window::start_monitor), so the agent reports no allowed
//!   capability and the server keeps EXAM_START refused (desktop_ready false).
//!
//! Once the exam has started the lock itself keeps other apps out of reach, so the gate ends.

use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::Duration;

use pp_core::lifecycle::State;
use pp_lockdown::Policy;
use tauri::{AppHandle, Manager};

use crate::controller::{Controller, ExamSession};

const SCAN_EVERY: Duration = Duration::from_secs(1);

/// Whether the candidate must close other apps now: the server's policy has the lock on, the
/// support switch is not off, and the exam has not started (or ended).
pub fn gate_applies(policy: Option<&Policy>, support_off: bool, desired: State) -> bool {
    policy.is_some_and(|p| p.enabled) && !support_off && !matches!(desired, State::InExam | State::Paused | State::Blocked | State::Ended)
}

pub fn support_off() -> bool {
    std::env::var("PHONE_PROCTOR_LOCKDOWN").map(|v| v == "off").unwrap_or(false)
}

pub fn gate_wanted(session: &ExamSession) -> bool {
    let policy = session.agent_view().and_then(|v| v.server).and_then(|server| Policy::from_resumed(&server));
    let desired = session.supervisor.lock().unwrap_or_else(|e| e.into_inner()).desired;
    gate_applies(policy.as_ref(), support_off(), desired)
}

/// The other open apps if the gate applies, else none.
pub fn scan(session: &ExamSession) -> Vec<pp_lockdown::apps::OpenApp> {
    if gate_wanted(session) {
        pp_lockdown::apps::other_apps()
    } else {
        Vec::new()
    }
}

/// Store a fresh list; true when it changed.
pub fn store(session: &ExamSession, apps: Vec<pp_lockdown::apps::OpenApp>) -> bool {
    session.apps_clear.store(apps.is_empty(), Ordering::SeqCst);
    let mut current = session.other_apps.lock().unwrap_or_else(|e| e.into_inner());
    if *current == apps {
        return false;
    }
    *current = apps;
    true
}

pub fn start_monitor(app: AppHandle) {
    std::thread::Builder::new()
        .name("other-apps".into())
        .spawn(move || loop {
            std::thread::sleep(SCAN_EVERY);
            let Some(controller) = app.try_state::<Arc<Controller>>().map(|s| s.inner().clone()) else { continue };
            let Some(session) = controller.session() else { continue };
            // A panic in a scan (an OS call gone wrong) never ends the thread: the next scan retries.
            let Ok(apps) = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| scan(&session))) else { continue };
            let was_clear = session.other_apps.lock().unwrap_or_else(|e| e.into_inner()).is_empty();
            if store(&session, apps) {
                controller.other_apps_changed(&session, was_clear);
            }
        })
        .expect("other-apps thread");
}

#[cfg(test)]
mod tests {
    use super::*;

    fn policy(enabled: bool) -> Policy {
        Policy { enabled, assistive: vec![], screen_streamed: true }
    }

    #[test]
    fn the_gate_applies_only_to_a_locked_exam_before_it_starts() {
        for desired in [State::New, State::Enrolling, State::Precheck, State::Ready, State::Degraded] {
            assert!(gate_applies(Some(&policy(true)), false, desired), "{desired:?}");
        }
        for desired in [State::InExam, State::Paused, State::Blocked, State::Ended] {
            assert!(!gate_applies(Some(&policy(true)), false, desired), "{desired:?}: the lock itself takes over");
        }
        assert!(!gate_applies(Some(&policy(false)), false, State::Ready), "no lock: nothing to close");
        assert!(!gate_applies(None, false, State::Ready), "no policy from the server yet");
        assert!(!gate_applies(Some(&policy(true)), true, State::Ready), "the support switch turns the lock off");
    }
}
