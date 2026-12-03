//! Sign-in (server/src/candidate-login.ts; agent/remote.py sign_in / signed_in_enrollment).

use serde_json::{json, Value};

use crate::api::{Api, ApiError};
use crate::credentials::DeviceCredential;

pub const SIGN_IN_REFUSED_TEXT: &str = "That User ID or password isn't right. Check them on your sign-in slip and try again.";
pub const MISSING_SIGN_IN_TEXT: &str = "Enter your User ID and password, and agree to the camera and integrity notices to continue.";
pub const TOKEN_REFUSED_TEXT: &str = "That laptop token isn't valid or was already used. Check it with your invigilator.";
pub const EXAM_NOT_OPEN_TEXT: &str = "This exam isn't open for connections right now. Check with your invigilator.";
pub const EXAM_ENDED_TEXT: &str = "Your exam has already ended, so this laptop can't connect to it. Check with your invigilator.";
pub const TOO_MANY_ATTEMPTS_TEXT: &str = "Too many attempts. Wait a minute, then try again.";
pub const SERVICE_TROUBLE_TEXT: &str = "The exam service is having trouble. Try again in a moment, or tell your invigilator.";
pub const NETWORK_TROUBLE_TEXT: &str = "The exam service could not connect. Check your network and contact your invigilator.";

/// The candidate-facing sentence for a refused laptop token.
pub fn enrollment_refusal_text(status: u16, server_message: &str) -> String {
    let text = server_message.to_lowercase();
    match status {
        0 => NETWORK_TROUBLE_TEXT,
        429 => TOO_MANY_ATTEMPTS_TEXT,
        s if s >= 500 => SERVICE_TROUBLE_TEXT,
        409 if text.contains("not open") || text.contains("closed") => EXAM_NOT_OPEN_TEXT,
        409 if text.contains("ended") || text.contains("active attempt") => EXAM_ENDED_TEXT,
        _ => TOKEN_REFUSED_TEXT,
    }
    .to_owned()
}

/// The candidate-facing sentence for a refused sign-in. Never says whether a User ID exists.
pub fn sign_in_refusal_text(error: &ApiError) -> String {
    let message = error.message.as_str();
    match error.status {
        0 => NETWORK_TROUBLE_TEXT.into(),
        400 => MISSING_SIGN_IN_TEXT.into(),
        401 => SIGN_IN_REFUSED_TEXT.into(),
        429 if message.starts_with("Too many attempts") => message.into(),
        429 => TOO_MANY_ATTEMPTS_TEXT.into(),
        s if s >= 500 => SERVICE_TROUBLE_TEXT.into(),
        409 if error.code == "NO_OPEN_EXAM" && !message.is_empty() => message.into(),
        409 if message.to_lowercase().contains("not open") || message.to_lowercase().contains("closed") => EXAM_NOT_OPEN_TEXT.into(),
        409 => EXAM_ENDED_TEXT.into(),
        _ => SIGN_IN_REFUSED_TEXT.into(),
    }
}

/// Normalised User ID (spaces collapsed, lower case), as the server and the Qt app.
pub fn user_key(user_id: &str) -> String {
    user_id.split_whitespace().collect::<Vec<_>>().join(" ").to_lowercase()
}

/// The local folder for one candidate's exam on this server: stable, so a later sign-in finds the
/// laptop's saved credential (remote.sign_in_folder: uuid5(NAMESPACE_URL, "api|sign-in|key|exam")).
pub fn sign_in_folder(api: &str, user_id: &str, exam_id: &str) -> String {
    let name = format!("{}|sign-in|{}|{}", api.trim_end_matches('/'), user_key(user_id), exam_id);
    uuid::Uuid::new_v5(&uuid::Uuid::NAMESPACE_URL, name.as_bytes()).to_string()
}

/// Keystore name for the list of this candidate's recent exams on this server.
pub fn known_exams_key(api: &str, user_id: &str) -> String {
    use sha2::Digest;
    let digest = sha2::Sha256::digest(format!("{}|{}", api.trim_end_matches('/'), user_key(user_id)).as_bytes());
    format!("signin/{}", &hex::encode(digest)[..32])
}

#[derive(Debug, Clone, PartialEq)]
pub struct ExamChoice {
    pub exam_id: String,
    pub title: String,
    pub code: String,
}

#[derive(Debug)]
pub enum SignInOutcome {
    /// Several exams are open: the candidate chooses one, then signs in again with it.
    Choose(Vec<ExamChoice>),
    /// Signed in. `new_credential` is Some when the server enrolled this laptop (to be saved
    /// before anything else); None when the saved credential was kept.
    SignedIn { exam_id: String, title: String, folder: String, session_id: String, device_credential_id: String, new_credential: Option<DeviceCredential> },
}

/// Sign in, offering the laptop's saved credentials for this candidate's recent exams.
pub async fn signed_in_enrollment(
    api: &Api,
    user_id: &str,
    password: &str,
    exam_id: Option<&str>,
    saved: &[DeviceCredential],
) -> Result<SignInOutcome, ApiError> {
    let devices: Vec<Value> = saved
        .iter()
        .take(5)
        .map(|c| json!({"session_id": c.session_id, "device_credential_id": c.device_credential_id, "refresh_token": c.refresh_token.as_str()}))
        .collect();
    let body = api.sign_in(user_id, password, &devices, exam_id).await?;
    interpret(api.origin(), user_id, &body)
}

fn malformed() -> ApiError {
    ApiError { status: 200, code: "MALFORMED".into(), message: "The sign-in response omitted a required device credential".into(), retry_after_s: None }
}

pub fn interpret(origin: &str, user_id: &str, body: &Value) -> Result<SignInOutcome, ApiError> {
    if let Some(list) = body["choose_exam"].as_array() {
        let choices = list
            .iter()
            .filter_map(|item| {
                Some(ExamChoice {
                    exam_id: item["exam_id"].as_str()?.to_owned(),
                    title: item["title"].as_str().unwrap_or_default().to_owned(),
                    code: item["code"].as_str().unwrap_or_default().to_owned(),
                })
            })
            .collect();
        return Ok(SignInOutcome::Choose(choices));
    }
    let exam_id = body["exam"]["id"].as_str().filter(|s| !s.is_empty()).ok_or_else(malformed)?.to_owned();
    let session_id = body["session_id"].as_str().filter(|s| !s.is_empty()).ok_or_else(malformed)?.to_owned();
    let device_id = body["device_credential_id"].as_str().filter(|s| !s.is_empty()).ok_or_else(malformed)?.to_owned();
    let new_credential = if body["reused"] == json!(true) {
        None
    } else {
        let token = body["refresh_token"].as_str().filter(|s| !s.is_empty()).ok_or_else(malformed)?;
        let mut credential = DeviceCredential::new(&session_id, &device_id, token);
        credential.family_id = body["family_id"].as_str().map(str::to_owned);
        credential.sign_in = true;
        if !credential.valid() {
            return Err(malformed());
        }
        Some(credential)
    };
    Ok(SignInOutcome::SignedIn {
        folder: sign_in_folder(origin, user_id, &exam_id),
        title: body["exam"]["title"].as_str().unwrap_or_default().to_owned(),
        exam_id,
        session_id,
        device_credential_id: device_id,
        new_credential,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn err(status: u16, code: &str, message: &str) -> ApiError {
        ApiError { status, code: code.into(), message: message.into(), retry_after_s: None }
    }

    #[test]
    fn refusals_never_reveal_whether_a_user_exists() {
        assert_eq!(sign_in_refusal_text(&err(401, "AUTH_DENIED", "User not found")), SIGN_IN_REFUSED_TEXT);
        assert_eq!(sign_in_refusal_text(&err(429, "QUOTA", "Too many attempts for this User ID. Wait 30 seconds, then try again.")),
                   "Too many attempts for this User ID. Wait 30 seconds, then try again.");
        assert_eq!(sign_in_refusal_text(&err(429, "QUOTA", "slow down")), TOO_MANY_ATTEMPTS_TEXT);
        assert_eq!(sign_in_refusal_text(&err(409, "NO_OPEN_EXAM", "There is no exam open for you right now.")), "There is no exam open for you right now.");
        assert_eq!(sign_in_refusal_text(&err(503, "", "")), SERVICE_TROUBLE_TEXT);
        assert_eq!(sign_in_refusal_text(&ApiError::network()), NETWORK_TROUBLE_TEXT);
        assert_eq!(enrollment_refusal_text(409, "Exam is closed"), EXAM_NOT_OPEN_TEXT);
    }

    #[test]
    fn folder_is_stable_and_matches_python() {
        // uuid.uuid5(uuid.NAMESPACE_URL, "https://exam.example|sign-in|roll 42|e1")
        let a = sign_in_folder("https://exam.example/", "  Roll   42 ", "e1");
        assert_eq!(a, sign_in_folder("https://exam.example", "roll 42", "e1"));
        assert_eq!(a, uuid::Uuid::new_v5(&uuid::Uuid::NAMESPACE_URL, b"https://exam.example|sign-in|roll 42|e1").to_string());
        assert_ne!(a, sign_in_folder("https://exam.example", "roll 42", "e2"));
    }

    #[test]
    fn interprets_new_reused_and_choose() {
        let s = "11111111-1111-1111-1111-111111111111";
        let d = "22222222-2222-2222-2222-222222222222";
        let new = interpret("https://x", "u", &json!({"exam": {"id": "e", "title": "Bio"}, "session_id": s, "device_credential_id": d, "refresh_token": "t", "reused": false})).unwrap();
        match new {
            SignInOutcome::SignedIn { new_credential: Some(c), title, .. } => {
                assert!(c.sign_in);
                assert_eq!(title, "Bio");
            }
            other => panic!("{other:?}"),
        }
        let reused = interpret("https://x", "u", &json!({"exam": {"id": "e"}, "session_id": s, "device_credential_id": d, "reused": true})).unwrap();
        assert!(matches!(reused, SignInOutcome::SignedIn { new_credential: None, .. }));
        let missing = interpret("https://x", "u", &json!({"exam": {"id": "e"}, "session_id": s, "device_credential_id": d, "reused": false}));
        assert!(missing.is_err(), "a new enrollment without a token is refused");
        let choose = interpret("https://x", "u", &json!({"choose_exam": [{"exam_id": "a", "title": "A", "code": "A1"}, {"title": "no id"}]})).unwrap();
        match choose {
            SignInOutcome::Choose(list) => assert_eq!(list, vec![ExamChoice { exam_id: "a".into(), title: "A".into(), code: "A1".into() }]),
            other => panic!("{other:?}"),
        }
    }
}
