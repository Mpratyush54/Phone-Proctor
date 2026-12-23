//! Pair-your-phone (docs/desktop-app/phone-pairing-api.md): a pure state machine the app feeds
//! with the server's answers and the clock; it says what to show and when to ask again.

use serde::Serialize;
use serde_json::Value;

/// Ask for a fresh code this long before the current one expires.
pub const RENEW_BEFORE_MS: i64 = 30_000;
/// After a 429 QUOTA, wait this long before asking for a code again.
pub const QUOTA_BACKOFF_MS: i64 = 60_000;
pub const POLL_PAIRING_MS: u64 = 2_500;
pub const POLL_EXAM_MS: u64 = 5_000;

pub const UNREACHABLE_TEXT: &str = "Your phone can't reach this exam service address. Ask your invigilator for help.";
pub const NOT_ALLOWED_TEXT: &str = "This exam doesn't use a phone, or your exam has ended. If you think this is wrong, ask your invigilator.";
pub const GUARDIAN_TEXT: &str = "A parent or guardian still needs to give consent before you can pair your phone. Ask your invigilator.";
pub const QUOTA_TEXT: &str = "Too many pairing codes were requested. A new code appears in a minute.";
pub const TROUBLE_TEXT: &str = "The pairing code could not be loaded. Retrying…";

#[derive(Debug, Clone, PartialEq)]
pub struct PhoneState {
    pub required: bool,
    pub state: String,
    pub ready: bool,
    pub phase: String,
    pub exam_paused_for_phone: bool,
}

impl PhoneState {
    pub fn parse(body: &Value) -> PhoneState {
        PhoneState {
            required: body["required"].as_bool().unwrap_or(false),
            state: body["state"].as_str().unwrap_or("not_paired").to_owned(),
            ready: body["ready"].as_bool().unwrap_or(false),
            phase: body["phase"].as_str().unwrap_or("before_exam").to_owned(),
            exam_paused_for_phone: body["exam_paused_for_phone"].as_bool().unwrap_or(false),
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct Code {
    pub session_id: String,
    pub code: String,
    pub pairing_uri: String,
    pub expires_at_ms: i64,
    pub origin_reachable: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Mode {
    /// Nothing to show yet (first phone state not loaded).
    Loading,
    /// The full-screen "Pair your phone" step before the exam.
    PairStep,
    /// During the exam: phone lost or unpaired, banner with a fresh code.
    Banner,
    /// Phone ready (or not required): move on.
    Done,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct View {
    pub mode: Mode,
    pub phone_state: String,
    pub qr_svg: Option<String>,
    pub session_id: Option<String>,
    pub code: Option<String>,
    pub expires_in_s: Option<i64>,
    pub message: Option<String>,
    pub exam_paused_for_phone: bool,
}

#[derive(Default)]
pub struct Pairing {
    phone: Option<PhoneState>,
    code: Option<Code>,
    not_before_ms: i64,
    message: Option<String>,
    /// The server refused codes for good (policy without a phone, ended exam): stop asking.
    refused: bool,
}

impl Pairing {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn mode(&self) -> Mode {
        match &self.phone {
            None => Mode::Loading,
            Some(p) if !p.required || p.state == "not_required" => Mode::Done,
            Some(p) if p.phase == "before_exam" && !p.ready => Mode::PairStep,
            Some(p) if p.phase == "in_exam" && (p.state == "lost" || p.state == "not_paired") => Mode::Banner,
            Some(_) => Mode::Done,
        }
    }

    pub fn on_phone(&mut self, state: PhoneState) {
        let was_connected = self.phone.as_ref().is_some_and(|p| p.state == "connected");
        if state.state == "connected" || state.ready || (was_connected && state.state != "connected") {
            // The code was used (or the phone came and went): never show a spent code.
            self.code = None;
        }
        self.phone = Some(state);
    }

    pub fn on_code(&mut self, body: &Value, now_ms: i64) {
        let (Some(session_id), Some(code), Some(uri)) = (body["session_id"].as_str(), body["code"].as_str(), body["pairing_uri"].as_str()) else {
            self.on_code_error(200, "", now_ms);
            return;
        };
        if !uri.starts_with("phoneproctor://pair?") {
            self.on_code_error(200, "", now_ms);
            return;
        }
        let lifetime = body["expires_s"].as_i64().filter(|s| (1..=3600).contains(s)).unwrap_or(300);
        let reachable = body["origin_reachable"].as_bool().unwrap_or(true);
        self.code = Some(Code {
            session_id: session_id.into(),
            code: code.into(),
            pairing_uri: uri.into(),
            expires_at_ms: now_ms + lifetime * 1000,
            origin_reachable: reachable,
        });
        self.message = (!reachable).then(|| UNREACHABLE_TEXT.to_owned());
    }

    pub fn on_code_error(&mut self, status: u16, code: &str, now_ms: i64) {
        match (status, code) {
            (429, _) => {
                self.not_before_ms = now_ms + QUOTA_BACKOFF_MS;
                self.message = Some(QUOTA_TEXT.into());
            }
            (409, "GUARDIAN_CONSENT_REQUIRED") => {
                self.refused = true;
                self.message = Some(GUARDIAN_TEXT.into());
            }
            (409, _) => {
                self.refused = true;
                self.message = Some(NOT_ALLOWED_TEXT.into());
            }
            _ => {
                self.not_before_ms = now_ms + 5_000;
                self.message = Some(TROUBLE_TEXT.into());
            }
        }
    }

    /// Ask for a new code now? Only while the step or banner is showing and the phone is not connected.
    pub fn wants_code(&self, now_ms: i64) -> bool {
        if self.refused || now_ms < self.not_before_ms || !matches!(self.mode(), Mode::PairStep | Mode::Banner) {
            return false;
        }
        if self.phone.as_ref().is_some_and(|p| p.state == "connected") && self.mode() == Mode::PairStep {
            // Connected but not yet ready (staff to accept placement, or a stream starting): no new code.
            return false;
        }
        match &self.code {
            None => true,
            Some(code) => now_ms >= code.expires_at_ms - RENEW_BEFORE_MS,
        }
    }

    pub fn poll_interval_ms(&self) -> u64 {
        match self.mode() {
            Mode::PairStep | Mode::Loading => POLL_PAIRING_MS,
            _ => POLL_EXAM_MS,
        }
    }

    pub fn view(&self, now_ms: i64) -> View {
        let code = self.code.as_ref().filter(|c| now_ms < c.expires_at_ms);
        View {
            mode: self.mode(),
            phone_state: self.phone.as_ref().map(|p| p.state.clone()).unwrap_or_default(),
            qr_svg: code.map(|c| qr_svg(&c.pairing_uri)),
            session_id: code.map(|c| c.session_id.clone()),
            code: code.map(|c| c.code.clone()),
            expires_in_s: code.map(|c| ((c.expires_at_ms - now_ms) / 1000).max(0)),
            message: self.message.clone(),
            exam_paused_for_phone: self.phone.as_ref().is_some_and(|p| p.exam_paused_for_phone),
        }
    }
}

/// QR code as a standalone SVG (dark on light, quiet zone), rendered locally: the pairing URI is
/// never sent to a third-party QR service.
pub fn qr_svg(text: &str) -> String {
    use qrcode::render::svg;
    match qrcode::QrCode::with_error_correction_level(text.as_bytes(), qrcode::EcLevel::M) {
        Ok(code) => code.render::<svg::Color>().min_dimensions(240, 240).quiet_zone(true).dark_color(svg::Color("#000000")).light_color(svg::Color("#ffffff")).build(),
        Err(_) => String::new(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn phone(state: &str, ready: bool, phase: &str) -> PhoneState {
        PhoneState::parse(&json!({"required": true, "state": state, "ready": ready, "phase": phase}))
    }

    fn code_body() -> Value {
        json!({"session_id": "s", "code": "c1", "expires_s": 300, "pairing_uri": "phoneproctor://pair?v=1&o=x&s=s&c=c1", "origin_reachable": true})
    }

    #[test]
    fn pair_step_then_auto_advance() {
        let mut p = Pairing::new();
        assert_eq!(p.mode(), Mode::Loading);
        assert!(!p.wants_code(0), "no code before the phone state is known");
        p.on_phone(phone("not_paired", false, "before_exam"));
        assert_eq!(p.mode(), Mode::PairStep);
        assert!(p.wants_code(0));
        p.on_code(&code_body(), 0);
        let view = p.view(1_000);
        assert!(view.qr_svg.unwrap().contains("<svg"));
        assert_eq!(view.code.as_deref(), Some("c1"));
        assert_eq!(view.expires_in_s, Some(299));
        assert!(!p.wants_code(200_000));
        assert!(p.wants_code(271_000), "renewed 30 s before expiry");
        p.on_phone(phone("connected", false, "before_exam"));
        assert!(p.view(2_000).code.is_none(), "a used code disappears");
        assert!(!p.wants_code(2_000));
        p.on_phone(phone("connected", true, "before_exam"));
        assert_eq!(p.mode(), Mode::Done);
    }

    #[test]
    fn not_required_skips_and_lost_shows_banner() {
        let mut p = Pairing::new();
        p.on_phone(PhoneState::parse(&json!({"required": false, "state": "not_required"})));
        assert_eq!(p.mode(), Mode::Done);
        p.on_phone(phone("connected", true, "in_exam"));
        assert_eq!(p.mode(), Mode::Done);
        p.on_phone(phone("lost", false, "in_exam"));
        assert_eq!(p.mode(), Mode::Banner);
        assert!(p.wants_code(0));
        assert_eq!(p.poll_interval_ms(), POLL_EXAM_MS);
    }

    #[test]
    fn quota_and_refusals() {
        let mut p = Pairing::new();
        p.on_phone(phone("not_paired", false, "before_exam"));
        p.on_code_error(429, "QUOTA", 1_000);
        assert!(!p.wants_code(50_000));
        assert!(p.wants_code(61_000));
        p.on_code_error(409, "CONFLICT", 70_000);
        assert!(!p.wants_code(1_000_000), "a policy refusal stops asking");
        assert_eq!(p.view(0).message.as_deref(), Some(NOT_ALLOWED_TEXT));
    }

    #[test]
    fn unreachable_origin_and_bad_uri() {
        let mut p = Pairing::new();
        p.on_phone(phone("not_paired", false, "before_exam"));
        let mut body = code_body();
        body["origin_reachable"] = json!(false);
        p.on_code(&body, 0);
        assert_eq!(p.view(0).message.as_deref(), Some(UNREACHABLE_TEXT));
        let mut evil = code_body();
        evil["pairing_uri"] = json!("https://evil.example/");
        let mut q = Pairing::new();
        q.on_phone(phone("not_paired", false, "before_exam"));
        q.on_code(&evil, 0);
        assert!(q.view(0).qr_svg.is_none(), "only phoneproctor:// URIs are rendered");
    }
}
