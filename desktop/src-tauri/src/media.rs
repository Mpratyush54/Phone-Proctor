//! Live media from Rust: the app side of pp_media's publisher (webcam, screen, microphone to the
//! exam's LiveKit room). The exam webview never gets media or network access; capture and
//! publishing happen here, and the publisher's health goes to the journal (OBSERVATION_UNAVAILABLE,
//! MEDIA_PUBLISHING) and to the main window.

use futures_util::future::BoxFuture;
use serde_json::{json, Value};
use std::collections::BTreeSet;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use pp_core::api::Api;
use pp_core::credentials::DeviceCredential;
use pp_core::gateway::{allowed_capabilities, microphone_policy, precheck_capabilities, AgentView};
use pp_core::journal::Journal;
use pp_core::lifecycle::{State, Supervisor};
use pp_core::platform::Platform;
use pp_core::prechecks::Capture;
use pp_core::workspace::WorkspacePresence;
use pp_media::{Health, Host, Source, VideoFrame};

use crate::platform::DesktopPlatform;

/// The screen track is sent at most this size (1 frame per second).
pub const SCREEN_MAX: (u32, u32) = (1280, 720);

/// A running publisher of one exam session.
pub struct Media {
    pub stop: pp_media::Stop,
    pub health: Arc<Mutex<Health>>,
    /// What the microphone captures (the voice sample's level meter on the checks screen).
    pub microphone: Arc<MicLevel>,
}

/// The microphone as the app captured it, before it goes to the media server. A published microphone
/// track carries digital silence whenever the app has no audio for it (libwebrtc fills every 10 ms), so
/// "published" alone does not mean the candidate can be heard: this says whether sound arrives at all.
#[derive(Debug, Default)]
pub struct MicLevel {
    /// 10 ms frames captured since the last reset.
    pub frames: AtomicU64,
    /// Loudest sample (0..=32767) since the level was last read.
    pub peak: AtomicU32,
    /// Why the device could not be opened, if it could not.
    pub error: Mutex<Option<String>>,
}

impl MicLevel {
    pub fn record(&self, samples: &[i16]) {
        let peak = samples.iter().map(|s| s.unsigned_abs() as u32).max().unwrap_or(0);
        self.frames.fetch_add((samples.len() / pp_media::frame::AUDIO_CHUNK) as u64, Ordering::Relaxed);
        self.peak.fetch_max(peak, Ordering::Relaxed);
    }

    pub fn failed(&self, error: String) {
        *self.error.lock().unwrap() = Some(error);
    }

    pub fn reset(&self) {
        self.frames.store(0, Ordering::Relaxed);
        self.peak.store(0, Ordering::Relaxed);
        *self.error.lock().unwrap() = None;
    }

    /// Frames so far, the peak since the last read (then cleared), and the open error.
    pub fn read(&self) -> Value {
        json!({
            "frames": self.frames.load(Ordering::Relaxed),
            "peak": self.peak.swap(0, Ordering::Relaxed),
            "error": self.error.lock().unwrap().clone(),
        })
    }
}

pub struct MediaHost {
    pub api: Api,
    pub credential: DeviceCredential,
    pub view: Arc<Mutex<AgentView>>,
    pub supervisor: Arc<Mutex<Supervisor>>,
    pub workspace: Arc<WorkspacePresence>,
    pub platform: Arc<DesktopPlatform>,
    pub journal: Arc<Journal>,
    pub workspace_ready: Arc<AtomicBool>,
    pub microphone_device: bool,
    #[cfg(feature = "livekit")]
    pub microphone: Mutex<Option<pp_media::microphone::Microphone>>,
    pub mic_level: Arc<MicLevel>,
    screen_ready: Mutex<(Option<Instant>, bool)>,
    /// The network lock: told where the media goes so exactly that stays reachable (no wildcards).
    pub lock: Mutex<Option<pp_netlock::client::Handle>>,
    /// A laptop pre-exam check window is open (controller.rs): what it publishes until it closes.
    pub precheck: Arc<Mutex<Option<Capture>>>,
}

impl MediaHost {
    #[allow(clippy::too_many_arguments)]
    pub fn new(api: Api, credential: DeviceCredential, view: Arc<Mutex<AgentView>>, supervisor: Arc<Mutex<Supervisor>>, workspace: Arc<WorkspacePresence>,
               platform: Arc<DesktopPlatform>, journal: Arc<Journal>, workspace_ready: Arc<AtomicBool>, precheck: Arc<Mutex<Option<Capture>>>) -> MediaHost {
        MediaHost {
            api, credential, view, supervisor, workspace, platform, journal, workspace_ready, precheck,
            microphone_device: microphone_available(),
            #[cfg(feature = "livekit")]
            microphone: Mutex::new(None),
            mic_level: Arc::new(MicLevel::default()),
            screen_ready: Mutex::new((None, false)),
            lock: Mutex::new(None),
        }
    }

    /// Connected and the policy uses LiveKit.
    fn livekit_connected(&self) -> bool {
        let view = self.view.lock().unwrap();
        view.connected && view.server.as_ref().is_some_and(|s| s["media_transport"] == "livekit")
    }

    /// The exam runs with observation allowed and the exam window in front (agent/remote.py media_active).
    fn exam_publishing(&self) -> bool {
        if !self.workspace.ready() {
            return false;
        }
        let s = self.supervisor.lock().unwrap();
        s.desired == State::InExam && s.may_start_ai()
    }

    /// A pre-exam check window is open, before the exam (never once it runs, pauses or ends).
    fn precheck_capture(&self) -> Option<Capture> {
        let capture = (*self.precheck.lock().unwrap())?;
        let s = self.supervisor.lock().unwrap();
        let before_exam = !matches!(s.desired, State::InExam | State::Paused | State::Ended | State::Blocked);
        before_exam.then_some(capture)
    }

    fn microphone_ready(&self) -> bool {
        self.microphone_device && self.view.lock().unwrap().server.as_ref().is_some_and(microphone_policy)
    }

    /// Screen capture works and one display is connected (re-checked at most once a second:
    /// enumerating monitors is not free and the publisher asks every 20-50 ms).
    fn screen_ready(&self) -> bool {
        let mut cached = self.screen_ready.lock().unwrap();
        if cached.0.map_or(true, |at| at.elapsed() >= Duration::from_secs(1)) {
            *cached = (Some(Instant::now()), self.platform.screen_available() && self.platform.single_display());
        }
        cached.1
    }
}

/// Whether this computer has an input device the microphone track could use.
pub fn microphone_available() -> bool {
    #[cfg(feature = "livekit")]
    {
        pp_media::microphone::Microphone::available()
    }
    #[cfg(not(feature = "livekit"))]
    {
        false
    }
}

impl Host for MediaHost {
    fn token(&self) -> BoxFuture<'static, Result<Value, u16>> {
        let api = self.api.clone();
        let credential = self.credential.clone();
        Box::pin(async move { api.media_token(&credential).await.map_err(|e| e.status) })
    }

    /// Connected, the policy uses LiveKit, and either the exam runs with observation allowed and the
    /// exam window in front (agent/remote.py media_active), or a pre-exam check window is open (the AI
    /// worker verifies id_face, gaze_calibration and voice_sample from these tracks).
    fn should_publish(&self) -> bool {
        self.livekit_connected() && (self.exam_publishing() || self.precheck_capture().is_some())
    }

    fn allowed(&self) -> BTreeSet<Source> {
        let microphone = self.microphone_ready();
        if !self.exam_publishing() {
            // Before the exam only an open check window publishes, and only what that step needs.
            let Some(capture) = self.precheck_capture() else { return BTreeSet::new() };
            let s = self.supervisor.lock().unwrap();
            return precheck_capabilities(&s, capture, microphone).into_iter().filter_map(Source::from_capability).collect();
        }
        let present = self.workspace.snapshot().0;
        let screen = self.screen_ready();
        let s = self.supervisor.lock().unwrap();
        allowed_capabilities(&s, present, screen, microphone).into_iter().filter_map(Source::from_capability).collect()
    }

    fn camera_frame(&self) -> Option<VideoFrame> {
        let image = self.platform.camera_rgb()?;
        VideoFrame::from_packed(image.width(), image.height(), 3, image.as_raw())
    }

    fn screen_frame(&self) -> Option<VideoFrame> {
        if !self.workspace_ready.load(Ordering::Relaxed) {
            return None;
        }
        let monitors = xcap::Monitor::all().ok()?;
        let monitor = monitors.iter().find(|m| m.is_primary().unwrap_or(false)).or(monitors.first())?;
        let image = monitor.capture_image().ok()?;
        let (w, h, pixels) = pp_media::frame::fit(image.width(), image.height(), 4, image.as_raw(), SCREEN_MAX.0, SCREEN_MAX.1);
        VideoFrame::from_packed(w, h, 4, &pixels)
    }

    fn microphone(&self) -> Option<pp_media::AudioChunk> {
        #[cfg(feature = "livekit")]
        {
            let mut slot = self.microphone.lock().unwrap();
            if slot.is_none() {
                let mic = pp_media::microphone::Microphone::new();
                if let Err(error) = mic.start() {
                    log::warn!("microphone: {error}");
                    self.mic_level.failed(error);
                    return None;
                }
                *slot = Some(mic);
            }
            let chunk = slot.as_ref().and_then(|m| m.read());
            if let Some(chunk) = &chunk {
                self.mic_level.record(&chunk.samples);
            }
            chunk
        }
        #[cfg(not(feature = "livekit"))]
        {
            None
        }
    }

    fn microphone_stop(&self) {
        #[cfg(feature = "livekit")]
        if let Some(mic) = self.microphone.lock().unwrap().take() {
            mic.stop();
        }
    }

    fn media_endpoints(&self, url: &str, peers: &pp_media::MediaPeers) {
        let spec = pp_netlock::endpoints::media_spec(Some(url), &peers.addresses, &peers.turn);
        if spec == pp_netlock::endpoints::AllowSpec::default() {
            return;
        }
        if let Some(lock) = self.lock.lock().unwrap().as_ref() {
            lock.update(spec);
        }
    }

    fn report(&self, event_type: &str, payload: Value) {
        let priority = if event_type == "OBSERVATION_UNAVAILABLE" { "high" } else { "normal" };
        if let Err(error) = self.journal.append(event_type, payload, priority) {
            log::warn!("could not journal {event_type}: {error}");
        }
    }
}

/// Start publishing for a session (LiveKit builds); the publisher idles until the exam is active.
#[cfg(feature = "livekit")]
pub fn start(host: MediaHost, development: bool) -> Media {
    let microphone = host.mic_level.clone();
    let cfg = pp_media::Config { development, ..pp_media::Config::default() };
    let mut publisher = pp_media::Publisher::new(cfg, Arc::new(host), Arc::new(pp_media::livekit_room::LiveKitConnector));
    let health = publisher.health.clone();
    let stop = pp_media::Stop::default();
    let s = stop.clone();
    tauri::async_runtime::spawn(async move { publisher.run(s).await });
    Media { stop, health, microphone }
}

/// Builds without the LiveKit SDK publish nothing (the legacy preview path stays available).
#[cfg(not(feature = "livekit"))]
pub fn start(host: MediaHost, _development: bool) -> Media {
    Media { stop: pp_media::Stop::default(), health: Arc::new(Mutex::new(Health { state: "unavailable", ..Health::default() })), microphone: host.mic_level.clone() }
}

/// The publisher's state for the main window and support logs.
pub fn health_json(health: &Health) -> Value {
    json!({
        "state": health.state,
        "published": health.published.iter().map(|s| s.capability()).collect::<Vec<_>>(),
        "frames": health.frames.iter().map(|(s, n)| (s.capability().to_owned(), json!(n))).collect::<serde_json::Map<_, _>>(),
        "failures": health.failures,
        "sessions": health.sessions,
        "last_error": health.last_error,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_mic_level_counts_frames_and_keeps_the_peak_until_read() {
        let level = MicLevel::default();
        assert_eq!(level.read(), json!({"frames": 0, "peak": 0, "error": null}), "nothing captured: the meter can say so");
        level.record(&[0i16; 480]);
        level.record(&[100, -2_000, 30].iter().copied().cycle().take(960).collect::<Vec<i16>>());
        level.record(&[i16::MIN; 480]);
        assert_eq!(level.read(), json!({"frames": 4, "peak": 32_768, "error": null}));
        assert_eq!(level.read()["peak"], 0, "the peak is since the last read");
        level.failed("access denied".into());
        assert_eq!(level.read()["error"], "access denied");
        level.reset();
        assert_eq!(level.read(), json!({"frames": 0, "peak": 0, "error": null}));
    }
}
