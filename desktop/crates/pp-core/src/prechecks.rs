//! Pre-exam checks on the laptop (docs/prechecks-contract.md, #101).
//!
//! The laptop does three steps itself: `id_face` (ID card next to the face, then a short selfie
//! window), `gaze_calibration` (look at dots on the screen) and `voice_sample` (read a sentence
//! aloud). For each one the app opens the server's evidence window (`start`), publishes the webcam
//! (and, for the voice sample, the microphone) to the exam's LiveKit room while the window is open so
//! the AI worker can verify it, then closes the window (`complete`) or abandons it (`cancel`). The
//! server and the worker decide; this module only shapes requests and the screen's view.

use base64::Engine;
use serde::Serialize;
use serde_json::{json, Value};

/// Steps done on this laptop, in the order the screen offers them.
pub const LAPTOP_STEPS: [&str; 3] = ["id_face", "gaze_calibration", "voice_sample"];
/// Steps done on the phone (shown read-only: "do this on your phone").
pub const PHONE_STEPS: [&str; 5] = ["pair_phone", "room_scan", "desk_sweep", "ear_check", "placement"];
/// After this many attempts a step can only be approved by staff (server `MAX_ATTEMPTS`).
pub const MAX_ATTEMPTS: u64 = 3;
/// Largest still the server accepts (`still_base64`, JPEG).
pub const MAX_STILL_BYTES: usize = 300_000;

pub fn is_laptop_step(step: &str) -> bool {
    LAPTOP_STEPS.contains(&step)
}

/// What a laptop step publishes while its window is open.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub struct Capture {
    pub camera: bool,
    pub microphone: bool,
}

/// The sources the worker needs for a step: the webcam for every laptop step (the voice sample too,
/// so staff can see who speaks), the microphone only for the voice sample.
pub fn capture_for(step: &str) -> Option<Capture> {
    match step {
        "id_face" | "gaze_calibration" => Some(Capture { camera: true, microphone: false }),
        "voice_sample" => Some(Capture { camera: true, microphone: true }),
        _ => None,
    }
}

/// Body of `complete`: the client end time is a hint only (the server keeps its own times); the ID
/// still only for `id_face`, and only if small enough.
pub fn complete_body(step: &str, ended_at_ms: i64, still_jpeg: Option<&[u8]>) -> Result<Value, &'static str> {
    let mut body = json!({ "ended_at": ended_at_ms });
    if let Some(still) = still_jpeg {
        if step != "id_face" {
            return Err("this step takes no photo");
        }
        if still.is_empty() || still.len() > MAX_STILL_BYTES {
            return Err("the photo is too large");
        }
        body["still_base64"] = json!(base64::engine::general_purpose::STANDARD.encode(still));
    }
    Ok(body)
}

/// A JPEG as a `data:` URL for the bundled page (CSP allows `img-src data:`; no network involved).
pub fn data_url(jpeg: &[u8]) -> String {
    format!("data:image/jpeg;base64,{}", base64::engine::general_purpose::STANDARD.encode(jpeg))
}

/// One row of the checks screen.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct StepView {
    pub step: String,
    pub on_phone: bool,
    pub state: String,
    pub attempt: u64,
    pub instructions: String,
    pub message: Option<String>,
    /// The candidate may (re)start this laptop step now.
    pub can_start: bool,
}

/// What the checks screen shows (the `checks` field of the app state).
#[derive(Debug, Clone, PartialEq, Serialize, Default)]
pub struct ChecksView {
    pub laptop: Vec<StepView>,
    pub phone: Vec<StepView>,
    /// The server says every required step passed: the exam may open.
    pub ready: bool,
}

fn can_start(state: &str, attempt: u64) -> bool {
    match state {
        "pending" | "in_progress" => true,
        "failed" => attempt < MAX_ATTEMPTS,
        _ => false,
    }
}

/// The screen's view from the server's `GET .../checks` body: required steps only (beacon_sync is
/// automatic and never shown), laptop steps in this screen's order, phone steps read-only.
pub fn view(body: &Value) -> ChecksView {
    let rows: Vec<&Value> = body["steps"].as_array().map(|a| a.iter().collect()).unwrap_or_default();
    let row = |step: &str| rows.iter().find(|r| r["step"] == step && r["required"] == true).copied();
    let make = |r: &Value, on_phone: bool| {
        let state = r["state"].as_str().unwrap_or("pending").to_owned();
        let attempt = r["attempt"].as_u64().unwrap_or(1).max(1);
        StepView {
            step: r["step"].as_str().unwrap_or_default().to_owned(),
            on_phone,
            can_start: !on_phone && can_start(&state, attempt),
            state,
            attempt,
            instructions: r["instructions"].as_str().unwrap_or_default().chars().take(300).collect(),
            message: r["message"].as_str().filter(|m| !m.is_empty()).map(|m| m.chars().take(300).collect()),
        }
    };
    ChecksView {
        laptop: LAPTOP_STEPS.iter().filter_map(|s| row(s)).map(|r| make(r, false)).collect(),
        phone: PHONE_STEPS.iter().filter_map(|s| row(s)).map(|r| make(r, true)).collect(),
        ready: body["ready"] == true,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn server_body() -> Value {
        json!({ "ready": false, "steps": [
            { "step": "pair_phone", "required": true, "state": "passed", "attempt": 1, "performed_on": "phone", "instructions": "Pair" },
            { "step": "id_face", "required": true, "state": "failed", "attempt": 3, "performed_on": "laptop", "instructions": "Hold", "message": "This did not work. Your invigilator will help you." },
            { "step": "room_scan", "required": true, "state": "pending", "attempt": 1, "performed_on": "phone", "instructions": "Turn" },
            { "step": "desk_sweep", "required": false, "state": "pending", "attempt": 1, "performed_on": "phone", "instructions": "Desk" },
            { "step": "voice_sample", "required": true, "state": "failed", "attempt": 1, "performed_on": "laptop", "instructions": "Read" },
            { "step": "gaze_calibration", "required": true, "state": "needs_review", "attempt": 1, "performed_on": "laptop", "instructions": "Dots", "message": "" },
            { "step": "beacon_sync", "required": true, "state": "pending", "attempt": 1, "performed_on": "laptop", "instructions": "Nothing" },
        ]})
    }

    #[test]
    fn the_view_lists_required_steps_in_order_and_respects_attempt_limits() {
        let v = view(&server_body());
        assert!(!v.ready);
        let laptop: Vec<&str> = v.laptop.iter().map(|s| s.step.as_str()).collect();
        assert_eq!(laptop, ["id_face", "gaze_calibration", "voice_sample"], "screen order; beacon_sync is never shown");
        let phone: Vec<&str> = v.phone.iter().map(|s| s.step.as_str()).collect();
        assert_eq!(phone, ["pair_phone", "room_scan"], "not-required steps are hidden");
        assert!(!v.laptop[0].can_start, "third failed attempt: only staff can approve it");
        assert_eq!(v.laptop[0].message.as_deref(), Some("This did not work. Your invigilator will help you."));
        assert!(!v.laptop[1].can_start, "waiting for staff");
        assert_eq!(v.laptop[1].message, None, "empty messages are dropped");
        assert!(v.laptop[2].can_start, "a failed first attempt may retry");
        assert!(v.phone.iter().all(|s| !s.can_start && s.on_phone), "phone steps are read-only here");
        assert!(view(&json!({"steps": [], "ready": true})).ready);
        assert_eq!(view(&json!(null)), ChecksView::default(), "a malformed body shows nothing, never ready");
    }

    #[test]
    fn complete_bodies_carry_a_still_only_for_id_face_and_within_the_limit() {
        let plain = complete_body("voice_sample", 1234, None).unwrap();
        assert_eq!(plain, json!({"ended_at": 1234}));
        let still = complete_body("id_face", 5, Some(&[0xff, 0xd8, 0xff])).unwrap();
        assert_eq!(still["still_base64"], "/9j/");
        assert!(complete_body("gaze_calibration", 5, Some(&[1])).is_err());
        assert!(complete_body("id_face", 5, Some(&vec![0; MAX_STILL_BYTES + 1])).is_err());
        assert!(complete_body("id_face", 5, Some(&[])).is_err());
        assert!(data_url(&[0xff, 0xd8]).starts_with("data:image/jpeg;base64,"));
    }

    #[test]
    fn each_laptop_step_publishes_what_its_verifier_needs() {
        assert_eq!(capture_for("id_face"), Some(Capture { camera: true, microphone: false }));
        assert_eq!(capture_for("gaze_calibration"), Some(Capture { camera: true, microphone: false }));
        assert_eq!(capture_for("voice_sample"), Some(Capture { camera: true, microphone: true }));
        assert_eq!(capture_for("room_scan"), None);
        assert!(LAPTOP_STEPS.iter().all(|s| is_laptop_step(s)));
        assert!(!is_laptop_step("beacon_sync") && !is_laptop_step("../x"));
    }
}
