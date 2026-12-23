//! Gateway message builders (agent/protocol_client.py).

use serde_json::{json, Value};

use crate::clock;
use crate::credentials::DeviceCredential;

fn envelope(kind: &str, payload: Value) -> Value {
    json!({"v": 1, "type": kind, "msg_id": uuid::Uuid::new_v4().to_string(), "ts": clock::iso_now(), "payload": payload})
}

pub fn hello(credential: &DeviceCredential) -> Value {
    envelope("hello", json!({"device_credential_id": credential.device_credential_id, "session_id": credential.session_id}))
}

pub fn resume(credential: &DeviceCredential, last_acked: i64, connection_generation: i64) -> Value {
    envelope(
        "resume",
        json!({
            "device_credential_id": credential.device_credential_id,
            "refresh_token": credential.refresh_token.as_str(),
            "session_id": credential.session_id,
            "last_acked_seq": last_acked,
            "connection_generation": connection_generation,
        }),
    )
}

pub fn heartbeat() -> Value {
    envelope("heartbeat", json!({"rtt_ms": 0}))
}

pub fn agent_status(payload: Value) -> Value {
    json!({"v": 1, "type": "agent-status", "payload": payload})
}

pub fn command_result(command_id: &Value, ok: bool, observed: &str, error: &Value, displayed_at: Option<&Value>) -> Value {
    let mut payload = json!({"command_id": command_id, "ok": ok, "observed_lifecycle_state": observed, "error": error});
    if let Some(at) = displayed_at.filter(|v| !v.is_null()) {
        payload["displayed_at"] = at.clone();
    }
    json!({"v": 1, "type": "command-result", "payload": payload})
}

pub fn live_frame(kind: &str, jpeg: &[u8]) -> Value {
    use base64::Engine;
    json!({"v": 1, "type": "live-frame", "payload": {"kind": kind, "data": base64::engine::general_purpose::STANDARD.encode(jpeg)}})
}

/// Upgrade headers carrying the device credential (#127).
pub fn upgrade_headers(credential: &DeviceCredential) -> Vec<(&'static str, String)> {
    vec![
        ("x-session-id", credential.session_id.clone()),
        ("x-device-credential-id", credential.device_credential_id.clone()),
        ("authorization", format!("Bearer {}", credential.refresh_token.as_str())),
    ]
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cred() -> DeviceCredential {
        DeviceCredential::new("11111111-1111-1111-1111-111111111111", "22222222-2222-2222-2222-222222222222", "secret")
    }

    #[test]
    fn hello_and_resume_carry_the_credential() {
        let hello = hello(&cred());
        assert_eq!(hello["type"], "hello");
        assert_eq!(hello["v"], 1);
        assert_eq!(hello["payload"]["session_id"], "11111111-1111-1111-1111-111111111111");
        assert!(hello["payload"].get("refresh_token").is_none(), "hello never carries the secret");
        let resume = resume(&cred(), 7, 2);
        assert_eq!(resume["payload"]["last_acked_seq"], 7);
        assert_eq!(resume["payload"]["refresh_token"], "secret");
        assert!(resume["ts"].as_str().unwrap().ends_with('Z'));
    }

    #[test]
    fn command_result_shape() {
        let r = command_result(&json!("c1"), true, "IN_EXAM", &Value::Null, Some(&json!(12.5)));
        assert_eq!(r["payload"]["displayed_at"], 12.5);
        let r = command_result(&json!("c1"), false, "READY", &json!("no"), None);
        assert!(r["payload"].get("displayed_at").is_none());
    }
}
