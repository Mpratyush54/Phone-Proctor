//! The app's side: one long-lived task that keeps a connection to the service, engages the lock
//! while the exam runs, heartbeats, and turns everything it observes into NETWORK_LOCK journal
//! events (network-lock-spec §4–5).

use serde_json::Value;
use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::sync::{mpsc, oneshot};

use crate::endpoints::AllowSpec;
use crate::ipc::{encode, Event, Reply, Request, ServiceMessage, PROTOCOL_VERSION};
use crate::lease::HEARTBEAT_S;
use crate::report::{service_lift, LockView, Reporter};
use crate::server::Stream;

/// No reply for this long means the service is gone.
pub const REPLY_TIMEOUT: Duration = Duration::from_secs(15);
pub const RECONNECT: Duration = Duration::from_secs(5);
pub const STATUS_EVERY: Duration = Duration::from_secs(30);
/// After a failed engage, try again this often.
pub const ENGAGE_RETRY: Duration = Duration::from_secs(30);

pub type ConnectFuture = Pin<Box<dyn Future<Output = Result<Box<dyn Stream>, String>> + Send>>;
/// Opens the channel to the service and checks it is the real one. Err(reason) is reported
/// (`service_missing`, `service_untrusted`).
pub type Connector = Arc<dyn Fn() -> ConnectFuture + Send + Sync>;

pub enum Command {
    /// The exam is running: the lock should be on with these endpoints.
    Engage { session_id: String, allow: AllowSpec },
    /// Add endpoints (LiveKit media addresses learned from signalling).
    Update { allow: AllowSpec },
    /// The exam left IN_EXAM (pause, end, kick) or the app is closing.
    Release { reason: String },
    /// Hotspot facts from the service (None when it is unreachable).
    NetworkStatus(oneshot::Sender<Option<Value>>),
    Stop,
}

#[derive(Clone)]
pub struct Handle {
    tx: mpsc::UnboundedSender<Command>,
}

impl Handle {
    pub fn engage(&self, session_id: &str, allow: AllowSpec) {
        let _ = self.tx.send(Command::Engage { session_id: session_id.into(), allow });
    }
    pub fn update(&self, allow: AllowSpec) {
        let _ = self.tx.send(Command::Update { allow });
    }
    pub fn release(&self, reason: &str) {
        let _ = self.tx.send(Command::Release { reason: reason.into() });
    }
    pub async fn network_status(&self) -> Option<Value> {
        let (tx, rx) = oneshot::channel();
        self.tx.send(Command::NetworkStatus(tx)).ok()?;
        tokio::time::timeout(REPLY_TIMEOUT, rx).await.ok()?.ok()?
    }
    pub fn stop(&self) {
        let _ = self.tx.send(Command::Stop);
    }
}

/// Where reports go: (NETWORK_LOCK payload). `now` is the server-corrected clock (epoch seconds).
pub struct Sink {
    pub report: Arc<dyn Fn(Value) + Send + Sync>,
    pub now: Arc<dyn Fn() -> f64 + Send + Sync>,
}

/// Start the client task on the current tokio runtime.
pub fn spawn(connect: Connector, sink: Sink) -> Handle {
    let (tx, rx) = mpsc::unbounded_channel();
    tokio::spawn(run(connect, sink, rx));
    Handle { tx }
}

/// A development deployment: the lock is never used; say so once.
pub fn report_development(sink: &Sink) {
    (sink.report)(LockView::new("unavailable", "development").payload((sink.now)()));
}

struct Conn {
    write: tokio::io::WriteHalf<Box<dyn Stream>>,
    replies: mpsc::UnboundedReceiver<Reply>,
    events: mpsc::UnboundedReceiver<Event>,
}

impl Conn {
    async fn open(connect: &Connector) -> Result<Conn, String> {
        let stream = (connect)().await?;
        let (read, write) = tokio::io::split(stream);
        let (rtx, replies) = mpsc::unbounded_channel();
        let (etx, events) = mpsc::unbounded_channel();
        tokio::spawn(async move {
            let mut lines = BufReader::new(read).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                match serde_json::from_str::<ServiceMessage>(&line) {
                    Ok(ServiceMessage::Event(e)) => {
                        let _ = etx.send(e);
                    }
                    Ok(ServiceMessage::Reply(r)) => {
                        let _ = rtx.send(r);
                    }
                    Err(_) => {}
                }
            }
        });
        Ok(Conn { write, replies, events })
    }

    /// Send a request and wait for its reply. Err: the service is gone.
    async fn call(&mut self, request: &Request) -> Result<Reply, ()> {
        self.write.write_all(encode(request).as_bytes()).await.map_err(|_| ())?;
        self.write.flush().await.map_err(|_| ())?;
        match tokio::time::timeout(REPLY_TIMEOUT, self.replies.recv()).await {
            Ok(Some(reply)) => Ok(reply),
            _ => Err(()),
        }
    }
}

struct Run {
    sink: Sink,
    reporter: Reporter,
    wanted: Option<(String, AllowSpec)>,
    release_reason: String,
    engaged: bool,
    /// The last engage failed; when to retry.
    retry_at: Option<tokio::time::Instant>,
    /// Media endpoints the app reported (LiveKit URL, ICE/TURN): part of every engage from then on.
    media: AllowSpec,
}

impl Run {
    fn emit(&mut self, view: LockView) {
        let now = (self.sink.now)();
        if let Some(payload) = self.reporter.observe(view, now) {
            (self.sink.report)(payload);
        }
    }

    /// The lock was on (or being tampered with) for the exam the app still wants it for.
    fn lock_was_on(&self) -> bool {
        self.reporter.current().is_some_and(|v| matches!(v.state, "engaged" | "tampered"))
    }

    fn keepalive(&mut self) {
        let now = (self.sink.now)();
        if let Some(payload) = self.reporter.keepalive(self.wanted.is_some(), now) {
            (self.sink.report)(payload);
        }
    }

    /// Apply a command; returns false on Stop.
    fn command(&mut self, cmd: Command, pending: &mut Vec<Command>) -> bool {
        match cmd {
            Command::Engage { session_id, mut allow } => {
                merge(&mut allow, &self.media);
                self.wanted = Some((session_id, allow));
                self.retry_at = None;
            }
            Command::Release { reason } => {
                self.wanted = None;
                self.release_reason = reason;
            }
            Command::Stop => return false,
            Command::Update { allow } => {
                merge(&mut self.media, &allow);
                if let Some((_, wanted)) = &mut self.wanted {
                    merge(wanted, &allow);
                }
                pending.push(Command::Update { allow });
            }
            other => pending.push(other),
        }
        true
    }

    fn on_event(&mut self, event: Event) {
        match event.event.as_str() {
            "released" => {
                self.engaged = false;
                let view = service_lift(self.wanted.is_some(), &event.reason);
                self.emit(view);
            }
            "tampered" => self.emit(LockView::new("tampered", &event.reason).detail(event.detail)),
            "intact" if self.engaged => {
                let (filters, endpoints) = self.reporter.current().map(|v| (v.filters, v.endpoints)).unwrap_or_default();
                self.emit(LockView::new("engaged", "restored").counts(filters, endpoints));
            }
            _ => {}
        }
    }

    /// Bring the service in line with what the app wants.
    async fn reconcile(&mut self, conn: &mut Conn) -> Result<(), ()> {
        match (&self.wanted, self.engaged) {
            (Some((session_id, allow)), false) => {
                if self.retry_at.is_some_and(|at| tokio::time::Instant::now() < at) {
                    return Ok(());
                }
                let reply = conn.call(&Request::Engage { session_id: session_id.clone(), allow: allow.clone() }).await?;
                if reply.ok && reply.state == "engaged" {
                    self.engaged = true;
                    self.retry_at = None;
                    self.emit(LockView::new("engaged", "start").counts(reply.filters, reply.endpoints).detail(reply.detail));
                } else if reply.error.as_deref().is_some_and(|e| e.starts_with("service_stopping")) {
                    // The service is on its way out: that is the service stopping, not a failure.
                    return Err(());
                } else {
                    self.retry_at = Some(tokio::time::Instant::now() + ENGAGE_RETRY);
                    let error = reply.error.unwrap_or_else(|| "unknown".into());
                    self.emit(LockView::new("failed", &failure_reason(&error)));
                }
            }
            (None, true) => {
                let reason = self.release_reason.clone();
                let reply = conn.call(&Request::Release { reason: reason.clone() }).await?;
                self.engaged = false;
                if reply.ok {
                    self.emit(LockView::new("released", &reason));
                } else {
                    self.emit(LockView::new("failed", &failure_reason(reply.error.as_deref().unwrap_or("unknown"))));
                }
            }
            _ => {}
        }
        Ok(())
    }
}

/// A NETWORK_LOCK reason from a service error (`wfp_0x…`, `pipe_denied:…`, `unresolved:…`).
pub fn failure_reason(error: &str) -> String {
    let head = error.split(':').next().unwrap_or(error);
    let code: String = head.chars().filter(|c| c.is_ascii_alphanumeric() || *c == '_').take(40).collect();
    if code.is_empty() { "error".into() } else { code }
}

async fn run(connect: Connector, sink: Sink, mut rx: mpsc::UnboundedReceiver<Command>) {
    let mut state = Run { sink, reporter: Reporter::new(), wanted: None, release_reason: "exit".into(), engaged: false, retry_at: None, media: AllowSpec::default() };
    let mut pending: Vec<Command> = Vec::new();
    loop {
        // ---- connect
        let mut conn = match Conn::open(&connect).await {
            Ok(conn) => conn,
            Err(reason) => {
                let view = if state.wanted.is_some() && state.lock_was_on() {
                    LockView::new("tampered", "service_stopped")
                } else {
                    LockView::new("unavailable", &reason)
                };
                state.engaged = false;
                state.emit(view);
                for cmd in pending.drain(..) {
                    if let Command::NetworkStatus(tx) = cmd {
                        let _ = tx.send(None);
                    }
                }
                let wait = tokio::time::sleep(RECONNECT);
                tokio::pin!(wait);
                loop {
                    tokio::select! {
                        _ = &mut wait => break,
                        cmd = rx.recv() => match cmd {
                            None => return,
                            Some(Command::NetworkStatus(tx)) => { let _ = tx.send(None); }
                            Some(cmd) => if !state.command(cmd, &mut pending) { return },
                        },
                    }
                }
                continue;
            }
        };
        let pid = std::process::id();
        match conn.call(&Request::Hello { v: PROTOCOL_VERSION, app_pid: pid }).await {
            Ok(reply) if reply.ok => {
                state.engaged = reply.state == "engaged";
                // A new service instance: try at once rather than waiting out an old failure.
                state.retry_at = None;
                if state.wanted.is_none() || state.reporter.current().is_none() {
                    state.emit(LockView::new("ready", "connected"));
                }
            }
            Ok(reply) => {
                let reason = failure_reason(reply.error.as_deref().unwrap_or("pipe_denied"));
                state.emit(LockView::new("unavailable", &reason));
                tokio::time::sleep(RECONNECT * 6).await;
                continue;
            }
            Err(()) => continue,
        }

        // ---- connected
        let mut heartbeat = tokio::time::interval(Duration::from_secs(HEARTBEAT_S));
        let mut status = tokio::time::interval(STATUS_EVERY);
        let mut seq = 0u64;
        let exit = async {
            loop {
                state.reconcile(&mut conn).await.map_err(|_| Exit::Lost)?;
                for cmd in std::mem::take(&mut pending) {
                    match cmd {
                        Command::Update { allow } => {
                            if state.engaged {
                                let reply = conn.call(&Request::UpdateEndpoints { allow }).await.map_err(|_| Exit::Lost)?;
                                if reply.ok && reply.state == "engaged" {
                                    state.emit(LockView::new("engaged", "endpoints_updated").counts(reply.filters, reply.endpoints));
                                }
                            }
                        }
                        Command::NetworkStatus(tx) => {
                            let reply = conn.call(&Request::NetworkStatus).await.map_err(|_| Exit::Lost)?;
                            let _ = tx.send(reply.detail.filter(|_| reply.ok));
                        }
                        _ => {}
                    }
                }
                tokio::select! {
                    cmd = rx.recv() => match cmd {
                        Some(cmd) => if !state.command(cmd, &mut pending) { return Err::<(), Exit>(Exit::Stop) },
                        None => return Err(Exit::Stop),
                    },
                    event = conn.events.recv() => match event {
                        Some(event) => state.on_event(event),
                        None => return Err(Exit::Lost),
                    },
                    _ = heartbeat.tick() => {
                        if state.engaged {
                            seq += 1;
                            conn.call(&Request::Heartbeat { seq }).await.map_err(|_| Exit::Lost)?;
                        }
                        state.keepalive();
                    }
                    _ = status.tick() => {
                        let reply = conn.call(&Request::Status).await.map_err(|_| Exit::Lost)?;
                        if state.engaged && reply.state != "engaged" {
                            state.engaged = false;
                            state.emit(service_lift(state.wanted.is_some(), "not_engaged"));
                        } else if state.engaged && state.reporter.current().is_some_and(|v| v.state == "tampered") && reply.detail.is_none() {
                            state.emit(LockView::new("engaged", "restored").counts(reply.filters, reply.endpoints));
                        }
                    }
                }
            }
        }
        .await;
        if let Err(Exit::Stop) = exit {
            // The app is closing: lift the lock before the connection closes (closing would too).
            if state.wanted.take().is_some() || state.engaged {
                state.release_reason = "exit".into();
                let _ = state.reconcile(&mut conn).await;
            }
            return;
        }
        // The service went away (stopped, crashed, killed) or stopped answering.
        if state.wanted.is_some() && (state.engaged || state.lock_was_on()) {
            state.emit(LockView::new("tampered", "service_stopped"));
        }
        state.engaged = false;
        tokio::time::sleep(Duration::from_millis(500)).await;
    }
}

enum Exit {
    Stop,
    Lost,
}

#[cfg(test)]
#[path = "client_tests.rs"]
mod tests;

fn merge(into: &mut AllowSpec, more: &AllowSpec) {
    if more.media.is_some() {
        into.media = more.media.clone();
    }
    for ice in &more.ice {
        if !into.ice.contains(ice) {
            into.ice.push(ice.clone());
        }
    }
    for ip in &more.media_ips {
        if !into.media_ips.contains(ip) {
            into.media_ips.push(ip.clone());
        }
    }
}
