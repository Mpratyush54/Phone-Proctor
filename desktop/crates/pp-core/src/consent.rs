//! Consent: the notices the candidate answers (exact server text + SHA-256) and the fail-closed
//! gate of agent/consent.py (policy ∩ consent; camera required, the rest optional).

use serde::Serialize;
use serde_json::{json, Value};
use std::collections::BTreeSet;

use crate::canonical::sha256_hex;

/// The notice file the server publishes. The server stores the SHA-256 of the text shown and
/// refuses a notice it did not publish, so the app shows exactly this text.
pub const NOTICES_JSON: &str = include_str!("../../../../server/consent/notices.v5.json");

pub const CAMERA_NOTICE: &str = "laptop.camera.v3";
pub const SCREEN_NOTICE: &str = "laptop.screen.v1";
pub const INTEGRITY_NOTICE: &str = "laptop.integrity.v2";
pub const MICROPHONE_NOTICE: &str = "laptop.microphone.v2";

/// The checkbox sentences (agent/desktop_client.py); the details follow them in the notice text.
pub const CAMERA_AGREEMENT: &str = "I agree to camera analysis and live camera viewing while the exam is active.";
pub const INTEGRITY_AGREEMENT: &str = "I agree to integrity checks on this laptop while the exam is running.";
pub const MICROPHONE_TITLE: &str = "This exam uses your microphone";

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct Notice {
    pub id: String,
    /// Exact text the server published (English).
    pub text: String,
    pub sha256: String,
    /// The checkbox sentence and the details shown below it (text == agreement + " " + details).
    pub agreement: String,
    pub details: String,
}

/// The laptop notices from the bundled notice file.
pub fn laptop_notices() -> Vec<Notice> {
    let parsed: Value = serde_json::from_str(NOTICES_JSON).expect("bundled notices are valid JSON");
    let mut out = Vec::new();
    for notice in parsed["notices"].as_array().into_iter().flatten() {
        let id = notice["id"].as_str().unwrap_or_default();
        if !id.starts_with("laptop.") {
            continue;
        }
        let text = notice["text"]["en"].as_str().unwrap_or_default().to_owned();
        let (agreement, details) = split_notice(id, &text);
        out.push(Notice { id: id.to_owned(), sha256: sha256_hex(text.as_bytes()), text, agreement, details });
    }
    out
}

fn split_notice(id: &str, text: &str) -> (String, String) {
    for agreement in [CAMERA_AGREEMENT, INTEGRITY_AGREEMENT] {
        if let Some(rest) = text.strip_prefix(agreement).and_then(|r| r.strip_prefix(' ')) {
            return (agreement.to_owned(), rest.to_owned());
        }
    }
    if id == MICROPHONE_NOTICE {
        if let Some(rest) = text.strip_prefix(MICROPHONE_TITLE).and_then(|r| r.strip_prefix("\n\n")) {
            return (MICROPHONE_TITLE.to_owned(), rest.to_owned());
        }
    }
    (text.to_owned(), String::new())
}

pub fn notice(id: &str) -> Option<Notice> {
    laptop_notices().into_iter().find(|n| n.id == id)
}

/// One consent answer: the notice id and the hash of the exact text the candidate saw.
pub fn consent_item(notice_id: &str, granted: bool, answered_at_ms: i64) -> Option<Value> {
    let notice = notice(notice_id)?;
    Some(json!({"notice_id": notice.id, "notice_sha256": notice.sha256, "granted": granted, "locale": "en", "answered_at": answered_at_ms}))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Capability {
    Microphone,
    Screen,
    Keystrokes,
    Camera,
    NetworkMonitor,
}

impl Capability {
    pub const ALL: [Capability; 5] = [Capability::Microphone, Capability::Screen, Capability::Keystrokes, Capability::Camera, Capability::NetworkMonitor];
    pub fn as_str(self) -> &'static str {
        match self {
            Capability::Microphone => "microphone",
            Capability::Screen => "screen",
            Capability::Keystrokes => "keystrokes",
            Capability::Camera => "camera",
            Capability::NetworkMonitor => "network_monitor",
        }
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct ConsentRecord {
    pub microphone: bool,
    pub screen: bool,
    pub keystrokes: bool,
    pub camera: bool,
    pub network_monitor: bool,
}

impl ConsentRecord {
    pub fn granted(&self, cap: Capability) -> bool {
        match cap {
            Capability::Microphone => self.microphone,
            Capability::Screen => self.screen,
            Capability::Keystrokes => self.keystrokes,
            Capability::Camera => self.camera,
            Capability::NetworkMonitor => self.network_monitor,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Readiness {
    Ready,
    Degraded,
    Blocked,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ConsentDecision {
    pub readiness: Readiness,
    pub allowed: BTreeSet<Capability>,
    pub declined: BTreeSet<Capability>,
    pub blocked_reason: Option<String>,
}

impl ConsentDecision {
    pub fn may_start(&self, cap: Capability) -> bool {
        self.allowed.contains(&cap)
    }
}

/// Policy ∩ consent, fail closed. `policy` None means "everything wanted" (as the Python gate).
pub fn evaluate(consent: &ConsentRecord, policy: Option<&[Capability]>) -> ConsentDecision {
    let wanted: BTreeSet<Capability> = match policy {
        Some(list) => list.iter().copied().collect(),
        None => Capability::ALL.into_iter().collect(),
    };
    let blocked = |reason: String, declined: BTreeSet<Capability>| ConsentDecision {
        readiness: Readiness::Blocked,
        allowed: BTreeSet::new(),
        declined,
        blocked_reason: Some(reason),
    };
    if !wanted.contains(&Capability::Camera) {
        return blocked("required camera capability is disabled by exam policy".into(), BTreeSet::new());
    }
    let mut allowed = BTreeSet::new();
    let mut declined = BTreeSet::new();
    for cap in Capability::ALL {
        if !wanted.contains(&cap) {
            continue;
        }
        if consent.granted(cap) {
            allowed.insert(cap);
        } else {
            declined.insert(cap);
            if cap == Capability::Camera {
                return blocked("required capability declined: camera".into(), declined);
            }
        }
    }
    let readiness = if declined.is_empty() { Readiness::Ready } else { Readiness::Degraded };
    ConsentDecision { readiness, allowed, declined, blocked_reason: None }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn notices_match_the_published_texts() {
        let notices = laptop_notices();
        let ids: Vec<_> = notices.iter().map(|n| n.id.as_str()).collect();
        for id in [CAMERA_NOTICE, SCREEN_NOTICE, INTEGRITY_NOTICE, MICROPHONE_NOTICE] {
            assert!(ids.contains(&id), "{id} is published");
        }
        let camera = notice(CAMERA_NOTICE).unwrap();
        assert_eq!(camera.agreement, CAMERA_AGREEMENT);
        assert_eq!(format!("{} {}", camera.agreement, camera.details), camera.text);
        assert_eq!(camera.sha256, sha256_hex(camera.text.as_bytes()));
        let integrity = notice(INTEGRITY_NOTICE).unwrap();
        assert_eq!(integrity.agreement, INTEGRITY_AGREEMENT);
        assert!(!integrity.details.is_empty());
        // laptop.integrity.v2 names the running-app and device audit (crate::audit), and only
        // categories of folders, never paths.
        for phrase in ["not signed by a publisher", "never the folder's full path", "kinds the exam asks you to close", "USB or removable drives", "Window titles"] {
            assert!(integrity.details.contains(phrase), "{phrase}");
        }
        let microphone = notice(MICROPHONE_NOTICE).unwrap();
        assert_eq!(microphone.agreement, MICROPHONE_TITLE);
    }

    #[test]
    fn consent_item_hashes_the_exact_text() {
        let item = consent_item(SCREEN_NOTICE, false, 5).unwrap();
        assert_eq!(item["granted"], false);
        assert_eq!(item["notice_sha256"], sha256_hex(notice(SCREEN_NOTICE).unwrap().text.as_bytes()));
        assert!(consent_item("laptop.camera.v0", true, 0).is_none(), "an unpublished notice is never answered");
    }

    #[test]
    fn gate_fails_closed() {
        let all = ConsentRecord { camera: true, screen: true, ..Default::default() };
        let policy = [Capability::Camera, Capability::Screen];
        assert_eq!(evaluate(&all, Some(&policy)).readiness, Readiness::Ready);
        let no_screen = ConsentRecord { camera: true, ..Default::default() };
        let decision = evaluate(&no_screen, Some(&policy));
        assert_eq!(decision.readiness, Readiness::Degraded);
        assert!(decision.may_start(Capability::Camera) && !decision.may_start(Capability::Screen));
        assert_eq!(evaluate(&ConsentRecord::default(), Some(&policy)).readiness, Readiness::Blocked);
        assert_eq!(evaluate(&all, Some(&[Capability::Screen])).readiness, Readiness::Blocked, "policy without camera blocks");
    }
}
