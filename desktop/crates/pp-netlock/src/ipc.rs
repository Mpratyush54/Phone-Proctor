//! The local protocol between the exam app and the service (network-lock-spec §2), and who may
//! use it.
//!
//! Newline-delimited JSON over a named pipe (Windows) or a Unix socket (macOS, Linux). The service
//! learns the peer's process id from the kernel (`GetNamedPipeClientProcessId`, `SO_PEERCRED`,
//! `LOCAL_PEERPID`), never from the message, and serves only the installed exam app: any other
//! program, including a copy of the app elsewhere, is refused (`pipe_denied`).

use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::path::{Path, PathBuf};

use crate::endpoints::AllowSpec;

pub const PROTOCOL_VERSION: u32 = 1;
/// Longest accepted line; a longer one closes the connection.
pub const MAX_LINE: usize = 16 * 1024;

#[cfg(windows)]
pub const PIPE_NAME: &str = r"\\.\pipe\PhoneProctorNetLock";
#[cfg(target_os = "macos")]
pub const SOCKET_PATH: &str = "/var/run/phone-proctor/netlock.sock";
#[cfg(all(unix, not(target_os = "macos")))]
pub const SOCKET_PATH: &str = "/run/phone-proctor/netlock.sock";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case", deny_unknown_fields)]
pub enum Request {
    Hello { v: u32, app_pid: u32 },
    Engage { session_id: String, allow: AllowSpec },
    UpdateEndpoints { allow: AllowSpec },
    Release { reason: String },
    Heartbeat { seq: u64 },
    Status,
    /// Hotspot facts (Wi-Fi, gateway, peers, traffic) read with the service's privileges.
    NetworkStatus,
}

/// The service's answer to one request.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
pub struct Reply {
    pub ok: bool,
    /// ready | engaged | released | failed
    pub state: String,
    #[serde(default)]
    pub filters: usize,
    #[serde(default)]
    pub endpoints: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    /// Extra facts (status: tamper observations; network_status: the hotspot facts).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<Value>,
}

/// Sent by the service unprompted.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Event {
    /// released | tampered | intact
    pub event: String,
    pub reason: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<Value>,
}

/// Anything the service writes: a reply or an event.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum ServiceMessage {
    Event(Event),
    Reply(Reply),
}

pub fn encode<T: Serialize>(value: &T) -> String {
    let mut s = serde_json::to_string(value).unwrap_or_else(|_| "{}".into());
    s.push('\n');
    s
}

pub fn parse_request(line: &str) -> Result<Request, String> {
    if line.len() > MAX_LINE {
        return Err("too_long".into());
    }
    serde_json::from_str(line.trim()).map_err(|_| "bad_request".to_string())
}

// ------------------------------------------------------------------------------- authorization

/// What the kernel says about the connecting process.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Peer {
    pub pid: u32,
    /// The program image path; None when it could not be read.
    pub exe: Option<PathBuf>,
    /// Authenticode (Windows) result; None when not checked.
    pub signed: Option<bool>,
}

/// Which programs may use the service.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AuthPolicy {
    pub allowed: Vec<PathBuf>,
    /// The app must carry a valid code signature (Windows: when the service itself is signed).
    pub require_signed: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Denied {
    /// The pid in `hello` is not the process at the other end.
    PidMismatch,
    /// The program image could not be read.
    UnknownProcess,
    /// Not the installed exam app.
    NotExamApp,
    /// The app is not validly signed.
    Unsigned,
}

impl Denied {
    pub fn as_str(self) -> &'static str {
        match self {
            Denied::PidMismatch => "pid_mismatch",
            Denied::UnknownProcess => "unknown_process",
            Denied::NotExamApp => "not_exam_app",
            Denied::Unsigned => "unsigned",
        }
    }
}

/// Compare program paths the way the OS does: case-insensitively on Windows and macOS (default
/// volumes), without Windows' `\\?\` prefix. A Linux `(deleted)` image never matches.
pub fn same_program(a: &Path, b: &Path) -> bool {
    fn norm(p: &Path) -> String {
        let s = p.to_string_lossy().replace('/', std::path::MAIN_SEPARATOR_STR);
        let s = s.strip_prefix(r"\\?\").unwrap_or(&s).to_owned();
        if cfg!(any(windows, target_os = "macos")) { s.to_lowercase() } else { s }
    }
    let (a, b) = (norm(a), norm(b));
    !a.is_empty() && !a.ends_with(" (deleted)") && a == b
}

pub fn authorize(policy: &AuthPolicy, peer: &Peer, hello_pid: u32) -> Result<(), Denied> {
    if peer.pid == 0 || peer.pid != hello_pid {
        return Err(Denied::PidMismatch);
    }
    let exe = peer.exe.as_deref().ok_or(Denied::UnknownProcess)?;
    if !policy.allowed.iter().any(|allowed| same_program(allowed, exe)) {
        return Err(Denied::NotExamApp);
    }
    if policy.require_signed && peer.signed != Some(true) {
        return Err(Denied::Unsigned);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn requests_round_trip_in_the_spec_shape() {
        let r = parse_request(r#"{"v":1,"op":"hello","app_pid":42}"#).unwrap();
        assert_eq!(r, Request::Hello { v: 1, app_pid: 42 });
        let r = parse_request(r#"{"op":"engage","session_id":"s","allow":{"origins":["https://exam.example"],"gateway":"wss://exam.example/agent","media":"wss://lk.example","ice":["turn:t.example"]}}"#).unwrap();
        match r {
            Request::Engage { allow, .. } => assert_eq!(allow.media.as_deref(), Some("wss://lk.example")),
            other => panic!("{other:?}"),
        }
        assert_eq!(parse_request(r#"{"op":"heartbeat","seq":3}"#).unwrap(), Request::Heartbeat { seq: 3 });
        assert_eq!(parse_request(r#"{"op":"release","reason":"end"}"#).unwrap(), Request::Release { reason: "end".into() });
        let line = encode(&Request::Status);
        assert_eq!(line, "{\"op\":\"status\"}\n");
    }

    #[test]
    fn malformed_unknown_and_oversized_requests_are_refused() {
        assert!(parse_request("not json").is_err());
        assert!(parse_request(r#"{"op":"engage_everything"}"#).is_err());
        assert!(parse_request(r#"{"op":"heartbeat","seq":1,"extra":true}"#).is_err());
        let huge = format!(r#"{{"op":"release","reason":"{}"}}"#, "x".repeat(MAX_LINE));
        assert_eq!(parse_request(&huge).unwrap_err(), "too_long");
    }

    #[test]
    fn service_messages_parse_as_event_or_reply() {
        let e: ServiceMessage = serde_json::from_value(json!({"event":"tampered","reason":"filters_removed"})).unwrap();
        assert!(matches!(e, ServiceMessage::Event(ref ev) if ev.reason == "filters_removed"));
        let r: ServiceMessage = serde_json::from_value(json!({"ok":true,"state":"engaged","filters":12,"endpoints":3})).unwrap();
        assert!(matches!(r, ServiceMessage::Reply(ref rep) if rep.filters == 12 && rep.ok));
    }

    fn app() -> PathBuf {
        if cfg!(windows) { PathBuf::from(r"C:\Program Files\Phone-Proctor Exam\phone-proctor-exam.exe") } else { PathBuf::from("/usr/bin/phone-proctor-exam") }
    }
    fn policy(require_signed: bool) -> AuthPolicy {
        AuthPolicy { allowed: vec![app()], require_signed }
    }

    #[test]
    fn only_the_installed_app_with_its_own_pid_is_served() {
        let peer = Peer { pid: 77, exe: Some(app()), signed: Some(true) };
        assert_eq!(authorize(&policy(true), &peer, 77), Ok(()));
        assert_eq!(authorize(&policy(true), &peer, 78), Err(Denied::PidMismatch), "hello must name the connected process");
        let other = Peer { exe: Some(PathBuf::from(if cfg!(windows) { r"C:\Users\s\Downloads\phone-proctor-exam.exe" } else { "/tmp/phone-proctor-exam" })), ..peer.clone() };
        assert_eq!(authorize(&policy(false), &other, 77), Err(Denied::NotExamApp), "a copy elsewhere is not the app");
        let unknown = Peer { exe: None, ..peer.clone() };
        assert_eq!(authorize(&policy(false), &unknown, 77), Err(Denied::UnknownProcess));
        let unsigned = Peer { signed: Some(false), ..peer.clone() };
        assert_eq!(authorize(&policy(true), &unsigned, 77), Err(Denied::Unsigned));
        assert_eq!(authorize(&policy(false), &unsigned, 77), Ok(()), "signature only when required");
        let unchecked = Peer { signed: None, ..peer.clone() };
        assert_eq!(authorize(&policy(true), &unchecked, 77), Err(Denied::Unsigned), "unchecked is not signed");
        let zero = Peer { pid: 0, ..peer };
        assert_eq!(authorize(&policy(false), &zero, 0), Err(Denied::PidMismatch));
    }

    #[test]
    fn program_paths_compare_like_the_os() {
        assert!(!same_program(Path::new("/usr/bin/phone-proctor-exam (deleted)"), Path::new("/usr/bin/phone-proctor-exam (deleted)")));
        assert!(!same_program(Path::new(""), Path::new("")));
        #[cfg(windows)]
        {
            assert!(same_program(Path::new(r"\\?\C:\Program Files\A\app.exe"), Path::new(r"c:\program files\a\APP.EXE")));
            assert!(same_program(Path::new("C:/Program Files/A/app.exe"), Path::new(r"C:\Program Files\A\app.exe")));
        }
        #[cfg(all(unix, not(target_os = "macos")))]
        assert!(!same_program(Path::new("/usr/bin/App"), Path::new("/usr/bin/app")), "Linux paths are case-sensitive");
    }
}
