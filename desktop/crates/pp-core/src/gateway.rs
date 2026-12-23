//! Gateway client (port of agent/remote.py RemoteAgent.run / connection).
//!
//! hello → hello-ok → resume → resumed, then: heartbeats every 5 s, journal flush every 1 s (20
//! in flight), cumulative acks, nacks (retryable: pause and replay; batch-terminal: quarantine;
//! terminal: stop), commands with persisted receipts, agent-status with workspace revisions,
//! integrity hints every 15 s, camera health samples, live previews on demand. Reconnects with
//! full-jitter backoff; a connection that stayed up 60 s resets the backoff.

use futures_util::{SinkExt, StreamExt};
use rand::{Rng, SeedableRng};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::net::TcpStream;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::protocol::WebSocketConfig;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream};

use crate::clock;
use crate::consent::Capability;
use crate::credentials::DeviceCredential;
use crate::journal::Journal;
use crate::lifecycle::{State, Supervisor, LIFECYCLE_COMMANDS};
use crate::platform::Platform;
use crate::protocol;
use crate::workspace::WorkspacePresence;

pub const RECONNECT_BASE_S: f64 = 1.0;
pub const RECONNECT_CAP_S: f64 = 30.0;
pub const HEALTHY_CONNECTION: Duration = Duration::from_secs(60);
pub const INTEGRITY_INTERVAL: Duration = Duration::from_secs(15);
pub const INTEGRITY_KEEP_ALIVE: Duration = Duration::from_secs(60);
pub const SILENCE_LIMIT: Duration = Duration::from_secs(20);
const RETRYABLE_NACKS: [&str; 3] = ["UNAVAILABLE", "QUOTA", "RATE_LIMITED"];
const BATCH_TERMINAL_NACKS: [&str; 2] = ["EVENT_CONFLICT", "HASH_MISMATCH"];
const MAX_IN_FLIGHT: usize = 20;
const MAX_PREVIEW_BYTES: usize = 60_000;

/// The capabilities the laptop may observe with right now: the agent-status `allowed_capabilities`
/// (remote.status()), which the live media publisher also follows. The microphone joins only an
/// otherwise allowed laptop whose exam asks for audio over LiveKit and whose candidate agreed.
pub fn allowed_capabilities(s: &Supervisor, workspace_present: bool, screen_ready: bool, microphone_ready: bool) -> Vec<&'static str> {
    let decision = s.decision.as_ref();
    let mut allowed: Vec<&'static str> = Vec::new();
    if decision.is_some_and(|d| d.may_start(Capability::Camera)) && s.consent.granted(Capability::Camera) {
        allowed.push("camera");
    }
    if decision.is_some_and(|d| d.may_start(Capability::Screen)) && screen_ready {
        allowed.push("screen");
    }
    if !allowed.is_empty() && microphone_ready && s.consent.granted(Capability::Microphone) {
        allowed.push("microphone");
    }
    if !workspace_present {
        allowed.clear();
    }
    allowed
}

/// What a pre-exam check may publish (prechecks.rs): the webcam with the candidate's camera consent
/// and a policy that lets the laptop observe with it; the microphone only when the step needs it,
/// the device and policy have it and the candidate allowed it, and never alone. Unlike the exam's
/// capabilities, no exam window is needed: the checks happen before it opens.
pub fn precheck_capabilities(s: &Supervisor, capture: crate::prechecks::Capture, microphone_ready: bool) -> Vec<&'static str> {
    let decision = s.decision.as_ref();
    let mut allowed: Vec<&'static str> = Vec::new();
    let camera_ok = decision.is_some_and(|d| d.readiness != crate::consent::Readiness::Blocked && d.may_start(Capability::Camera)) && s.consent.granted(Capability::Camera);
    if capture.camera && camera_ok {
        allowed.push("camera");
    }
    if capture.microphone && !allowed.is_empty() && microphone_ready && s.consent.granted(Capability::Microphone) {
        allowed.push("microphone");
    }
    allowed
}

/// The exam's policy (the `resumed` payload) asks for the laptop microphone over LiveKit.
pub fn microphone_policy(server: &Value) -> bool {
    server["microphone_enabled"] == true && server["media_transport"] == "livekit"
}

/// Full-jitter exponential backoff so a fleet does not reconnect in lockstep.
pub fn reconnect_delay(failures: u32, base: f64, cap: f64, rng: &mut impl Rng) -> f64 {
    let exponent = failures.saturating_sub(1).min(16) as i32;
    rng.gen_range(0.0..=cap.min(base * 2f64.powi(exponent)))
}

#[derive(Debug, thiserror::Error)]
pub enum GatewayError {
    /// Authentication or protocol refusal (remote.py PermissionError): stop, do not reconnect.
    #[error("{0}")]
    Fatal(String),
    /// Anything else: reconnect after a backoff, replaying the journal.
    #[error("{0}")]
    Retry(String),
}

type Socket = WebSocketStream<MaybeTlsStream<TcpStream>>;

pub struct AgentConfig {
    pub gateway_url: String,
    pub tls: Option<Arc<rustls::ClientConfig>>,
    pub sample_interval: Duration,
    pub integrity_consent: bool,
}

/// What the GUI reads about the agent.
#[derive(Debug, Clone, Default)]
pub struct AgentView {
    pub connected: bool,
    pub disconnected_since: Option<Instant>,
    /// The `resumed` payload of the current (or last) connection: exam policy flags.
    pub server: Option<Value>,
    pub ended: bool,
    pub fatal: Option<String>,
}

pub struct Agent {
    cfg: AgentConfig,
    credential: DeviceCredential,
    journal: Arc<Journal>,
    pub supervisor: Arc<Mutex<Supervisor>>,
    platform: Arc<dyn Platform>,
    workspace: Arc<WorkspacePresence>,
    pub view: Arc<Mutex<AgentView>>,
    /// This laptop has a microphone the media publisher can open (set by the app).
    pub microphone: Arc<std::sync::atomic::AtomicBool>,
    /// Set by the app when something the status reports changed outside the agent (a consent
    /// answer): the next pass sends agent-status again.
    pub refresh_status: Arc<std::sync::atomic::AtomicBool>,
    stop: Arc<tokio::sync::Notify>,
    stopped: Arc<std::sync::atomic::AtomicBool>,
    connected_at: Option<Instant>,
    resume_after_reconnect: bool,
    receipts_sent: HashMap<String, Value>,
    screen_required: bool,
    screen_ready: bool,
    integrity_last: Option<Value>,
    integrity_sent_at: Option<Instant>,
    integrity_next: Instant,
    integrity_active: bool,
    integrity_task: Option<tokio::task::JoinHandle<Value>>,
}

#[derive(Clone)]
pub struct StopHandle {
    stop: Arc<tokio::sync::Notify>,
    stopped: Arc<std::sync::atomic::AtomicBool>,
}

impl StopHandle {
    pub fn stop(&self) {
        self.stopped.store(true, std::sync::atomic::Ordering::SeqCst);
        self.stop.notify_waiters();
    }
}

impl Agent {
    pub fn new(
        cfg: AgentConfig,
        credential: DeviceCredential,
        journal: Arc<Journal>,
        supervisor: Arc<Mutex<Supervisor>>,
        platform: Arc<dyn Platform>,
        workspace: Arc<WorkspacePresence>,
    ) -> Agent {
        let ws = workspace.clone();
        supervisor.lock().unwrap().workspace_ready = Some(Box::new(move || ws.ready()));
        Agent {
            cfg,
            credential,
            journal,
            supervisor,
            platform,
            workspace,
            view: Arc::new(Mutex::new(AgentView::default())),
            microphone: Arc::new(std::sync::atomic::AtomicBool::new(false)),
            refresh_status: Arc::new(std::sync::atomic::AtomicBool::new(false)),
            stop: Arc::new(tokio::sync::Notify::new()),
            stopped: Arc::new(std::sync::atomic::AtomicBool::new(false)),
            connected_at: None,
            resume_after_reconnect: false,
            receipts_sent: HashMap::new(),
            screen_required: false,
            screen_ready: false,
            integrity_last: None,
            integrity_sent_at: None,
            integrity_next: Instant::now(),
            integrity_active: false,
            integrity_task: None,
        }
    }

    pub fn stop_handle(&self) -> StopHandle {
        StopHandle { stop: self.stop.clone(), stopped: self.stopped.clone() }
    }

    fn is_stopped(&self) -> bool {
        self.stopped.load(std::sync::atomic::Ordering::SeqCst)
    }

    fn connected(&self) -> bool {
        self.view.lock().unwrap().connected
    }

    fn set_connected(&self, connected: bool) {
        let mut view = self.view.lock().unwrap();
        if view.connected != connected {
            view.connected = connected;
            view.disconnected_since = (!connected).then(Instant::now);
            drop(view);
            self.platform.connection_changed(connected);
        }
    }

    fn append(&self, event_type: &str, payload: Value, priority: &str) {
        if let Err(error) = self.journal.append(event_type, payload, priority) {
            log::warn!("could not journal {event_type}: {error}");
        }
    }

    /// remote.status(): explicit readiness, never a free-form active-state claim.
    pub fn status(&self, workspace_present: Option<bool>) -> Value {
        let microphone = self.microphone.load(std::sync::atomic::Ordering::Relaxed) && self.view.lock().unwrap().server.as_ref().is_some_and(microphone_policy);
        let present = workspace_present.unwrap_or_else(|| self.workspace.snapshot().0);
        let s = self.supervisor.lock().unwrap();
        let allowed = allowed_capabilities(&s, present, self.screen_ready, microphone);
        let mut state = s.observed.as_str();
        if s.desired == State::InExam && !s.may_start_ai() {
            state = if state == "BLOCKED" { "BLOCKED" } else { "DEGRADED" };
        }
        let mut payload = json!({"observed_lifecycle_state": state, "allowed_capabilities": allowed, "observation_mode": "desktop-v1"});
        if state == "DEGRADED" && self.resume_after_reconnect && allowed.contains(&"camera") && !s.camera_retry && s.desired == State::InExam {
            payload["resume_ready"] = json!(true);
            payload["wal_through"] = json!(self.journal.highest_seq().unwrap_or(0));
        }
        protocol::agent_status(payload)
    }

    fn may_start_ai(&self) -> bool {
        self.supervisor.lock().unwrap().may_start_ai()
    }

    fn desired(&self) -> State {
        self.supervisor.lock().unwrap().desired
    }

    fn screen_operational(&self) -> bool {
        self.platform.screen_available() && self.platform.single_display()
    }

    async fn suspend(&self) {
        let supervisor = self.supervisor.clone();
        let _ = tokio::task::spawn_blocking(move || supervisor.lock().unwrap().suspend_observation()).await;
    }

    async fn connect(&self) -> Result<Socket, GatewayError> {
        crate::tls::install_default_provider();
        let mut request = self.cfg.gateway_url.as_str().into_client_request().map_err(|e| GatewayError::Fatal(format!("gateway address: {e}")))?;
        for (name, value) in protocol::upgrade_headers(&self.credential) {
            request.headers_mut().insert(name, value.parse().map_err(|_| GatewayError::Fatal("credential header".into()))?);
        }
        let mut config = WebSocketConfig::default();
        config.max_message_size = Some(256 * 1024);
        config.max_frame_size = Some(256 * 1024);
        let connector = self.cfg.tls.clone().map(tokio_tungstenite::Connector::Rustls);
        let attempt = tokio_tungstenite::connect_async_tls_with_config(request, Some(config), true, connector);
        match tokio::time::timeout(Duration::from_secs(10), attempt).await {
            Ok(Ok((socket, _))) => Ok(socket),
            Ok(Err(tokio_tungstenite::tungstenite::Error::Http(response))) if response.status().is_redirection() => {
                Err(GatewayError::Fatal("Gateway redirects are denied to protect device credentials".into()))
            }
            Ok(Err(error)) => Err(GatewayError::Retry(format!("connect: {error}"))),
            Err(_) => Err(GatewayError::Retry("connect timeout".into())),
        }
    }

    /// Run until the exam ends, the agent is stopped, or the gateway refuses the device.
    pub async fn run(&mut self, max_connections: Option<u32>) -> Result<(), GatewayError> {
        let mut rng = rand::rngs::StdRng::from_entropy();
        let mut failures: u32 = 0;
        let mut connections = 0;
        let result = loop {
            if self.is_stopped() {
                break Ok(());
            }
            connections += 1;
            failures += 1;
            let outcome = match self.connect().await {
                Ok(mut socket) => {
                    let r = self.connection(&mut socket).await;
                    let _ = socket.close(None).await;
                    r
                }
                Err(error) => Err(error),
            };
            let was_connected = self.connected();
            if was_connected && self.connected_at.is_some_and(|at| at.elapsed() >= HEALTHY_CONNECTION) {
                failures = 1;
            }
            let desired = self.desired();
            if was_connected && desired == State::InExam {
                // Replayed on reconnect so reviewers see the interruption in the timeline.
                self.append("OBSERVATION_UNAVAILABLE", json!({"capability": "connection", "observed_at": clock::now_s()}), "high");
            }
            if was_connected && desired != State::Ended {
                self.workspace.interrupt();
            }
            if was_connected {
                let s = self.supervisor.lock().unwrap();
                self.resume_after_reconnect = (s.desired == State::InExam && s.may_start_ai())
                    || (self.resume_after_reconnect && s.desired == State::InExam && s.observed == State::Degraded);
            }
            self.set_connected(false);
            self.platform.sharing_changed(false);
            self.suspend().await;
            match outcome {
                Ok(()) if self.desired() == State::Ended => {
                    self.view.lock().unwrap().ended = true;
                    break Ok(());
                }
                Err(GatewayError::Fatal(message)) => {
                    log::warn!("gateway refused the device: {message}");
                    self.view.lock().unwrap().fatal = Some(message.clone());
                    break Err(GatewayError::Fatal(message));
                }
                Err(GatewayError::Retry(message)) => log::info!("connection unavailable ({message}); awaiting reconnect"),
                Ok(()) => {}
            }
            if max_connections.is_some_and(|max| connections >= max) {
                break Ok(());
            }
            let delay = reconnect_delay(failures, RECONNECT_BASE_S, RECONNECT_CAP_S, &mut rng);
            tokio::select! {
                _ = tokio::time::sleep(Duration::from_secs_f64(delay)) => {}
                _ = self.stop.notified() => {}
            }
        };
        self.platform.stop_camera();
        result
    }

    async fn send(socket: &mut Socket, message: &Value) -> Result<(), GatewayError> {
        socket.send(Message::Text(serde_json::to_string(message).unwrap())).await.map_err(|e| GatewayError::Retry(format!("send: {e}")))
    }

    async fn recv(socket: &mut Socket, wait: Duration) -> Result<Option<Value>, GatewayError> {
        match tokio::time::timeout(wait, socket.next()).await {
            Err(_) => Ok(None),
            Ok(None) => Err(GatewayError::Retry("closed".into())),
            Ok(Some(Err(e))) => Err(GatewayError::Retry(format!("receive: {e}"))),
            Ok(Some(Ok(Message::Text(text)))) => serde_json::from_str(&text).map(Some).map_err(|_| GatewayError::Fatal("Gateway sent an unsupported protocol message".into())),
            Ok(Some(Ok(Message::Close(_)))) => Err(GatewayError::Retry("closed by gateway".into())),
            Ok(Some(Ok(_))) => Ok(Some(json!({"v": 1, "type": "__control"}))),
        }
    }

    async fn handshake(socket: &mut Socket, expected: &str) -> Result<Value, GatewayError> {
        let message = match Self::recv(socket, Duration::from_secs(10)).await? {
            Some(m) => m,
            None => return Err(GatewayError::Retry("handshake timeout".into())),
        };
        if message["type"] == "nack" {
            return Err(GatewayError::Fatal("Gateway rejected device authentication".into()));
        }
        if message["v"] != 1 || message["type"] != expected {
            return Err(GatewayError::Fatal("Unexpected gateway authentication response".into()));
        }
        Ok(message)
    }

    /// Integrity hints are sampled off the loop; only a completed sample touches the journal.
    fn poll_integrity(&mut self, now: Instant) {
        let active = self.cfg.integrity_consent && self.desired() == State::InExam;
        if active != self.integrity_active {
            self.integrity_active = active;
            self.integrity_last = None;
            self.integrity_next = now;
            if let Some(task) = self.integrity_task.take() {
                task.abort();
            }
        }
        if self.integrity_task.as_ref().is_some_and(|t| t.is_finished()) {
            let task = self.integrity_task.take().unwrap();
            if let Some(Ok(hints)) = futures_util::FutureExt::now_or_never(task) {
                if active {
                    let changed: Vec<&str> = crate::integrity::FIELDS
                        .iter()
                        .copied()
                        .filter(|f| self.integrity_last.as_ref().map_or(true, |last| last.get(*f) != hints.get(*f)))
                        .collect();
                    let keep_alive = self.integrity_last.is_some() && self.integrity_sent_at.is_some_and(|at| now.duration_since(at) >= INTEGRITY_KEEP_ALIVE);
                    if !changed.is_empty() || keep_alive {
                        let payload = json!({"capability": "workspace", "hints": hints, "changed": changed, "observed_at": clock::now_s()});
                        if self.journal.append("INTEGRITY_HINT", payload, "normal").is_ok() {
                            self.integrity_last = Some(hints);
                            self.integrity_sent_at = Some(now);
                        }
                    }
                }
            }
        }
        if active && self.integrity_task.is_none() && now >= self.integrity_next {
            self.integrity_next = now + INTEGRITY_INTERVAL;
            let platform = self.platform.clone();
            self.integrity_task = Some(tokio::task::spawn_blocking(move || platform.integrity_hints()));
        }
    }

    pub async fn connection(&mut self, socket: &mut Socket) -> Result<(), GatewayError> {
        let mut status_revisions: VecDeque<Option<u64>> = VecDeque::new();
        macro_rules! send_status {
            ($status:expr, $revision:expr) => {{
                status_revisions.push_back($revision);
                Self::send(socket, &$status).await?;
            }};
        }
        Self::send(socket, &protocol::hello(&self.credential)).await?;
        Self::handshake(socket, "hello-ok").await?;
        let generation = self.supervisor.lock().unwrap().connection_generation;
        let acked = self.journal.acked_through().unwrap_or(0);
        Self::send(socket, &protocol::resume(&self.credential, acked, generation)).await?;
        let resumed = Self::handshake(socket, "resumed").await?;
        let server = resumed["payload"].clone();
        if server["session_id"].as_str() != Some(self.credential.session_id.as_str()) {
            return Err(GatewayError::Fatal("Gateway resumed a different session".into()));
        }
        self.connected_at = Some(Instant::now());
        self.set_connected(true);
        self.view.lock().unwrap().server = Some(server.clone());
        {
            let mut s = self.supervisor.lock().unwrap();
            s.connection_generation = server["connection_generation"].as_i64().unwrap_or(0);
            s.adopt_server_exam(server["desired_lifecycle_state"].as_str(), server["control_generation"].as_i64());
            let policy: Vec<Capability> = [Capability::Camera, Capability::Screen]
                .into_iter()
                .filter(|cap| server[format!("{}_enabled", cap.as_str())] == json!(true))
                .collect();
            s.apply_consent(Some(&policy));
            self.screen_required = policy.contains(&Capability::Screen);
            s.require_single_display = self.screen_required;
        }
        self.screen_ready = self.screen_operational();
        let mut workspace = self.workspace.snapshot();
        let status = self.status(Some(workspace.0));
        let local = status["payload"]["observed_lifecycle_state"].as_str().unwrap_or_default().to_owned();
        if server["desired_lifecycle_state"] != "ENDED"
            && (matches!(local.as_str(), "READY" | "DEGRADED" | "BLOCKED") || (local == "PAUSED" && server["observed_lifecycle_state"] == "PAUSED"))
        {
            send_status!(status, Some(workspace.1));
        }
        // The server reports what it already holds durably: acks for an earlier socket may have
        // been lost with it.
        if let Some(held) = server["acked_through"].as_i64().filter(|h| *h > 0) {
            let highest = self.journal.highest_seq().unwrap_or(0);
            let _ = self.journal.ack_through(held.min(highest));
        }
        self.receipts_sent.clear();
        let mut sent: HashSet<i64> = HashSet::new();
        let start = Instant::now();
        let (mut next_flush, mut next_heartbeat) = (start, start);
        let mut next_sample = start + self.cfg.sample_interval;
        let mut next_summary = start;
        let mut terminal_deadline: Option<Instant> = None;
        let mut kinds: Vec<String> = Vec::new();
        let mut preview_detail = false;
        let mut demand_until = start;
        let mut next_preview = start;
        let mut sharing = false;
        let mut overloaded: u32 = 0;
        let mut resend_receipts = false;
        let mut last_inbound = Instant::now();
        let mut rng = rand::rngs::StdRng::from_entropy();
        while !self.is_stopped() {
            let now = Instant::now();
            self.poll_integrity(now);
            let current = self.workspace.snapshot();
            if current != workspace {
                let (present, revision) = current;
                if revision != workspace.1 && self.may_start_ai() {
                    self.suspend().await;
                    self.append("OBSERVATION_UNAVAILABLE", json!({"capability": "workspace", "observed_at": clock::now_s()}), "high");
                }
                workspace = current;
                let status = self.status(Some(present));
                if matches!(status["payload"]["observed_lifecycle_state"].as_str(), Some("READY" | "PAUSED" | "DEGRADED" | "BLOCKED")) {
                    send_status!(status, Some(revision));
                }
            }
            let screen_ready = self.screen_operational();
            if self.screen_required && screen_ready != self.screen_ready {
                self.screen_ready = screen_ready;
                if !screen_ready && self.may_start_ai() {
                    self.suspend().await;
                    self.append("OBSERVATION_UNAVAILABLE", json!({"capability": "screen", "observed_at": clock::now_s()}), "high");
                }
                let status = self.status(None);
                if matches!(status["payload"]["observed_lifecycle_state"].as_str(), Some("READY" | "PAUSED" | "DEGRADED" | "BLOCKED")) {
                    send_status!(status, None);
                }
            }
            if self.refresh_status.swap(false, std::sync::atomic::Ordering::SeqCst) {
                let status = self.status(None);
                if matches!(status["payload"]["observed_lifecycle_state"].as_str(), Some("READY" | "PAUSED" | "DEGRADED" | "BLOCKED")) {
                    send_status!(status, None);
                }
            }
            if now >= next_heartbeat {
                Self::send(socket, &protocol::heartbeat()).await?;
                next_heartbeat = now + Duration::from_secs(5);
            }
            if now >= next_flush {
                if resend_receipts {
                    resend_receipts = false;
                    for receipt in self.receipts_sent.values().cloned().collect::<Vec<_>>() {
                        Self::send(socket, &receipt).await?;
                    }
                }
                for row in self.journal.pending(MAX_IN_FLIGHT).unwrap_or_default() {
                    if sent.contains(&row.seq_no) {
                        continue;
                    }
                    Self::send(socket, &row.wire()).await?;
                    sent.insert(row.seq_no);
                    if sent.len() >= MAX_IN_FLIGHT {
                        break;
                    }
                }
                next_flush = now + Duration::from_secs(1);
            }
            let workspace_ready = self.workspace.ready();
            if self.may_start_ai() && workspace_ready && now >= next_sample {
                let platform = self.platform.clone();
                match tokio::task::spawn_blocking(move || platform.camera_sample()).await {
                    Ok(Ok(())) => {
                        if now >= next_summary {
                            // No local face analysis: the server-side worker judges the live camera.
                            self.append("CAMERA_OBSERVATION", json!({"observed_at": clock::now_s(), "method": "none"}), "normal");
                            next_summary = now + Duration::from_secs(60);
                        }
                    }
                    _ => {
                        self.suspend().await;
                        self.append("OBSERVATION_UNAVAILABLE", json!({"capability": "camera", "observed_at": clock::now_s()}), "high");
                        send_status!(self.status(None), None);
                    }
                }
                next_sample = now + self.cfg.sample_interval;
            }
            let active = self.may_start_ai() && self.workspace.ready() && demand_until > now && !kinds.is_empty();
            if active != sharing {
                sharing = active;
                self.platform.sharing_changed(sharing);
            }
            if active && now >= next_preview {
                next_preview = now + if preview_detail { Duration::from_millis(1200) } else { Duration::from_secs(6) };
                for kind in kinds.clone() {
                    if kind == "screen" && !self.screen_ready {
                        continue;
                    }
                    let platform = self.platform.clone();
                    let detail = preview_detail;
                    let k = kind.clone();
                    let frame = tokio::task::spawn_blocking(move || if k == "screen" { platform.screen_preview(detail) } else { platform.camera_preview(detail) }).await.ok().flatten();
                    if let Some(jpeg) = frame.filter(|j| j.len() <= MAX_PREVIEW_BYTES && !j.is_empty()) {
                        if self.workspace.ready() {
                            Self::send(socket, &protocol::live_frame(&kind, &jpeg)).await?;
                        }
                    }
                }
            }
            if self.desired() == State::Ended {
                let deadline = *terminal_deadline.get_or_insert(now + Duration::from_secs(15));
                if (self.receipts_sent.is_empty() && self.journal.pending(1).unwrap_or_default().is_empty()) || now >= deadline {
                    return Ok(());
                }
            }
            if last_inbound.elapsed() >= SILENCE_LIMIT {
                return Err(GatewayError::Retry("gateway silent".into()));
            }
            let message = match Self::recv(socket, Duration::from_millis(200)).await? {
                None => continue,
                Some(m) => m,
            };
            last_inbound = Instant::now();
            if !message.is_object() || message["v"] != 1 {
                return Err(GatewayError::Fatal("Gateway sent an unsupported protocol message".into()));
            }
            match message["type"].as_str().unwrap_or_default() {
                "__control" | "heartbeat-ok" => {}
                "live-demand" => {
                    let allowed = self.status(None)["payload"]["allowed_capabilities"].clone();
                    let demand = &message["payload"];
                    let requested: Vec<String> = ["camera", "screen"]
                        .into_iter()
                        .filter(|k| demand["kinds"].as_array().is_some_and(|a| a.iter().any(|v| v == k)) && allowed.as_array().is_some_and(|a| a.iter().any(|v| v == k)))
                        .map(str::to_owned)
                        .collect();
                    let detail = demand["mode"] == "detail";
                    if !requested.is_empty() && (kinds.is_empty() || detail != preview_detail) {
                        next_preview = Instant::now() + if detail { Duration::from_millis(100) } else { Duration::from_secs_f64(rng.gen_range(0.0..4.0)) };
                    }
                    kinds = requested;
                    preview_detail = detail;
                    demand_until = Instant::now() + Duration::from_millis(3500);
                }
                "ack" => {
                    let ack = message["payload"]["acked_through"].as_i64();
                    let highest = self.journal.highest_seq().unwrap_or(0);
                    match ack {
                        Some(ack) if ack >= 0 && ack <= highest => {
                            let _ = self.journal.ack_through(ack);
                            sent.retain(|seq| *seq > ack);
                            overloaded = 0;
                        }
                        _ => return Err(GatewayError::Fatal("Gateway acknowledgment is outside the sent event range".into())),
                    }
                }
                "nack" => {
                    let payload = &message["payload"];
                    let code = payload["code"].as_str().unwrap_or_default();
                    let seq = payload["seq_no"].as_i64();
                    if BATCH_TERMINAL_NACKS.contains(&code) && payload["scope"] == "batch" && seq.is_some_and(|s| sent.contains(&s)) {
                        let seq = seq.unwrap();
                        let _ = self.journal.reject(seq, code);
                        sent.remove(&seq);
                        log::warn!("gateway refused event {seq} ({code}); quarantined locally");
                        continue;
                    }
                    if payload["terminal"] == true || code == "AUTH_DENIED" || code == "SCHEMA_REJECT" {
                        return Err(GatewayError::Fatal("Gateway rejected data; local evidence was retained for operator review".into()));
                    }
                    if RETRYABLE_NACKS.contains(&code) && status_revisions.is_empty() {
                        overloaded += 1;
                        let hint = payload["retry_after_s"].as_f64().filter(|h| *h > 0.0 && *h <= 60.0);
                        let delay = hint.unwrap_or_else(|| reconnect_delay(overloaded, RECONNECT_BASE_S, 10.0, &mut rng));
                        sent.clear();
                        resend_receipts = !self.receipts_sent.is_empty();
                        next_flush = Instant::now() + Duration::from_secs_f64(delay);
                        continue;
                    }
                    return Err(GatewayError::Retry("Gateway could not save data; reconnect will replay the local journal".into()));
                }
                "command" => {
                    let command = message["payload"].clone();
                    if command["session_id"].as_str() != Some(self.credential.session_id.as_str()) {
                        return Err(GatewayError::Fatal("Controller command belongs to another session".into()));
                    }
                    let result = if !command["control_generation"].is_i64() {
                        json!({"ok": false, "error": "Controller command is missing its control generation"})
                    } else {
                        let supervisor = self.supervisor.clone();
                        let cmd = command.clone();
                        let handled = tokio::task::spawn_blocking(move || supervisor.lock().unwrap().handle_command(&cmd))
                            .await
                            .map_err(|_| GatewayError::Retry("command worker failed".into()))?;
                        if LIFECYCLE_COMMANDS.contains(&command["type"].as_str().unwrap_or_default()) {
                            self.resume_after_reconnect = false;
                        }
                        handled.unwrap_or_else(|duplicate| duplicate.0)
                    };
                    let observed = result
                        .get("state")
                        .or_else(|| result.get("observed"))
                        .and_then(Value::as_str)
                        .map(str::to_owned)
                        .unwrap_or_else(|| self.supervisor.lock().unwrap().observed.as_str().to_owned());
                    let receipt = protocol::command_result(&command["command_id"], result["ok"] == true, &observed, result.get("error").unwrap_or(&Value::Null), result.get("displayed_at"));
                    self.receipts_sent.insert(command["command_id"].to_string(), receipt.clone());
                    Self::send(socket, &receipt).await?;
                    if !self.may_start_ai() {
                        next_summary = Instant::now();
                    }
                    let status = self.status(None);
                    if matches!(status["payload"]["observed_lifecycle_state"].as_str(), Some("DEGRADED" | "BLOCKED")) {
                        send_status!(status, None);
                    }
                }
                "command-result-ok" => {
                    self.receipts_sent.remove(&message["payload"]["command_id"].to_string());
                }
                "agent-status-ok" => {
                    if let Some(revision) = status_revisions.pop_front() {
                        if let Some(revision) = revision {
                            self.workspace.confirm(revision);
                        }
                    }
                }
                _ => return Err(GatewayError::Fatal("Gateway sent an unknown message type".into())),
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::consent::ConsentRecord;
    use crate::platform::FakePlatform;
    use tokio::net::TcpListener;

    const SESSION: &str = "11111111-1111-1111-1111-111111111111";

    fn credential() -> DeviceCredential {
        DeviceCredential::new(SESSION, "22222222-2222-2222-2222-222222222222", "secret")
    }

    struct Rig {
        agent: Agent,
        journal: Arc<Journal>,
        platform: Arc<FakePlatform>,
        _dir: tempfile::TempDir,
    }

    fn rig(port: u16) -> Rig {
        let dir = tempfile::tempdir().unwrap();
        let (journal, _) = Journal::open(&dir.path().join("j.sqlite"), [9; 32]).unwrap();
        let journal = Arc::new(journal);
        let platform = Arc::new(FakePlatform::default());
        let supervisor = Arc::new(Mutex::new(Supervisor::new(journal.clone(), platform.clone(), ConsentRecord { camera: true, screen: true, ..Default::default() })));
        let workspace = Arc::new(WorkspacePresence::new());
        workspace.update(true);
        let cfg = AgentConfig { gateway_url: format!("ws://127.0.0.1:{port}/agent"), tls: None, sample_interval: Duration::from_millis(100), integrity_consent: true };
        let agent = Agent::new(cfg, credential(), journal.clone(), supervisor, platform.clone(), workspace);
        Rig { agent, journal, platform, _dir: dir }
    }

    type Server = WebSocketStream<TcpStream>;

    async fn next_json(ws: &mut Server) -> Value {
        loop {
            match ws.next().await.unwrap().unwrap() {
                Message::Text(text) => return serde_json::from_str(&text).unwrap(),
                _ => continue,
            }
        }
    }

    /// Read until a message of `kind`, answering heartbeats, acking events and agent statuses.
    async fn until(ws: &mut Server, kind: &str, events: &mut Vec<Value>) -> Value {
        loop {
            let m = next_json(ws).await;
            match m["type"].as_str().unwrap() {
                t if t == kind => return m,
                "heartbeat" => ws.send(Message::Text(json!({"v": 1, "type": "heartbeat-ok"}).to_string())).await.unwrap(),
                "agent-status" => ws.send(Message::Text(json!({"v": 1, "type": "agent-status-ok", "payload": {}}).to_string())).await.unwrap(),
                "event" => {
                    events.push(m.clone());
                    ws.send(Message::Text(json!({"v": 1, "type": "ack", "payload": {"acked_through": m["seq_no"]}}).to_string())).await.unwrap();
                }
                _ => {}
            }
        }
    }

    async fn accept(listener: &TcpListener, resumed: Value) -> Server {
        let (stream, _) = listener.accept().await.unwrap();
        let mut ws = tokio_tungstenite::accept_hdr_async(stream, |req: &tokio_tungstenite::tungstenite::handshake::server::Request, resp| {
            assert_eq!(req.headers()["authorization"], "Bearer secret");
            assert_eq!(req.headers()["x-session-id"], SESSION);
            Ok(resp)
        })
        .await
        .unwrap();
        let hello = next_json(&mut ws).await;
        assert_eq!(hello["type"], "hello");
        ws.send(Message::Text(json!({"v": 1, "type": "hello-ok"}).to_string())).await.unwrap();
        let resume = next_json(&mut ws).await;
        assert_eq!(resume["type"], "resume");
        assert_eq!(resume["payload"]["refresh_token"], "secret");
        ws.send(Message::Text(json!({"v": 1, "type": "resumed", "payload": resumed}).to_string())).await.unwrap();
        ws
    }

    fn resumed(extra: Value) -> Value {
        let mut base = json!({"session_id": SESSION, "connection_generation": 1, "camera_enabled": true, "screen_enabled": true, "acked_through": 0,
                              "desired_lifecycle_state": "READY", "observed_lifecycle_state": "READY", "control_generation": 0});
        for (k, v) in extra.as_object().unwrap() {
            base[k] = v.clone();
        }
        base
    }

    fn command(kind: &str, id: &str, generation: i64) -> Message {
        Message::Text(json!({"v": 1, "type": "command", "payload": {"command_id": id, "type": kind, "idempotency_key": id, "session_id": SESSION, "control_generation": generation, "body": {"message": "Look at your screen"}}}).to_string())
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn full_exam_over_a_real_socket() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let mut rig = rig(port);
        let server = tokio::spawn(async move {
            let mut ws = accept(&listener, resumed(json!({}))).await;
            let mut events = Vec::new();
            let status = until(&mut ws, "agent-status", &mut events).await;
            assert_eq!(status["payload"]["observed_lifecycle_state"], "READY");
            assert_eq!(status["payload"]["observation_mode"], "desktop-v1");
            assert_eq!(status["payload"]["allowed_capabilities"], json!(["camera", "screen"]));
            ws.send(Message::Text(json!({"v": 1, "type": "agent-status-ok"}).to_string())).await.unwrap();
            ws.send(command("EXAM_START", "c1", 1)).await.unwrap();
            let result = until(&mut ws, "command-result", &mut events).await;
            assert_eq!(result["payload"]["ok"], true, "{result}");
            assert_eq!(result["payload"]["observed_lifecycle_state"], "IN_EXAM");
            ws.send(Message::Text(json!({"v": 1, "type": "command-result-ok", "payload": {"command_id": "c1"}}).to_string())).await.unwrap();
            ws.send(command("WARN", "w1", 1)).await.unwrap();
            let warned = until(&mut ws, "command-result", &mut events).await;
            assert!(warned["payload"]["displayed_at"].is_number());
            ws.send(Message::Text(json!({"v": 1, "type": "live-demand", "payload": {"kinds": ["camera"], "mode": "detail"}}).to_string())).await.unwrap();
            let frame = until(&mut ws, "live-frame", &mut events).await;
            assert_eq!(frame["payload"]["kind"], "camera");
            ws.send(command("EXAM_END", "c2", 2)).await.unwrap();
            let ended = until(&mut ws, "command-result", &mut events).await;
            assert_eq!(ended["payload"]["observed_lifecycle_state"], "ENDED");
            ws.send(Message::Text(json!({"v": 1, "type": "command-result-ok", "payload": {"command_id": "c2"}}).to_string())).await.unwrap();
            // Drain until the agent closes after flushing everything.
            loop {
                match ws.next().await {
                    Some(Ok(Message::Text(text))) => {
                        let m: Value = serde_json::from_str(&text).unwrap();
                        if m["type"] == "event" {
                            events.push(m.clone());
                            ws.send(Message::Text(json!({"v": 1, "type": "ack", "payload": {"acked_through": m["seq_no"]}}).to_string())).await.unwrap();
                        } else if m["type"] == "heartbeat" {
                            ws.send(Message::Text(json!({"v": 1, "type": "heartbeat-ok"}).to_string())).await.unwrap();
                        }
                    }
                    _ => break,
                }
            }
            events
        });
        rig.agent.run(None).await.unwrap();
        let events = server.await.unwrap();
        let types: Vec<String> = events.iter().map(|e| e["payload"]["event_type"].as_str().unwrap().to_owned()).collect();
        assert!(types.contains(&"COMMAND_RECEIPT".to_string()), "{types:?}");
        assert!(types.contains(&"WARNING_DISPLAYED".to_string()), "{types:?}");
        assert!(types.contains(&"INTEGRITY_HINT".to_string()), "{types:?}");
        let seqs: Vec<i64> = events.iter().map(|e| e["seq_no"].as_i64().unwrap()).collect();
        let mut sorted = seqs.clone();
        sorted.sort();
        assert_eq!(seqs, sorted, "events arrive in order");
        assert_eq!(rig.journal.pending(100).unwrap().len(), 0, "everything acknowledged");
        assert!(rig.agent.view.lock().unwrap().ended);
        assert_eq!(rig.platform.warnings.lock().unwrap().as_slice(), ["Look at your screen"]);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn reconnect_replays_unacknowledged_events_and_adopts_running_exam() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let mut rig = rig(port);
        rig.journal.append("PRE", json!({"n": 1}), "normal").unwrap();
        rig.journal.append("PRE", json!({"n": 2}), "normal").unwrap();
        let server = tokio::spawn(async move {
            // First connection: receive events, never ack, then drop.
            let mut ws = accept(&listener, resumed(json!({"desired_lifecycle_state": "IN_EXAM", "observed_lifecycle_state": "IN_EXAM", "control_generation": 3}))).await;
            let mut first = Vec::new();
            while first.len() < 2 {
                let m = next_json(&mut ws).await;
                if m["type"] == "event" {
                    first.push(m["seq_no"].as_i64().unwrap());
                }
            }
            drop(ws);
            // Second connection: the server says it already holds seq 1 durably.
            let mut ws = accept(&listener, resumed(json!({"desired_lifecycle_state": "IN_EXAM", "observed_lifecycle_state": "DEGRADED", "control_generation": 3, "acked_through": 1}))).await;
            let mut events = Vec::new();
            let status = until(&mut ws, "agent-status", &mut events).await;
            ws.send(Message::Text(json!({"v": 1, "type": "agent-status-ok"}).to_string())).await.unwrap();
            let mut replayed = Vec::new();
            while replayed.len() < 1 {
                let m = next_json(&mut ws).await;
                if m["type"] == "event" {
                    replayed.push(m["seq_no"].as_i64().unwrap());
                }
            }
            (first, status, replayed)
        });
        rig.agent.run(Some(2)).await.unwrap();
        let (first, status, replayed) = server.await.unwrap();
        assert_eq!(first, vec![1, 2]);
        assert_eq!(status["payload"]["observed_lifecycle_state"], "DEGRADED", "a fresh agent adopts the running exam");
        assert_eq!(replayed[0], 2, "seq 1 is held by the server and not replayed");
        let s = rig.agent.supervisor.lock().unwrap();
        assert_eq!(s.control_generation, 3);
        assert!(!s.may_start_ai(), "adopting never starts observation");
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn foreign_session_and_bad_ack_are_fatal() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let mut rig = rig(port);
        let server = tokio::spawn(async move {
            let mut ws = accept(&listener, resumed(json!({}))).await;
            let mut events = Vec::new();
            until(&mut ws, "agent-status", &mut events).await;
            ws.send(Message::Text(json!({"v": 1, "type": "ack", "payload": {"acked_through": 999}}).to_string())).await.unwrap();
            // Keep the socket open until the agent closes it.
            while let Some(Ok(message)) = ws.next().await {
                if message.is_close() {
                    break;
                }
            }
        });
        let result = rig.agent.run(None).await;
        assert!(matches!(result, Err(GatewayError::Fatal(_))), "an ack past the journal belongs to another stream");
        server.await.unwrap();
    }

    #[test]
    fn backoff_is_bounded_full_jitter() {
        let mut rng = rand::rngs::StdRng::seed_from_u64(1);
        for failures in 0..40 {
            let d = reconnect_delay(failures, 1.0, 30.0, &mut rng);
            assert!((0.0..=30.0).contains(&d));
            if failures <= 1 {
                assert!(d <= 1.0);
            }
        }
    }

    /// The agent-status capabilities, which the live media publisher follows too.
    #[test]
    fn the_microphone_joins_only_an_allowed_laptop_with_policy_and_consent() {
        let dir = tempfile::tempdir().unwrap();
        let (journal, _) = Journal::open(&dir.path().join("j.sqlite"), [9; 32]).unwrap();
        let platform = Arc::new(FakePlatform::default());
        let mut s = Supervisor::new(Arc::new(journal), platform, ConsentRecord { camera: true, screen: true, microphone: true, ..Default::default() });
        s.apply_consent(Some(&[Capability::Camera, Capability::Screen]));
        assert_eq!(allowed_capabilities(&s, true, true, true), vec!["camera", "screen", "microphone"]);
        assert_eq!(allowed_capabilities(&s, true, true, false), vec!["camera", "screen"], "no policy or no device: no microphone");
        assert_eq!(allowed_capabilities(&s, true, false, false), vec!["camera"], "screen not operational");
        assert!(allowed_capabilities(&s, false, true, true).is_empty(), "nothing while the exam window is not in front");
        s.consent.microphone = false;
        assert_eq!(allowed_capabilities(&s, true, true, true), vec!["camera", "screen"], "the candidate said no to the microphone");
        s.consent = ConsentRecord { microphone: true, ..Default::default() };
        s.apply_consent(Some(&[Capability::Camera, Capability::Screen]));
        assert!(!allowed_capabilities(&s, true, false, true).contains(&"microphone"), "never the microphone alone");
        assert!(microphone_policy(&json!({"microphone_enabled": true, "media_transport": "livekit"})));
        // Pre-exam checks (no exam window yet): the camera with consent; the microphone only for the voice sample.
        use crate::prechecks::Capture;
        let (journal, _) = Journal::open(&dir.path().join("p.sqlite"), [7; 32]).unwrap();
        let mut s = Supervisor::new(Arc::new(journal), Arc::new(FakePlatform::default()), ConsentRecord { camera: true, ..Default::default() });
        s.apply_consent(Some(&[Capability::Camera, Capability::Screen]));
        let camera = Capture { camera: true, microphone: false };
        let voice = Capture { camera: true, microphone: true };
        assert_eq!(precheck_capabilities(&s, camera, true), vec!["camera"]);
        assert_eq!(precheck_capabilities(&s, voice, true), vec!["camera"], "no microphone consent: no microphone");
        s.consent.microphone = true;
        assert_eq!(precheck_capabilities(&s, voice, true), vec!["camera", "microphone"]);
        assert_eq!(precheck_capabilities(&s, camera, true), vec!["camera"], "the microphone only when the step needs it");
        assert_eq!(precheck_capabilities(&s, voice, false), vec!["camera"], "no device or no policy: no microphone");
        s.consent.camera = false;
        assert!(precheck_capabilities(&s, voice, true).is_empty(), "no camera consent: nothing, never the microphone alone");
        assert!(!microphone_policy(&json!({"microphone_enabled": true, "media_transport": "preview"})));
        assert!(!microphone_policy(&json!({"microphone_enabled": false, "media_transport": "livekit"})));
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn agent_status_lists_the_microphone_when_the_exam_uses_it() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let mut rig = rig(port);
        rig.agent.supervisor.lock().unwrap().consent.microphone = true;
        rig.agent.microphone.store(true, std::sync::atomic::Ordering::Relaxed);
        let server = tokio::spawn(async move {
            let mut ws = accept(&listener, resumed(json!({"microphone_enabled": true, "media_transport": "livekit"}))).await;
            let status = until(&mut ws, "agent-status", &mut Vec::new()).await;
            status["payload"]["allowed_capabilities"].clone()
        });
        let _ = tokio::time::timeout(Duration::from_secs(5), rig.agent.run(Some(1))).await;
        assert_eq!(server.await.unwrap(), json!(["camera", "screen", "microphone"]));
    }

    /// The microphone answer arrives after the connection's first status: the agent sends a new
    /// one so the server sees the microphone before the exam starts.
    #[tokio::test(flavor = "multi_thread")]
    async fn a_later_consent_answer_sends_a_new_status() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let mut rig = rig(port);
        rig.agent.microphone.store(true, std::sync::atomic::Ordering::Relaxed);
        let supervisor = rig.agent.supervisor.clone();
        let refresh = rig.agent.refresh_status.clone();
        let server = tokio::spawn(async move {
            let mut ws = accept(&listener, resumed(json!({"microphone_enabled": true, "media_transport": "livekit"}))).await;
            let first = until(&mut ws, "agent-status", &mut Vec::new()).await;
            ws.send(Message::Text(json!({"v": 1, "type": "agent-status-ok"}).to_string())).await.unwrap();
            supervisor.lock().unwrap().consent.microphone = true;
            refresh.store(true, std::sync::atomic::Ordering::SeqCst);
            let second = until(&mut ws, "agent-status", &mut Vec::new()).await;
            (first["payload"]["allowed_capabilities"].clone(), second["payload"]["allowed_capabilities"].clone())
        });
        let _ = tokio::time::timeout(Duration::from_secs(5), rig.agent.run(Some(1))).await;
        let (first, second) = server.await.unwrap();
        assert_eq!(first, json!(["camera", "screen"]));
        assert_eq!(second, json!(["camera", "screen", "microphone"]));
    }
}
