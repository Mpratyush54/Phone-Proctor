//! IPC for the coding terminal and the SQL console (pp_core::terminal relays the socket).
//!
//! The exam page asks `terminal_open(number, start, events)`; Rust takes the one-time ticket with the
//! candidate session, opens the server's terminal socket with the app's TLS and streams the server's
//! messages back on `events`, a channel that belongs to this one call (no event permission needed).
//! The page then sends stdin, eof, kill or resize with `terminal_send(id, message)`.

use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use tauri::ipc::Channel;
use tauri::{State, Webview};

use crate::commands::IpcError;
use crate::controller::Controller;
use pp_core::terminal::TerminalRelay;

/// Open sessions at once (a candidate has one question on screen; a few stale ones may linger).
pub const MAX_OPEN: usize = 4;

struct Open {
    relay: TerminalRelay,
    closed: Arc<AtomicBool>,
}

#[derive(Default)]
pub struct Terminals(Mutex<HashMap<String, Open>>);

impl Terminals {
    pub fn close_all(&self) {
        self.0.lock().unwrap().clear();
    }
}

fn error(status: u16, code: &str, message: &str) -> IpcError {
    IpcError { status, code: code.into(), message: message.into(), retry_after_s: None }
}

#[tauri::command]
pub async fn terminal_open(webview: Webview, controller: State<'_, Arc<Controller>>, terminals: State<'_, Terminals>, number: u32, start: Value, events: Channel<Value>) -> Result<Value, IpcError> {
    crate::commands::require(&webview, "exam")?;
    pp_core::terminal::start_message(&start).map_err(|m| error(400, "VALIDATION", &m))?;
    {
        let mut open = terminals.0.lock().unwrap();
        open.retain(|_, o| !o.closed.load(Ordering::SeqCst));
        if open.len() >= MAX_OPEN {
            return Err(error(429, "RATE_LIMITED", "Close another terminal first."));
        }
    }
    let session = controller.session().ok_or_else(|| error(401, "AUTH_DENIED", ""))?;
    let url = session.candidate.terminal_socket(number).await?;
    let closed = Arc::new(AtomicBool::new(false));
    let flag = closed.clone();
    let relay = TerminalRelay::open(&url, controller.tls_config().map(Arc::new), start, move |message| {
        if message["type"] == "closed" {
            flag.store(true, Ordering::SeqCst);
        }
        let _ = events.send(message);
    })
    .await
    .map_err(|m| error(502, "UNAVAILABLE", &m))?;
    let id = uuid::Uuid::new_v4().to_string();
    terminals.0.lock().unwrap().insert(id.clone(), Open { relay, closed });
    Ok(json!({"id": id}))
}

#[tauri::command]
pub fn terminal_send(webview: Webview, terminals: State<'_, Terminals>, id: String, message: Value) -> Result<(), IpcError> {
    crate::commands::require(&webview, "exam")?;
    let open = terminals.0.lock().unwrap();
    let terminal = open.get(&id).ok_or_else(|| error(404, "NOT_FOUND", "This terminal has closed."))?;
    terminal.relay.send(&message).map_err(|m| error(400, "VALIDATION", &m))
}

#[tauri::command]
pub fn terminal_close(webview: Webview, terminals: State<'_, Terminals>, id: String) -> Result<(), IpcError> {
    crate::commands::require(&webview, "exam")?;
    if let Some(open) = terminals.0.lock().unwrap().remove(&id) {
        open.relay.close();
    }
    Ok(())
}
