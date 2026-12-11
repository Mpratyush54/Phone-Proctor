//! HTTP calls to the exam service. One pinned-TLS client, no system proxy, no redirects (a
//! redirect could carry the device credential elsewhere), server time taken from every response.
//!
//! The exam page (bundled renderer) never talks to the network. It asks Rust through IPC with a
//! [`CandidateCall`]; Rust validates the shape, then adds the session cookie, the CSRF token and the
//! `X-Exam-Desktop` proof itself. The page never sees any of these secrets.

use reqwest::{Method, StatusCode};
use serde::Deserialize;
use serde_json::{json, Value};
use std::sync::{Arc, Mutex, RwLock};
use std::time::Duration;

use crate::clock;
use crate::config::Deployment;
use crate::credentials::DeviceCredential;

#[derive(Debug, Clone, PartialEq)]
pub struct ApiError {
    /// HTTP status; 0 for a network failure.
    pub status: u16,
    pub code: String,
    pub message: String,
    pub retry_after_s: Option<u64>,
}

impl ApiError {
    pub fn network() -> Self {
        ApiError { status: 0, code: "NETWORK".into(), message: String::new(), retry_after_s: None }
    }
    pub fn is_network(&self) -> bool {
        self.status == 0
    }
}

impl std::fmt::Display for ApiError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{} {} {}", self.status, self.code, self.message)
    }
}

pub type ApiResult<T> = Result<T, ApiError>;

pub struct Response {
    pub status: u16,
    pub body: Value,
}

#[derive(Clone)]
pub struct Api {
    origin: String,
    http: reqwest::Client,
}

pub fn build_client(deployment: &Deployment, tls: Option<rustls::ClientConfig>, cookies: bool) -> Result<reqwest::Client, String> {
    crate::tls::install_default_provider();
    let mut builder = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(5))
        .timeout(Duration::from_secs(30))
        .user_agent(concat!("PhoneProctorDesktop/", env!("CARGO_PKG_VERSION")))
        .cookie_store(cookies);
    if let Some(config) = tls {
        builder = builder.use_preconfigured_tls(config);
    } else if !deployment.development {
        return Err("TLS is required outside development".into());
    }
    builder.build().map_err(|e| e.to_string())
}

impl Api {
    pub fn new(deployment: &Deployment, tls: Option<rustls::ClientConfig>) -> Result<Api, String> {
        Ok(Api { origin: deployment.origin(), http: build_client(deployment, tls, false)? })
    }

    pub fn origin(&self) -> &str {
        &self.origin
    }

    pub async fn call(&self, method: Method, path: &str, headers: &[(&str, String)], body: Option<&Value>, timeout: Duration) -> ApiResult<Response> {
        call(&self.http, &self.origin, method, path, headers, body, timeout).await
    }

    fn device_headers(credential: &DeviceCredential) -> Vec<(&'static str, String)> {
        vec![
            ("authorization", format!("Bearer {}", credential.refresh_token.as_str())),
            ("x-device-credential-id", credential.device_credential_id.clone()),
        ]
    }

    async fn device(&self, method: Method, path: String, credential: &DeviceCredential, body: Option<&Value>) -> ApiResult<Response> {
        self.call(method, &path, &Self::device_headers(credential), body, Duration::from_secs(10)).await
    }

    pub async fn sign_in(&self, user_id: &str, password: &str, devices: &[Value], exam_id: Option<&str>) -> ApiResult<Value> {
        let mut body = json!({
            "user_id": user_id.trim(), "password": password, "fingerprint": uuid::Uuid::new_v4().to_string(),
            "devices": devices.iter().take(5).collect::<Vec<_>>(),
        });
        if let Some(exam) = exam_id.filter(|e| !e.is_empty()) {
            body["exam_id"] = json!(exam);
        }
        let response = self.call(Method::POST, "/api/v1/candidate/sign-in", &[], Some(&body), Duration::from_secs(20)).await?;
        ok(response, 200)
    }

    pub async fn enroll(&self, token: &str) -> ApiResult<Value> {
        let body = json!({"token": token, "fingerprint": uuid::Uuid::new_v4().to_string(), "kind": "laptop"});
        ok(self.call(Method::POST, "/api/v1/enroll", &[], Some(&body), Duration::from_secs(10)).await?, 200)
    }

    /// A short-lived desktop proof for candidate API calls (`X-Exam-Desktop`).
    pub async fn open_desktop(&self, credential: &DeviceCredential) -> ApiResult<String> {
        let body = ok(self.device(Method::POST, format!("/api/v1/desktop/{}/open", credential.session_id), credential, None).await?, 200)?;
        body["desktop_proof"].as_str().filter(|p| !p.is_empty() && p.len() <= 200).map(str::to_owned).ok_or_else(|| ApiError {
            status: 200,
            code: "MALFORMED".into(),
            message: "desktop proof missing".into(),
            retry_after_s: None,
        })
    }

    /// One-time handoff that signs the candidate API session in (password sign-ins only).
    pub async fn candidate_handoff(&self, credential: &DeviceCredential) -> ApiResult<String> {
        let body = ok(self.device(Method::POST, format!("/api/v1/desktop/{}/candidate-handoff", credential.session_id), credential, None).await?, 201)?;
        let handoff = body["handoff"].as_str().unwrap_or_default();
        if handoff.len() == 64 && handoff.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)) {
            Ok(handoff.to_owned())
        } else {
            Err(ApiError { status: 201, code: "MALFORMED".into(), message: "handoff malformed".into(), retry_after_s: None })
        }
    }

    pub async fn post_consent(&self, credential: &DeviceCredential, items: &[Value]) -> ApiResult<Response> {
        self.device(Method::POST, format!("/api/v1/sessions/{}/consent", credential.session_id), credential, Some(&json!({"consents": items}))).await
    }

    pub async fn phone_pairing(&self, credential: &DeviceCredential) -> ApiResult<Value> {
        ok(self.device(Method::POST, format!("/api/v1/desktop/{}/phone-pairing", credential.session_id), credential, Some(&json!({}))).await?, 201)
    }

    pub async fn phone_state(&self, credential: &DeviceCredential) -> ApiResult<Value> {
        ok(self.device(Method::GET, format!("/api/v1/desktop/{}/phone", credential.session_id), credential, None).await?, 200)
    }

    pub async fn checks(&self, credential: &DeviceCredential) -> ApiResult<Value> {
        ok(self.device(Method::GET, format!("/api/v1/desktop/{}/checks", credential.session_id), credential, None).await?, 200)
    }

    /// Open a laptop step's evidence window (docs/prechecks-contract.md). Only laptop steps.
    pub async fn check_start(&self, credential: &DeviceCredential, step: &str) -> ApiResult<Value> {
        let step = laptop_step(step)?;
        ok(self.device(Method::POST, format!("/api/v1/desktop/{}/checks/{step}/start", credential.session_id), credential, Some(&json!({}))).await?, 200)
    }

    /// Close the window (`body` from `prechecks::complete_body`). The still upload can take a moment.
    pub async fn check_complete(&self, credential: &DeviceCredential, step: &str, body: &Value) -> ApiResult<Value> {
        let step = laptop_step(step)?;
        let path = format!("/api/v1/desktop/{}/checks/{step}/complete", credential.session_id);
        ok(self.call(Method::POST, &path, &Self::device_headers(credential), Some(body), Duration::from_secs(30)).await?, 200)
    }

    /// Abandon an open window (the candidate left the step): the next start opens a fresh one.
    pub async fn check_cancel(&self, credential: &DeviceCredential, step: &str) -> ApiResult<Value> {
        let step = laptop_step(step)?;
        ok(self.device(Method::POST, format!("/api/v1/desktop/{}/checks/{step}/cancel", credential.session_id), credential, Some(&json!({}))).await?, 200)
    }

    pub async fn screen_code(&self, credential: &DeviceCredential) -> ApiResult<Value> {
        ok(self.device(Method::GET, format!("/api/v1/desktop/{}/screen-code", credential.session_id), credential, None).await?, 200)
    }

    pub async fn media_token(&self, credential: &DeviceCredential) -> ApiResult<Value> {
        ok(self.device(Method::POST, format!("/api/v1/desktop/{}/media/token", credential.session_id), credential, None).await?, 200)
    }
}

/// Only the laptop's own steps go into a URL (never a string from the page as given).
fn laptop_step(step: &str) -> ApiResult<&'static str> {
    crate::prechecks::LAPTOP_STEPS.iter().copied().find(|s| *s == step).ok_or_else(|| ApiError {
        status: 400,
        code: "VALIDATION".into(),
        message: "not a step done on this laptop".into(),
        retry_after_s: None,
    })
}

async fn call(http: &reqwest::Client, origin: &str, method: Method, path: &str, headers: &[(&str, String)], body: Option<&Value>, timeout: Duration) -> ApiResult<Response> {
    debug_assert!(path.starts_with('/'));
    let mut request = http.request(method, format!("{origin}{path}")).timeout(timeout).header("accept", "application/json");
    for (name, value) in headers {
        request = request.header(*name, value);
    }
    if let Some(body) = body {
        request = request.json(body);
    }
    let response = request.send().await.map_err(|e| {
        log::info!("request failed: {}", e.without_url());
        ApiError::network()
    })?;
    if let Some(date) = response.headers().get("date").and_then(|v| v.to_str().ok()) {
        clock::observe_http_date(date);
    }
    let status = response.status().as_u16();
    let retry_after_s = response.headers().get("retry-after").and_then(|v| v.to_str().ok()).and_then(|v| v.trim().parse::<u64>().ok());
    let bytes = response.bytes().await.map_err(|_| ApiError::network())?;
    let body: Value = if bytes.is_empty() { Value::Null } else { serde_json::from_slice(&bytes).unwrap_or(Value::Null) };
    if (300..400).contains(&status) {
        return Err(ApiError { status, code: "REDIRECT".into(), message: "redirects are refused".into(), retry_after_s });
    }
    if !(200..300).contains(&status) {
        return Err(ApiError {
            status,
            code: body["code"].as_str().unwrap_or_default().to_owned(),
            message: body["error"].as_str().unwrap_or_default().to_owned(),
            retry_after_s,
        });
    }
    Ok(Response { status, body })
}

fn ok(response: Response, expected: u16) -> ApiResult<Value> {
    if response.status == expected || (expected == 200 && response.status == 201) {
        Ok(response.body)
    } else {
        Err(ApiError { status: response.status, code: "UNEXPECTED".into(), message: String::new(), retry_after_s: None })
    }
}

// --- candidate API (exam renderer) ------------------------------------------------------------

pub const SIGNAL_KINDS: [&str; 9] = ["hidden", "visible", "fullscreen_left", "fullscreen_entered", "focus_lost", "focus_returned", "clipboard_blocked", "state", "focus_brief"];
pub const MAX_ANSWER_CHARS: usize = 8000;
pub const MAX_QUESTION_NUMBER: u32 = 10_000;

/// What the exam renderer may ask for. Anything else is refused before a request is made.
#[derive(Debug, Clone, Deserialize, PartialEq)]
#[serde(tag = "op", rename_all = "snake_case", deny_unknown_fields)]
pub enum CandidateCall {
    Assessment { number: u32 },
    Open { number: u32 },
    Answer { number: u32, value: Value, version: Option<i64> },
    Submit { version: Option<i64> },
    /// schemaVersion 2 papers: move to another section.
    Section { index: u32, version: Option<i64> },
    /// Run code against the sample tests (or custom stdin) on the server. Never runs locally.
    Run { number: u32, answer: Value, #[serde(default)] stdin: Option<String> },
    Signal { kind: String, #[serde(default)] extra: serde_json::Map<String, Value> },
    ScreenCode,
    /// Laptop-token path: the candidate code from the invigilator.
    JoinCode { code: String },
}

/// Largest answer the app forwards (a multi-file project or a diagram); the server enforces each
/// type's own limits (contracts/v1/schemas/answer.schema.json).
pub const MAX_ANSWER_BYTES: usize = 256 * 1024;
pub const MAX_STDIN_BYTES: usize = 64 * 1024;

fn answer_ok(value: &Value) -> bool {
    match value {
        Value::String(text) => text.chars().count() <= MAX_ANSWER_CHARS,
        Value::Null | Value::Object(_) | Value::Array(_) => serde_json::to_string(value).map(|s| s.len() <= MAX_ANSWER_BYTES).unwrap_or(false),
        _ => false,
    }
}

impl CandidateCall {
    /// Validate the shape and turn it into (method, route, body).
    pub fn to_request(&self) -> Result<(Method, String, Option<Value>), String> {
        let number_ok = |n: &u32| *n < MAX_QUESTION_NUMBER;
        Ok(match self {
            CandidateCall::Assessment { number } if number_ok(number) => (Method::GET, format!("assessment?number={number}"), None),
            CandidateCall::Open { number } if number_ok(number) => (Method::POST, "open".into(), Some(json!({"number": number}))),
            CandidateCall::Answer { number, value, version } if number_ok(number) => {
                if !answer_ok(value) {
                    return Err("answer too long".into());
                }
                (Method::PATCH, "answer".into(), Some(json!({"number": number, "value": value, "version": version})))
            }
            CandidateCall::Section { index, version } if *index < 100 => (Method::POST, "section".into(), Some(json!({"index": index, "version": version}))),
            CandidateCall::Run { number, answer, stdin } if number_ok(number) => {
                if !answer_ok(answer) || stdin.as_ref().is_some_and(|s| s.len() > MAX_STDIN_BYTES) {
                    return Err("run input too large".into());
                }
                let mut body = json!({"number": number, "answer": answer});
                if let Some(stdin) = stdin {
                    body["stdin"] = json!(stdin);
                }
                (Method::POST, "run".into(), Some(body))
            }
            CandidateCall::Submit { version } => (Method::POST, "submit".into(), Some(json!({"version": version}))),
            CandidateCall::Signal { kind, extra } => {
                if !SIGNAL_KINDS.contains(&kind.as_str()) {
                    return Err("unknown signal".into());
                }
                if serde_json::to_string(extra).map(|s| s.len()).unwrap_or(usize::MAX) > 2048 || extra.contains_key("kind") {
                    return Err("signal details too large".into());
                }
                let mut body = json!({"kind": kind});
                for (key, value) in extra {
                    body[key] = value.clone();
                }
                (Method::POST, "signal".into(), Some(body))
            }
            CandidateCall::ScreenCode => (Method::GET, "screen-code".into(), None),
            CandidateCall::JoinCode { code } if !code.is_empty() && code.len() <= 64 && code.chars().all(|c| c.is_ascii_alphanumeric() || c == '-') => {
                (Method::POST, "join".into(), Some(json!({"code": code})))
            }
            CandidateCall::JoinCode { .. } => return Err("candidate code malformed".into()),
            _ => return Err("question number out of range".into()),
        })
    }
}

/// The candidate API session of one exam: its own cookie jar (the page never sees the cookie),
/// the CSRF token from the server's responses, and the current desktop proof.
pub struct CandidateSession {
    origin: String,
    http: reqwest::Client,
    proof: RwLock<String>,
    csrf: Mutex<String>,
    renew: Arc<dyn Fn() -> futures_util::future::BoxFuture<'static, Option<String>> + Send + Sync>,
    last_renewal: Mutex<Option<std::time::Instant>>,
}

pub const DESKTOP_PROOF_RETRY_MIN: Duration = Duration::from_secs(5);

impl CandidateSession {
    pub fn new(
        deployment: &Deployment,
        tls: Option<rustls::ClientConfig>,
        proof: String,
        renew: Arc<dyn Fn() -> futures_util::future::BoxFuture<'static, Option<String>> + Send + Sync>,
    ) -> Result<Self, String> {
        Ok(CandidateSession {
            origin: deployment.origin(),
            http: build_client(deployment, tls, true)?,
            proof: RwLock::new(proof),
            csrf: Mutex::new(String::new()),
            renew,
            last_renewal: Mutex::new(None),
        })
    }

    pub fn set_proof(&self, proof: String) {
        *self.proof.write().unwrap() = proof;
    }

    async fn send(&self, method: Method, route: &str, body: Option<&Value>, timeout: Duration) -> ApiResult<Response> {
        let headers = vec![
            ("x-exam-desktop", self.proof.read().unwrap().clone()),
            ("x-candidate-csrf", self.csrf.lock().unwrap().clone()),
        ];
        let result = call(&self.http, &self.origin, method, &format!("/api/v1/candidate/{route}"), &headers, body, timeout).await;
        if let Ok(response) = &result {
            if let Some(csrf) = response.body["csrf"].as_str().filter(|c| !c.is_empty() && c.len() <= 200) {
                *self.csrf.lock().unwrap() = csrf.to_owned();
            }
            if let Some(server_time) = response.body["serverTime"].as_i64() {
                clock::observe_server_ms(server_time, true);
            }
        }
        result
    }

    /// Send, renewing the desktop proof once if the server says it no longer accepts it.
    pub async fn request(&self, method: Method, route: &str, body: Option<&Value>, timeout: Duration) -> ApiResult<Response> {
        let first = self.send(method.clone(), route, body, timeout).await;
        match &first {
            Err(error) if error.status == 403 && error.code == "DESKTOP_REQUIRED" => {
                let due = { self.last_renewal.lock().unwrap().map(|at| at.elapsed() >= DESKTOP_PROOF_RETRY_MIN).unwrap_or(true) };
                if !due {
                    return first;
                }
                *self.last_renewal.lock().unwrap() = Some(std::time::Instant::now());
                match (self.renew)().await {
                    Some(proof) => {
                        self.set_proof(proof);
                        self.send(method, route, body, timeout).await
                    }
                    None => first,
                }
            }
            _ => first,
        }
    }

    pub async fn join(&self, handoff: &str) -> ApiResult<Value> {
        Ok(self.request(Method::POST, "join", Some(&json!({"handoff": handoff})), Duration::from_secs(8)).await?.body)
    }

    /// A one-time terminal ticket for question `number`, as the socket address on the API origin
    /// (terminal.rs). Rust uses it at once; the page never sees it.
    pub async fn terminal_socket(&self, number: u32) -> ApiResult<String> {
        if number >= MAX_QUESTION_NUMBER {
            return Err(ApiError { status: 400, code: "VALIDATION".into(), message: "question number out of range".into(), retry_after_s: None });
        }
        let body = self.request(Method::POST, "terminal", Some(&json!({"number": number})), Duration::from_secs(8)).await?.body;
        let path = body["url"].as_str().unwrap_or_default();
        crate::terminal::socket_url(&self.origin, path).map_err(|message| ApiError { status: 502, code: "MALFORMED".into(), message, retry_after_s: None })
    }

    /// One validated call from the renderer. Returns the server's JSON with the CSRF token removed.
    pub async fn renderer_call(&self, call: &CandidateCall) -> ApiResult<Value> {
        let (method, route, body) = call.to_request().map_err(|message| ApiError { status: 400, code: "VALIDATION".into(), message, retry_after_s: None })?;
        let timeout = match call {
            CandidateCall::Submit { .. } => Duration::from_secs(30),
            CandidateCall::Run { .. } => Duration::from_secs(90),
            _ => Duration::from_secs(8),
        };
        let mut body = self.request(method, &route, body.as_ref(), timeout).await?.body;
        if let Some(map) = body.as_object_mut() {
            map.remove("csrf");
        }
        Ok(body)
    }
}

pub fn status_ok(status: StatusCode) -> bool {
    status.is_success()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parse(value: Value) -> Result<CandidateCall, serde_json::Error> {
        serde_json::from_value(value)
    }

    /// The e2e run on Windows found this: a loopback (http) deployment built reqwest without a
    /// rustls crypto provider and the app panicked at start ("No provider set").
    #[test]
    fn plaintext_development_client_builds() {
        let deployment = Deployment {
            api: "http://127.0.0.1:18180".into(),
            gateway: "ws://127.0.0.1:18181/agent".into(),
            development: true,
            cert_dir: None,
            spki_sha256: vec![],
            trust_os_roots: false,
            require_client_certificate: false,
        };
        assert!(Api::new(&deployment, None).is_ok());
        assert!(build_client(&deployment, None, true).is_ok());
    }

    #[tokio::test]
    async fn check_calls_only_name_laptop_steps() {
        let deployment = Deployment {
            api: "http://127.0.0.1:9".into(),
            gateway: "ws://127.0.0.1:9/agent".into(),
            development: true,
            cert_dir: None,
            spki_sha256: vec![],
            trust_os_roots: false,
            require_client_certificate: false,
        };
        let api = Api::new(&deployment, None).unwrap();
        let credential = DeviceCredential::new("s", "c", "r");
        for step in ["room_scan", "../open", "id_face/../../x", ""] {
            assert_eq!(api.check_start(&credential, step).await.unwrap_err().status, 400, "{step}");
            assert_eq!(api.check_cancel(&credential, step).await.unwrap_err().status, 400, "{step}");
        }
        // A laptop step reaches the network (nothing listens on port 9: a network error, not a refusal).
        assert!(api.check_start(&credential, "voice_sample").await.unwrap_err().is_network());
    }

    #[test]
    fn renderer_calls_are_validated() {
        let call = parse(json!({"op": "answer", "number": 2, "value": "b", "version": 4})).unwrap();
        let (method, route, body) = call.to_request().unwrap();
        assert_eq!((method, route.as_str()), (Method::PATCH, "answer"));
        assert_eq!(body.unwrap(), json!({"number": 2, "value": "b", "version": 4}));
        assert!(parse(json!({"op": "answer", "number": 2, "value": "x", "version": 1, "csrf": "steal"})).is_err(), "unknown fields are refused");
        assert!(parse(json!({"op": "delete_everything"})).is_err());
        assert!(parse(json!({"op": "assessment", "number": -1})).is_err());
        assert!(parse(json!({"op": "assessment", "number": 20000})).unwrap().to_request().is_err());
        let long = "x".repeat(MAX_ANSWER_CHARS + 1);
        assert!(parse(json!({"op": "answer", "number": 0, "value": long, "version": 1})).unwrap().to_request().is_err());
        assert!(parse(json!({"op": "signal", "kind": "teleport"})).unwrap().to_request().is_err());
        let structured = parse(json!({"op": "answer", "number": 1, "value": {"choices": ["o-k9"]}, "version": 2})).unwrap().to_request().unwrap();
        assert_eq!(structured.2.unwrap()["value"], json!({"choices": ["o-k9"]}));
        assert!(parse(json!({"op": "answer", "number": 1, "value": 5, "version": 2})).unwrap().to_request().is_err(), "a bare number is no answer shape");
        let huge = json!({"files": [{"path": "a", "content": "x".repeat(MAX_ANSWER_BYTES)}]});
        assert!(parse(json!({"op": "run", "number": 1, "answer": huge})).unwrap().to_request().is_err());
        let run = parse(json!({"op": "run", "number": 1, "answer": {"language": "python", "code": "print(1)"}, "stdin": "3"})).unwrap().to_request().unwrap();
        assert_eq!((run.0, run.1.as_str()), (Method::POST, "run"));
        assert_eq!(parse(json!({"op": "section", "index": 2, "version": 7})).unwrap().to_request().unwrap().1, "section");
        let signal = parse(json!({"op": "signal", "kind": "focus_lost", "extra": {"occurred_at": 5}})).unwrap().to_request().unwrap();
        assert_eq!(signal.2.unwrap(), json!({"kind": "focus_lost", "occurred_at": 5}));
        assert!(parse(json!({"op": "signal", "kind": "state", "extra": {"kind": "hidden"}})).unwrap().to_request().is_err());
    }
}
