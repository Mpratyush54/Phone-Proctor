//! "Close other apps" (docs/desktop-app/lockdown-spec.md): when the exam policy has the laptop lock
//! on, the candidate closes every other app before the exam window opens, like the original app's
//! "Unallowed Application Detected" screen (assets/dashboard.html on master).
//!
//! A thread of its own lists the other apps every second (pp_lockdown::apps: cross-process calls,
//! so never on the WebView thread or the 250 ms workspace heartbeat). While any is open:
//! - before the exam window opens, the main window shows the list instead of opening it;
//! - after it opened (still before the start), the main window comes forward with the list again;
//! - the workspace is not "present" (exam_window::start_monitor), so the agent reports no allowed
//!   capability and the server keeps EXAM_START refused (desktop_ready false).
//!
//! "I can't close them" lets the exam go on with the apps left open; each time the gate lets the
//! exam go on, a LOCKDOWN `other_apps` event tells the server which apps were open and which were
//! left open (pp_lockdown::apps::Gate), and staff see the ones left open (server signals.ts).
//!
//! Once the exam has started the lock itself keeps other apps out of reach, so the gate ends.

use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::Duration;

use pp_core::lifecycle::State;
use pp_lockdown::apps::OpenApp;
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

/// Test builds only (`e2e` feature): only windows whose title contains this text count, so a run
/// on a machine someone is using never lists (or offers to close) their own windows.
#[cfg(feature = "e2e")]
fn in_scope(app: &OpenApp) -> bool {
    match std::env::var("PHONE_PROCTOR_E2E_OTHER_APPS") {
        Ok(text) if !text.is_empty() => !app.background && app.title.contains(&text),
        _ => true,
    }
}

#[cfg(not(feature = "e2e"))]
fn in_scope(_app: &OpenApp) -> bool {
    true
}

/// The other open apps if the gate applies, else none. Blocking: never on the WebView thread.
pub fn scan(session: &ExamSession) -> Vec<OpenApp> {
    if gate_wanted(session) {
        pp_lockdown::apps::other_apps().into_iter().filter(in_scope).collect()
    } else {
        Vec::new()
    }
}

/// Store a fresh scan, less the apps the candidate said they cannot close; true when the list
/// changed.
pub fn store(session: &ExamSession, apps: Vec<OpenApp>) -> bool {
    let apps = session.apps_gate.lock().unwrap_or_else(|e| e.into_inner()).blocking(apps);
    session.apps_clear.store(apps.is_empty(), Ordering::SeqCst);
    let mut current = session.other_apps.lock().unwrap_or_else(|e| e.into_inner());
    if *current == apps {
        return false;
    }
    *current = apps;
    true
}

/// The gate let the exam go on: journal the LOCKDOWN `other_apps` event (once, and again after
/// every time apps held the exam back). Only for a locked exam.
pub fn passed(session: &ExamSession) {
    if !gate_wanted(session) {
        return;
    }
    let event = session.apps_gate.lock().unwrap_or_else(|e| e.into_inner()).passed(pp_core::clock::now_s());
    if let Some(event) = event {
        session.append("LOCKDOWN", event);
    }
}

/// "I can't close them": the apps listed now stop holding the exam back.
pub fn waive(session: &ExamSession) {
    let listed = session.other_apps.lock().unwrap_or_else(|e| e.into_inner()).clone();
    session.apps_gate.lock().unwrap_or_else(|e| e.into_inner()).waive(&listed);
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
            let was_clear = session.apps_clear.load(Ordering::SeqCst);
            if store(&session, apps) {
                controller.other_apps_changed(&session, was_clear);
            }
            if session.apps_clear.load(Ordering::SeqCst) && session.exam_open.load(Ordering::SeqCst) {
                // Also when the server's policy arrived after the exam window opened.
                passed(&session);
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
