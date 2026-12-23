//! The laptop's live media publisher (port of agent/live_publisher.py LiveKitPublisher).
//!
//! The laptop is an untrusted camera: it gets a short-lived, publish-only token from the control
//! plane, never subscribes, and publishes its webcam, screen and (when policy and consent allow)
//! microphone while the exam is active. Leaving the active state (pause, end, revocation, lost
//! connection) disconnects, which unpublishes every track. Media failure never blocks the exam: it
//! is journaled as OBSERVATION_UNAVAILABLE for the affected capability (transport "livekit") and
//! retried with full-jitter backoff. What is being published is journaled as MEDIA_PUBLISHING.

use futures_util::future::BoxFuture;
use rand::{Rng, SeedableRng};
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet, HashSet};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use std::sync::atomic::{AtomicBool, Ordering};
use tokio::sync::Notify;
use tokio::time::Instant;

use crate::frame::{AudioChunk, VideoFrame};
use crate::grant::{parse_grant, Source};

pub const TRANSPORT: &str = "livekit";
/// Consecutive missing frames before a source counts as unavailable.
pub const MISSED_FRAMES: u32 = 12;
/// A published microphone that yields no audio for this long is reported.
pub const MIC_SILENCE: Duration = Duration::from_secs(5);
/// A session that stayed connected this long was healthy: the backoff starts over after it (#143).
pub const HEALTHY_SESSION: Duration = Duration::from_secs(60);
/// Media that kept flowing this long after its first frame also counts as healthy (#149).
pub const HEALTHY_MEDIA: Duration = Duration::from_secs(10);

#[derive(Debug, Clone, PartialEq, thiserror::Error)]
pub enum MediaError {
    /// The control plane refused the token (401/403: revoked; 409: policy or state); 0 = network.
    #[error("media token refused ({0})")]
    Token(u16),
    #[error("media token response is malformed")]
    Grant,
    #[error("media server: {0}")]
    Room(String),
    #[error("media room disconnected")]
    Disconnected,
}

/// One connected media room (LiveKit in the app; a fake in tests).
/// The network peers a live connection uses: remote ICE candidate addresses (IP literals as
/// WebRTC reports them) and the TURN/STUN server URLs of its relay candidates.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct MediaPeers {
    pub addresses: Vec<String>,
    pub turn: Vec<String>,
}

/// How often the peers are read: often while ICE settles, then rarely.
const PEERS_EARLY: Duration = Duration::from_secs(5);
const PEERS_EARLY_FOR: Duration = Duration::from_secs(60);
const PEERS_LATER: Duration = Duration::from_secs(30);

pub trait Room: Send {
    fn connected(&self) -> bool;
    /// The peers the connection uses now (none when unknown).
    fn peers(&self) -> BoxFuture<'_, MediaPeers> {
        Box::pin(async { MediaPeers::default() })
    }
    fn publish(&mut self, source: Source) -> BoxFuture<'_, Result<(), MediaError>>;
    fn unpublish(&mut self, source: Source) -> BoxFuture<'_, Result<(), MediaError>>;
    fn push_video(&mut self, source: Source, frame: &VideoFrame) -> Result<(), MediaError>;
    fn push_audio(&mut self, chunk: &AudioChunk) -> BoxFuture<'_, Result<(), MediaError>>;
    fn disconnect(&mut self) -> BoxFuture<'_, ()>;
}

pub trait Connector: Send + Sync {
    fn connect(&self, url: String, token: String) -> BoxFuture<'static, Result<Box<dyn Room>, MediaError>>;
}

/// What the publisher needs from the app.
pub trait Host: Send + Sync + 'static {
    /// The grant JSON from the media-token route, or the HTTP status of a refusal (0: network).
    fn token(&self) -> BoxFuture<'static, Result<Value, u16>>;
    /// Connected, exam active (or a pre-exam check), workspace ready.
    fn should_publish(&self) -> bool;
    /// Sources the candidate consented to and this laptop can provide right now.
    fn allowed(&self) -> BTreeSet<Source>;
    fn camera_frame(&self) -> Option<VideoFrame>;
    fn screen_frame(&self) -> Option<VideoFrame>;
    fn microphone(&self) -> Option<AudioChunk>;
    fn microphone_stop(&self) {}
    /// Journal an event (OBSERVATION_UNAVAILABLE, MEDIA_PUBLISHING).
    fn report(&self, event_type: &str, payload: Value);
    /// Where the media goes (the grant's URL, then the peers the connection uses), so a network
    /// lock can allow exactly those. Called before connecting and whenever the peers change.
    fn media_endpoints(&self, _url: &str, _peers: &MediaPeers) {}
}

#[derive(Debug, Clone)]
pub struct Config {
    pub camera_fps: f64,
    pub screen_fps: f64,
    pub idle_poll: Duration,
    pub backoff_base_s: f64,
    pub backoff_cap_s: f64,
    /// Plaintext ws:// media servers are accepted (development deployments only).
    pub development: bool,
    /// Read frames on the blocking pool (the app); tests read them inline.
    pub offload: bool,
}

impl Default for Config {
    fn default() -> Self {
        Config { camera_fps: 8.0, screen_fps: 1.0, idle_poll: Duration::from_millis(500), backoff_base_s: 1.0, backoff_cap_s: 30.0, development: false, offload: true }
    }
}

/// What the app shows and tests read: the publisher's current state.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Health {
    /// "idle", "connecting", "publishing" or "retrying".
    pub state: &'static str,
    pub published: Vec<Source>,
    pub frames: BTreeMap<Source, u64>,
    pub failures: u32,
    pub sessions: u64,
    pub last_error: Option<String>,
}

pub fn reconnect_delay(failures: u32, base: f64, cap: f64, rng: &mut impl Rng) -> f64 {
    let exponent = failures.saturating_sub(1).min(16) as i32;
    rng.gen_range(0.0..=cap.min(base * 2f64.powi(exponent)))
}

pub struct Publisher {
    cfg: Config,
    host: Arc<dyn Host>,
    connector: Arc<dyn Connector>,
    pub health: Arc<Mutex<Health>>,
    reported: HashSet<Source>,
    failures: u32,
    rng: rand::rngs::StdRng,
}

struct Live {
    due: Instant,
    missed: u32,
}

impl Publisher {
    pub fn new(cfg: Config, host: Arc<dyn Host>, connector: Arc<dyn Connector>) -> Publisher {
        let health = Health { state: "idle", ..Health::default() };
        Publisher { cfg, host, connector, health: Arc::new(Mutex::new(health)), reported: HashSet::new(), failures: 0, rng: rand::rngs::StdRng::from_entropy() }
    }

    fn set_state(&self, state: &'static str) {
        self.health.lock().unwrap().state = state;
    }

    fn unavailable(&mut self, source: Source, reason: &str) {
        if !self.reported.insert(source) {
            return;
        }
        self.host.report("OBSERVATION_UNAVAILABLE", json!({"capability": source.capability(), "transport": TRANSPORT, "reason": reason, "observed_at": now_s()}));
    }

    fn published_changed(&self, published: &BTreeMap<Source, Live>) {
        let sources: Vec<Source> = published.keys().copied().collect();
        let changed = {
            let mut health = self.health.lock().unwrap();
            let changed = health.published != sources;
            health.published = sources.clone();
            changed
        };
        if changed {
            let names: Vec<&str> = sources.iter().map(|s| s.capability()).collect();
            self.host.report("MEDIA_PUBLISHING", json!({"transport": TRANSPORT, "sources": names, "observed_at": now_s()}));
        }
    }

    /// Run until `stop` is stopped.
    pub async fn run(&mut self, stop: Stop) {
        while !stop.is_stopped() {
            if !self.host.should_publish() {
                self.set_state("idle");
                stop.sleep(self.cfg.idle_poll).await;
                continue;
            }
            let reason = match self.session(&stop).await {
                Ok(()) => {
                    self.failures = 0;
                    continue;
                }
                Err(MediaError::Token(status)) if status == 401 || status == 403 => "credential_revoked",
                Err(MediaError::Token(_)) | Err(MediaError::Grant) => "token_refused",
                Err(_) => "media_unavailable",
            };
            self.failures += 1;
            {
                let mut health = self.health.lock().unwrap();
                health.failures = self.failures;
                health.state = "retrying";
                health.published.clear();
                health.last_error = Some(reason.into());
            }
            for source in self.host.allowed() {
                self.unavailable(source, reason);
            }
            let delay = reconnect_delay(self.failures, self.cfg.backoff_base_s, self.cfg.backoff_cap_s, &mut self.rng);
            stop.sleep(Duration::from_secs_f64(delay)).await;
        }
        self.set_state("idle");
    }

    async fn session(&mut self, stop: &Stop) -> Result<(), MediaError> {
        self.set_state("connecting");
        let body = self.host.token().await.map_err(MediaError::Token)?;
        let grant = parse_grant(&body, self.cfg.development).map_err(|_| MediaError::Grant)?;
        self.host.media_endpoints(&grant.url, &MediaPeers::default());
        let mut room = self.connector.connect(grant.url.clone(), grant.token.clone()).await?;
        self.health.lock().unwrap().sessions += 1;
        let result = self.publish_loop(room.as_mut(), &grant.sources, &grant.url, stop).await;
        if self.health.lock().unwrap().published.contains(&Source::Microphone) {
            self.host.microphone_stop();
        }
        room.disconnect().await;
        self.published_changed(&BTreeMap::new());
        result
    }

    async fn publish_loop(&mut self, room: &mut dyn Room, granted: &[Source], url: &str, stop: &Stop) -> Result<(), MediaError> {
        let connected_at = Instant::now();
        let mut peers = MediaPeers::default();
        let mut peers_due = Instant::now() + PEERS_EARLY;
        let mut first_media: Option<Instant> = None;
        let mut live: BTreeMap<Source, Live> = BTreeMap::new();
        let camera_every = Duration::from_secs_f64(1.0 / self.cfg.camera_fps.max(0.2));
        let screen_every = Duration::from_secs_f64(1.0 / self.cfg.screen_fps.max(0.1));
        self.set_state("publishing");
        while !stop.is_stopped() && self.host.should_publish() {
            if connected_at.elapsed() >= HEALTHY_SESSION {
                self.failures = 0;
            }
            if !room.connected() {
                return Err(MediaError::Disconnected);
            }
            if Instant::now() >= peers_due {
                peers_due = Instant::now() + if connected_at.elapsed() < PEERS_EARLY_FOR { PEERS_EARLY } else { PEERS_LATER };
                let now = room.peers().await;
                if !now.addresses.is_empty() || !now.turn.is_empty() {
                    if now != peers {
                        self.host.media_endpoints(url, &now);
                        peers = now;
                    }
                }
            }
            let wanted: BTreeSet<Source> = self.host.allowed().into_iter().filter(|s| granted.contains(s)).collect();
            // A consent withdrawal or a policy change unpublishes that source at once.
            for source in live.keys().copied().filter(|s| !wanted.contains(s)).collect::<Vec<_>>() {
                live.remove(&source);
                if source == Source::Microphone {
                    self.host.microphone_stop();
                }
                room.unpublish(source).await?;
            }
            let mut changed = live.len() != self.health.lock().unwrap().published.len();
            for source in wanted.iter().copied().filter(|s| !live.contains_key(s)).collect::<Vec<_>>() {
                match room.publish(source).await {
                    Ok(()) => {
                        live.insert(source, Live { due: Instant::now(), missed: 0 });
                        changed = true;
                    }
                    Err(error) => {
                        log::warn!("could not publish {}: {error}", source.track());
                        self.unavailable(source, "publish_failed");
                    }
                }
            }
            if changed {
                self.published_changed(&live);
            }
            let mut flowed = false;
            for source in live.keys().copied().collect::<Vec<_>>() {
                if !self.host.should_publish() || !self.host.allowed().contains(&source) {
                    continue;
                }
                if source == Source::Microphone {
                    match self.read(source).await {
                        Some(Captured::Audio(chunk)) => {
                            room.push_audio(&chunk).await?;
                            live.get_mut(&source).unwrap().due = Instant::now();
                            self.reported.remove(&source);
                            *self.health.lock().unwrap().frames.entry(source).or_default() += 1;
                            flowed = true;
                        }
                        _ => {
                            if live[&source].due.elapsed() >= MIC_SILENCE {
                                self.unavailable(source, "no_audio");
                            }
                        }
                    }
                    continue;
                }
                let entry = live.get_mut(&source).unwrap();
                if Instant::now() < entry.due {
                    continue;
                }
                // Keep the frame rate (the loop wakes every 20-50 ms); never build up a backlog.
                let every = if source == Source::Camera { camera_every } else { screen_every };
                entry.due = (entry.due + every).max(Instant::now());
                match self.read(source).await {
                    Some(Captured::Video(frame)) => {
                        live.get_mut(&source).unwrap().missed = 0;
                        self.reported.remove(&source);
                        room.push_video(source, &frame)?;
                        *self.health.lock().unwrap().frames.entry(source).or_default() += 1;
                        flowed = true;
                    }
                    _ => {
                        let entry = live.get_mut(&source).unwrap();
                        entry.missed += 1;
                        if entry.missed >= MISSED_FRAMES {
                            self.unavailable(source, "no_frames");
                        }
                    }
                }
            }
            if flowed {
                let first = *first_media.get_or_insert_with(Instant::now);
                if first.elapsed() >= HEALTHY_MEDIA {
                    self.failures = 0;
                }
            }
            self.health.lock().unwrap().failures = self.failures;
            let pause = if live.contains_key(&Source::Microphone) { Duration::from_millis(20) } else { Duration::from_millis(50) };
            stop.sleep(pause).await;
        }
        Ok(())
    }

    async fn read(&self, source: Source) -> Option<Captured> {
        let host = self.host.clone();
        let read = move || match source {
            Source::Camera => host.camera_frame().map(Captured::Video),
            Source::Screen => host.screen_frame().map(Captured::Video),
            Source::Microphone => host.microphone().map(Captured::Audio),
        };
        if self.cfg.offload { tokio::task::spawn_blocking(read).await.ok().flatten() } else { read() }
    }
}

enum Captured {
    Video(VideoFrame),
    Audio(AudioChunk),
}

/// Stops a publisher (the session closed or the app is exiting); sleeps end at once.
#[derive(Clone, Default)]
pub struct Stop {
    flag: Arc<AtomicBool>,
    notify: Arc<Notify>,
}

impl Stop {
    pub fn stop(&self) {
        self.flag.store(true, Ordering::SeqCst);
        self.notify.notify_waiters();
    }
    pub fn is_stopped(&self) -> bool {
        self.flag.load(Ordering::SeqCst)
    }
    pub async fn sleep(&self, duration: Duration) {
        let notified = self.notify.notified();
        tokio::pin!(notified);
        notified.as_mut().enable();
        if self.is_stopped() {
            return;
        }
        tokio::select! {
            _ = tokio::time::sleep(duration) => {}
            _ = notified => {}
        }
    }
}

fn now_s() -> f64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs_f64()).unwrap_or(0.0)
}

#[cfg(test)]
#[path = "publisher_tests.rs"]
mod tests;
