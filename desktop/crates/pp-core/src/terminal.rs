//! The coding terminal relay (contracts/v1/schemas/terminal.schema.json).
//!
//! The exam page has no network access, so Rust opens the server's terminal WebSocket for it: it
//! takes the one-time ticket from `POST /api/v1/candidate/terminal` (with the candidate session the
//! page never sees), connects with the app's pinned TLS, sends the `start` message, and relays
//! messages both ways. Everything the page sends is checked against the schema's client messages;
//! everything the server sends is checked against its server messages and re-built field by field,
//! so the page only ever receives the documented shapes.

use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Map, Value};
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::{mpsc, Notify};
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::protocol::WebSocketConfig;
use tokio_tungstenite::tungstenite::Message;

pub const LANGUAGES: [&str; 5] = ["python", "c", "cpp", "java", "javascript"];
pub const MAX_CODE: usize = 64_000;
pub const MAX_FILES: usize = 30;
pub const MAX_STDIN: usize = 4_000;
/// Largest server message relayed to the page (the server caps output chunks well below this).
pub const MAX_SERVER_MESSAGE: usize = 256 * 1024;
const KILL_REASONS: [&str; 10] = ["time_limit", "memory_limit", "output_limit", "input_limit", "session_limit", "candidate", "exam_paused", "no_start", "refused", "internal"];

fn string_ok(value: &Value, max_chars: usize) -> bool {
    value.as_str().is_some_and(|s| s.chars().count() <= max_chars)
}

/// The `start` message for a session, from what the page asked for: `{}` (SQL console) or
/// `{language, code}` / `{language, files}` (programs).
pub fn start_message(start: &Value) -> Result<Value, String> {
    let fields = start.as_object().ok_or("start must be an object")?;
    let mut out = Map::new();
    out.insert("type".into(), json!("start"));
    for (key, value) in fields {
        match key.as_str() {
            "language" if value.as_str().is_some_and(|l| LANGUAGES.contains(&l)) => {}
            "code" if string_ok(value, MAX_CODE) => {}
            "files" => {
                let files = value.as_array().ok_or("files must be a list")?;
                if files.len() > MAX_FILES {
                    return Err("too many files".into());
                }
                for file in files {
                    let f = file.as_object().ok_or("a file must be an object")?;
                    if f.len() != 2 || !string_ok(&f["path"], 200) || !string_ok(&f["content"], MAX_CODE) {
                        return Err("a file must have only a path and its content".into());
                    }
                }
            }
            _ => return Err(format!("start field {key} is not allowed")),
        }
        out.insert(key.clone(), value.clone());
    }
    if serde_json::to_string(&out).map(|s| s.len()).unwrap_or(usize::MAX) > MAX_SERVER_MESSAGE {
        return Err("start is too large".into());
    }
    Ok(Value::Object(out))
}

/// A message the page may send after `start`: stdin, eof, kill or resize.
pub fn client_message(message: &Value) -> Result<Value, String> {
    let fields = message.as_object().ok_or("a terminal message must be an object")?;
    let only = |keys: &[&str]| fields.keys().all(|k| keys.contains(&k.as_str()));
    match fields.get("type").and_then(Value::as_str) {
        Some("stdin") if only(&["type", "data"]) && string_ok(&fields["data"], MAX_STDIN) => Ok(json!({"type": "stdin", "data": fields["data"]})),
        Some(kind @ ("eof" | "kill")) if only(&["type"]) => Ok(json!({"type": kind})),
        Some("resize") if only(&["type", "cols", "rows"]) => {
            let cols = fields["cols"].as_u64().filter(|c| (1..=500).contains(c)).ok_or("cols out of range")?;
            let rows = fields["rows"].as_u64().filter(|r| (1..=200).contains(r)).ok_or("rows out of range")?;
            Ok(json!({"type": "resize", "cols": cols, "rows": rows}))
        }
        _ => Err("not a terminal client message".into()),
    }
}

/// A server message as the page receives it, or None when it is not one of the schema's shapes.
pub fn server_message(text: &str) -> Option<Value> {
    if text.len() > MAX_SERVER_MESSAGE {
        return None;
    }
    let m: Value = serde_json::from_str(text).ok()?;
    let number = |v: &Value| v.as_f64().map(|n| json!(n));
    match m["type"].as_str()? {
        "ready" => Some(json!({"type": "ready", "session": m["session"].as_str()?, "limits": m["limits"].as_object()?.clone()})),
        "compile" => Some(json!({"type": "compile", "ok": m["ok"].as_bool()?, "output": m["output"].as_str()?})),
        kind @ ("stdout" | "stderr") => Some(json!({"type": kind, "data": m["data"].as_str()?})),
        "exit" => Some(json!({"type": "exit", "code": if m["code"].is_null() { Value::Null } else { json!(m["code"].as_i64()?) }, "timeMs": number(&m["timeMs"])?, "memoryKb": number(&m["memoryKb"])?})),
        "killed" => KILL_REASONS.contains(&m["reason"].as_str()?).then(|| json!({"type": "killed", "reason": m["reason"]})),
        "error" => Some(json!({"type": "error", "message": m["message"].as_str()?})),
        _ => None,
    }
}

/// The socket address for a ticket URL from the server (`/api/v1/candidate/terminal?ticket=<64 hex>`),
/// on the API origin only.
pub fn socket_url(origin: &str, path: &str) -> Result<String, String> {
    let ticket = path.strip_prefix("/api/v1/candidate/terminal?ticket=").ok_or("unexpected terminal address")?;
    if ticket.len() != 64 || !ticket.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)) {
        return Err("unexpected terminal ticket".into());
    }
    let base = if let Some(rest) = origin.strip_prefix("https://") {
        format!("wss://{rest}")
    } else if let Some(rest) = origin.strip_prefix("http://") {
        format!("ws://{rest}")
    } else {
        return Err("unexpected API origin".into());
    };
    Ok(format!("{base}{path}"))
}

/// One open terminal session. Dropping it (or `close`) ends the session.
pub struct TerminalRelay {
    outgoing: mpsc::UnboundedSender<Value>,
    stop: Arc<Notify>,
}

impl TerminalRelay {
    /// Connect, send `start`, then relay until either side closes. `on_message` receives each
    /// server message (validated) and finally `{"type": "closed"}`.
    pub async fn open(url: &str, tls: Option<Arc<rustls::ClientConfig>>, start: Value, on_message: impl Fn(Value) + Send + Sync + 'static) -> Result<TerminalRelay, String> {
        crate::tls::install_default_provider();
        let start = start_message(&start)?;
        let request = url.into_client_request().map_err(|_| "terminal address")?;
        let mut config = WebSocketConfig::default();
        config.max_message_size = Some(MAX_SERVER_MESSAGE);
        config.max_frame_size = Some(MAX_SERVER_MESSAGE);
        let connector = tls.map(tokio_tungstenite::Connector::Rustls);
        let attempt = tokio_tungstenite::connect_async_tls_with_config(request, Some(config), true, connector);
        let (mut socket, _) = match tokio::time::timeout(Duration::from_secs(10), attempt).await {
            Ok(Ok(connected)) => connected,
            Ok(Err(_)) => return Err("The terminal could not connect to the exam server.".into()),
            Err(_) => return Err("The terminal took too long to connect.".into()),
        };
        socket.send(Message::Text(start.to_string())).await.map_err(|_| "The terminal could not start.")?;
        let (outgoing, mut queue) = mpsc::unbounded_channel::<Value>();
        let stop = Arc::new(Notify::new());
        let stopped = stop.clone();
        tokio::spawn(async move {
            loop {
                tokio::select! {
                    incoming = socket.next() => match incoming {
                        Some(Ok(Message::Text(text))) => {
                            if let Some(message) = server_message(&text) {
                                on_message(message);
                            } else {
                                log::warn!("terminal: dropped a message outside the schema");
                            }
                        }
                        Some(Ok(Message::Ping(_) | Message::Pong(_) | Message::Frame(_))) => {}
                        Some(Ok(Message::Binary(_))) => log::warn!("terminal: dropped a binary message"),
                        Some(Ok(Message::Close(_))) | Some(Err(_)) | None => break,
                    },
                    next = queue.recv() => match next {
                        Some(message) => if socket.send(Message::Text(message.to_string())).await.is_err() { break },
                        None => { let _ = socket.close(None).await; break; }
                    },
                    _ = stopped.notified() => { let _ = socket.close(None).await; break; }
                }
            }
            on_message(json!({"type": "closed"}));
        });
        Ok(TerminalRelay { outgoing, stop })
    }

    /// Send one page message (validated: stdin, eof, kill, resize).
    pub fn send(&self, message: &Value) -> Result<(), String> {
        let message = client_message(message)?;
        self.outgoing.send(message).map_err(|_| "The terminal has closed.".to_string())
    }

    pub fn close(&self) {
        self.stop.notify_one();
    }
}

impl Drop for TerminalRelay {
    fn drop(&mut self) {
        self.stop.notify_one();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;
    use tokio::net::TcpListener;

    #[test]
    fn page_messages_are_limited_to_the_schema() {
        assert_eq!(client_message(&json!({"type": "stdin", "data": "5\n"})).unwrap(), json!({"type": "stdin", "data": "5\n"}));
        assert_eq!(client_message(&json!({"type": "eof"})).unwrap(), json!({"type": "eof"}));
        assert_eq!(client_message(&json!({"type": "kill"})).unwrap(), json!({"type": "kill"}));
        assert_eq!(client_message(&json!({"type": "resize", "cols": 80, "rows": 14})).unwrap(), json!({"type": "resize", "cols": 80, "rows": 14}));
        assert!(client_message(&json!({"type": "stdin", "data": "x".repeat(MAX_STDIN + 1)})).is_err(), "chunk limit");
        assert!(client_message(&json!({"type": "stdin", "data": "x", "ticket": "steal"})).is_err(), "no extra fields");
        assert!(client_message(&json!({"type": "start", "code": "x"})).is_err(), "start is Rust's, sent once");
        assert!(client_message(&json!({"type": "resize", "cols": 100000, "rows": 1})).is_err());
        assert!(client_message(&json!({"type": "eof", "x": 1})).is_err());
        assert!(client_message(&json!("stdin")).is_err());
    }

    #[test]
    fn start_carries_only_the_code() {
        assert_eq!(start_message(&json!({})).unwrap(), json!({"type": "start"}));
        assert_eq!(start_message(&json!({"language": "python", "code": "print(1)"})).unwrap(), json!({"type": "start", "language": "python", "code": "print(1)"}));
        let files = json!({"language": "java", "files": [{"path": "Main.java", "content": "class Main {}"}]});
        assert_eq!(start_message(&files).unwrap()["files"][0]["path"], "Main.java");
        assert!(start_message(&json!({"language": "bash", "code": "rm -rf /"})).is_err());
        assert!(start_message(&json!({"language": "python", "code": "x", "type": "stdin"})).is_err());
        assert!(start_message(&json!({"files": [{"path": "a", "content": "b", "mode": "755"}]})).is_err());
        assert!(start_message(&json!({"code": "x".repeat(MAX_CODE + 1)})).is_err());
        assert!(start_message(&json!({"files": (0..31).map(|i| json!({"path": i.to_string(), "content": ""})).collect::<Vec<_>>()})).is_err());
    }

    #[test]
    fn server_messages_are_rebuilt_to_the_schema() {
        assert_eq!(server_message(r#"{"type":"stdout","data":"hi\n","html":"<script>"}"#).unwrap(), json!({"type": "stdout", "data": "hi\n"}));
        assert_eq!(server_message(r#"{"type":"exit","code":0,"timeMs":12,"memoryKb":900}"#).unwrap()["code"], 0);
        assert_eq!(server_message(r#"{"type":"exit","code":null,"timeMs":12,"memoryKb":900}"#).unwrap()["code"], Value::Null);
        assert_eq!(server_message(r#"{"type":"killed","reason":"time_limit"}"#).unwrap()["reason"], "time_limit");
        assert!(server_message(r#"{"type":"killed","reason":"<b>"}"#).is_none());
        assert!(server_message(r#"{"type":"navigate","url":"https://evil"}"#).is_none());
        assert!(server_message(r#"{"type":"stdout","data":5}"#).is_none());
        assert!(server_message("not json").is_none());
        assert_eq!(server_message(r#"{"type":"ready","session":"s","limits":{"sessionMs":1}}"#).unwrap()["session"], "s");
    }

    #[test]
    fn the_socket_is_on_the_api_origin_with_a_ticket() {
        let ticket = "a".repeat(64);
        assert_eq!(socket_url("https://exam.example", &format!("/api/v1/candidate/terminal?ticket={ticket}")).unwrap(), format!("wss://exam.example/api/v1/candidate/terminal?ticket={ticket}"));
        assert_eq!(socket_url("http://127.0.0.1:18180", &format!("/api/v1/candidate/terminal?ticket={ticket}")).unwrap(), format!("ws://127.0.0.1:18180/api/v1/candidate/terminal?ticket={ticket}"));
        assert!(socket_url("https://exam.example", "//evil.example/x").is_err());
        assert!(socket_url("https://exam.example", "/api/v1/candidate/terminal?ticket=short").is_err());
        assert!(socket_url("https://exam.example", &format!("/api/v1/candidate/terminal?ticket={ticket}&x=1")).is_err());
    }

    /// A real socket: start goes first, stdin is relayed, the server's output comes back, and the
    /// page learns when the session closed.
    #[tokio::test]
    async fn relays_a_session_over_a_real_socket() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = tokio::spawn(async move {
            let (tcp, _) = listener.accept().await.unwrap();
            let mut ws = tokio_tungstenite::accept_async(tcp).await.unwrap();
            let first: Value = match ws.next().await.unwrap().unwrap() { Message::Text(t) => serde_json::from_str(&t).unwrap(), other => panic!("{other:?}") };
            ws.send(Message::Text(json!({"type": "ready", "session": "s1", "limits": {}}).to_string())).await.unwrap();
            ws.send(Message::Text(json!({"type": "stdout", "data": "name? ", "extra": 1}).to_string())).await.unwrap();
            ws.send(Message::Text(json!({"type": "teleport"}).to_string())).await.unwrap();
            let line: Value = match ws.next().await.unwrap().unwrap() { Message::Text(t) => serde_json::from_str(&t).unwrap(), other => panic!("{other:?}") };
            ws.send(Message::Text(json!({"type": "stdout", "data": format!("hi {}", line["data"].as_str().unwrap())}).to_string())).await.unwrap();
            ws.send(Message::Text(json!({"type": "exit", "code": 0, "timeMs": 5, "memoryKb": 100}).to_string())).await.unwrap();
            ws.close(None).await.unwrap();
            (first, line)
        });
        let received = Arc::new(Mutex::new(Vec::<Value>::new()));
        let sink = received.clone();
        let relay = TerminalRelay::open(&format!("ws://127.0.0.1:{port}/t"), None, json!({"language": "python", "code": "print(input())"}), move |m| sink.lock().unwrap().push(m)).await.unwrap();
        for _ in 0..100 {
            if received.lock().unwrap().len() >= 2 { break; }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert!(relay.send(&json!({"type": "stdin", "data": "x", "ticket": "t"})).is_err());
        relay.send(&json!({"type": "stdin", "data": "ada\n"})).unwrap();
        let (first, line) = server.await.unwrap();
        assert_eq!(first, json!({"type": "start", "language": "python", "code": "print(input())"}));
        assert_eq!(line, json!({"type": "stdin", "data": "ada\n"}));
        for _ in 0..100 {
            if received.lock().unwrap().last() == Some(&json!({"type": "closed"})) { break; }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        let got = received.lock().unwrap().clone();
        assert_eq!(got, vec![
            json!({"type": "ready", "session": "s1", "limits": {}}),
            json!({"type": "stdout", "data": "name? "}),
            json!({"type": "stdout", "data": "hi ada\n"}),
            json!({"type": "exit", "code": 0, "timeMs": 5.0, "memoryKb": 100.0}),
            json!({"type": "closed"}),
        ]);
    }

    #[tokio::test]
    async fn a_refused_connection_is_an_error_not_a_hang() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        drop(listener);
        assert!(TerminalRelay::open(&format!("ws://127.0.0.1:{port}/t"), None, json!({}), |_| ()).await.is_err());
    }
}
