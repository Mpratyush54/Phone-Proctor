//! Publisher behaviour (agent/live_publisher.py is the reference), driven through fakes with tokio's
//! paused clock: what gets published when, what is journaled, and how it recovers.

use super::*;
use std::collections::VecDeque;
use std::sync::atomic::AtomicU32;

#[derive(Default)]
struct RoomLog {
    published: Vec<Source>,
    unpublished: Vec<Source>,
    video: BTreeMap<Source, u32>,
    audio: u32,
    disconnects: u32,
}

struct FakeRoom {
    log: Arc<Mutex<RoomLog>>,
    up: Arc<AtomicBool>,
    refuse: Vec<Source>,
    peers: Arc<Mutex<MediaPeers>>,
}

impl Room for FakeRoom {
    fn connected(&self) -> bool {
        self.up.load(Ordering::SeqCst)
    }
    fn publish(&mut self, source: Source) -> BoxFuture<'_, Result<(), MediaError>> {
        Box::pin(async move {
            if self.refuse.contains(&source) {
                return Err(MediaError::Room("refused".into()));
            }
            self.log.lock().unwrap().published.push(source);
            Ok(())
        })
    }
    fn unpublish(&mut self, source: Source) -> BoxFuture<'_, Result<(), MediaError>> {
        Box::pin(async move {
            self.log.lock().unwrap().unpublished.push(source);
            Ok(())
        })
    }
    fn push_video(&mut self, source: Source, frame: &VideoFrame) -> Result<(), MediaError> {
        assert_eq!((frame.width, frame.height), (4, 2));
        *self.log.lock().unwrap().video.entry(source).or_default() += 1;
        Ok(())
    }
    fn push_audio(&mut self, _chunk: &AudioChunk) -> BoxFuture<'_, Result<(), MediaError>> {
        Box::pin(async move {
            self.log.lock().unwrap().audio += 1;
            Ok(())
        })
    }
    fn disconnect(&mut self) -> BoxFuture<'_, ()> {
        Box::pin(async move {
            self.log.lock().unwrap().disconnects += 1;
        })
    }
    fn peers(&self) -> BoxFuture<'_, MediaPeers> {
        let peers = self.peers.lock().unwrap().clone();
        Box::pin(async move { peers })
    }
}

#[derive(Default)]
struct FakeConnector {
    log: Arc<Mutex<RoomLog>>,
    /// The `up` flag of each room handed out (a test drops one to simulate a lost connection).
    rooms: Mutex<Vec<Arc<AtomicBool>>>,
    fail_next: AtomicU32,
    refuse: Vec<Source>,
    connects: AtomicU32,
    /// What the rooms report as their ICE peers.
    peers: Arc<Mutex<MediaPeers>>,
    /// How many endpoint reports the host had received when each connect happened.
    endpoints_at_connect: Mutex<Vec<usize>>,
    host_endpoints: Mutex<Option<Arc<Mutex<Vec<(String, MediaPeers)>>>>>,
}

impl Connector for FakeConnector {
    fn connect(&self, url: String, token: String) -> BoxFuture<'static, Result<Box<dyn Room>, MediaError>> {
        assert_eq!((url.as_str(), token.as_str()), ("ws://127.0.0.1:7880", "tok"));
        self.connects.fetch_add(1, Ordering::SeqCst);
        let seen = self.host_endpoints.lock().unwrap().as_ref().map(|e| e.lock().unwrap().len()).unwrap_or(0);
        self.endpoints_at_connect.lock().unwrap().push(seen);
        if self.fail_next.load(Ordering::SeqCst) > 0 {
            self.fail_next.fetch_sub(1, Ordering::SeqCst);
            return Box::pin(async { Err(MediaError::Room("unreachable".into())) });
        }
        let up = Arc::new(AtomicBool::new(true));
        self.rooms.lock().unwrap().push(up.clone());
        let room = FakeRoom { log: self.log.clone(), up, refuse: self.refuse.clone(), peers: self.peers.clone() };
        Box::pin(async move { Ok(Box::new(room) as Box<dyn Room>) })
    }
}

struct FakeHost {
    active: AtomicBool,
    allowed: Mutex<BTreeSet<Source>>,
    grant_sources: Mutex<Vec<&'static str>>,
    tokens: Mutex<VecDeque<Result<(), u16>>>,
    token_calls: AtomicU32,
    camera: AtomicBool,
    microphone: AtomicBool,
    mic_stops: AtomicU32,
    reports: Mutex<Vec<(String, Value)>>,
    endpoints: Arc<Mutex<Vec<(String, MediaPeers)>>>,
}

impl Default for FakeHost {
    fn default() -> Self {
        FakeHost {
            active: AtomicBool::new(true),
            allowed: Mutex::new([Source::Camera, Source::Screen].into_iter().collect()),
            grant_sources: Mutex::new(vec!["camera", "screen_share", "microphone"]),
            tokens: Mutex::new(VecDeque::new()),
            token_calls: AtomicU32::new(0),
            camera: AtomicBool::new(true),
            microphone: AtomicBool::new(true),
            mic_stops: AtomicU32::new(0),
            reports: Mutex::new(vec![]),
            endpoints: Arc::default(),
        }
    }
}

impl Host for FakeHost {
    fn token(&self) -> BoxFuture<'static, Result<Value, u16>> {
        self.token_calls.fetch_add(1, Ordering::SeqCst);
        let next = self.tokens.lock().unwrap().pop_front().unwrap_or(Ok(()));
        let sources = self.grant_sources.lock().unwrap().clone();
        Box::pin(async move { next.map(|_| json!({"url": "ws://127.0.0.1:7880", "token": "tok", "sources": sources})) })
    }
    fn should_publish(&self) -> bool {
        self.active.load(Ordering::SeqCst)
    }
    fn allowed(&self) -> BTreeSet<Source> {
        self.allowed.lock().unwrap().clone()
    }
    fn camera_frame(&self) -> Option<VideoFrame> {
        self.camera.load(Ordering::SeqCst).then(|| VideoFrame::from_packed(4, 2, 3, &[9; 24]).unwrap())
    }
    fn screen_frame(&self) -> Option<VideoFrame> {
        VideoFrame::from_packed(4, 2, 4, &[9; 32])
    }
    fn microphone(&self) -> Option<AudioChunk> {
        self.microphone.load(Ordering::SeqCst).then(|| AudioChunk { samples: vec![0; 480] })
    }
    fn microphone_stop(&self) {
        self.mic_stops.fetch_add(1, Ordering::SeqCst);
    }
    fn report(&self, event_type: &str, payload: Value) {
        self.reports.lock().unwrap().push((event_type.into(), payload));
    }
    fn media_endpoints(&self, url: &str, peers: &MediaPeers) {
        self.endpoints.lock().unwrap().push((url.into(), peers.clone()));
    }
}

impl FakeHost {
    fn reports(&self, event_type: &str) -> Vec<Value> {
        self.reports.lock().unwrap().iter().filter(|(t, _)| t == event_type).map(|(_, p)| p.clone()).collect()
    }
    fn unavailable(&self) -> Vec<(String, String)> {
        self.reports("OBSERVATION_UNAVAILABLE").iter().map(|p| (p["capability"].as_str().unwrap().into(), p["reason"].as_str().unwrap().into())).collect()
    }
}

struct Rig {
    host: Arc<FakeHost>,
    connector: Arc<FakeConnector>,
    health: Arc<Mutex<Health>>,
    stop: Stop,
    task: tokio::task::JoinHandle<()>,
}

fn rig(host: FakeHost, connector: FakeConnector) -> Rig {
    *connector.host_endpoints.lock().unwrap() = Some(host.endpoints.clone());
    let host = Arc::new(host);
    let connector = Arc::new(connector);
    let cfg = Config { camera_fps: 8.0, screen_fps: 1.0, development: true, offload: false, backoff_cap_s: 4.0, ..Config::default() };
    let mut publisher = Publisher::new(cfg, host.clone(), connector.clone());
    let health = publisher.health.clone();
    let stop = Stop::default();
    let s = stop.clone();
    let task = tokio::spawn(async move { publisher.run(s).await });
    Rig { host, connector, health, stop, task }
}

async fn advance(seconds: f64) {
    // Step in small slices so every loop iteration gets to run.
    let steps = (seconds * 100.0).round() as u64;
    for _ in 0..steps {
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}

impl Rig {
    async fn finish(self) {
        self.stop.stop();
        tokio::time::timeout(Duration::from_secs(5), self.task).await.expect("the publisher stops").unwrap();
    }
    fn log(&self) -> std::sync::MutexGuard<'_, RoomLog> {
        self.connector.log.lock().unwrap()
    }
}

#[tokio::test(start_paused = true)]
async fn publishes_what_is_both_granted_and_allowed_at_its_frame_rate() {
    let rig = rig(FakeHost::default(), FakeConnector::default());
    advance(10.0).await;
    assert_eq!(rig.log().published, vec![Source::Camera, Source::Screen], "the microphone is granted but not allowed");
    let camera = rig.log().video[&Source::Camera];
    let screen = rig.log().video[&Source::Screen];
    assert!((70..=82).contains(&camera), "camera ~8 fps over 10 s: {camera}");
    assert!((9..=11).contains(&screen), "screen ~1 fps over 10 s: {screen}");
    let health = rig.health.lock().unwrap().clone();
    assert_eq!((health.state, health.published.clone(), health.sessions), ("publishing", vec![Source::Camera, Source::Screen], 1));
    assert_eq!(rig.host.reports("MEDIA_PUBLISHING").last().unwrap()["sources"], json!(["camera", "screen"]));
    assert!(rig.host.unavailable().is_empty());
    rig.finish().await;
}

#[tokio::test(start_paused = true)]
async fn nothing_is_requested_or_published_while_the_exam_is_not_active() {
    let host = FakeHost::default();
    host.active.store(false, Ordering::SeqCst);
    let rig = rig(host, FakeConnector::default());
    advance(5.0).await;
    assert_eq!(rig.host.token_calls.load(Ordering::SeqCst), 0);
    assert_eq!(rig.connector.connects.load(Ordering::SeqCst), 0);
    assert_eq!(rig.health.lock().unwrap().state, "idle");
    rig.finish().await;
}

#[tokio::test(start_paused = true)]
async fn leaving_the_active_state_disconnects_and_unpublishes_everything() {
    let rig = rig(FakeHost::default(), FakeConnector::default());
    advance(2.0).await;
    rig.host.active.store(false, Ordering::SeqCst);
    advance(1.0).await;
    let frames = rig.log().video.values().sum::<u32>();
    assert_eq!(rig.log().disconnects, 1);
    assert!(rig.health.lock().unwrap().published.is_empty());
    assert_eq!(rig.host.reports("MEDIA_PUBLISHING").last().unwrap()["sources"], json!([]));
    advance(3.0).await;
    assert_eq!(rig.log().video.values().sum::<u32>(), frames, "no frames after a pause");
    rig.host.active.store(true, Ordering::SeqCst);
    advance(2.0).await;
    assert_eq!(rig.connector.connects.load(Ordering::SeqCst), 2, "resumes with a fresh token and room");
    rig.finish().await;
}

#[tokio::test(start_paused = true)]
async fn a_withdrawn_consent_unpublishes_that_source_at_once() {
    let rig = rig(FakeHost::default(), FakeConnector::default());
    advance(2.0).await;
    rig.host.allowed.lock().unwrap().remove(&Source::Screen);
    advance(0.2).await;
    assert_eq!(rig.log().unpublished, vec![Source::Screen]);
    let screen = rig.log().video[&Source::Screen];
    let camera = rig.log().video[&Source::Camera];
    advance(3.0).await;
    assert_eq!(rig.log().video[&Source::Screen], screen);
    assert!(rig.log().video[&Source::Camera] > camera, "the camera goes on");
    assert_eq!(rig.log().disconnects, 0);
    rig.finish().await;
}

#[tokio::test(start_paused = true)]
async fn a_source_the_grant_leaves_out_is_never_published() {
    let host = FakeHost::default();
    *host.grant_sources.lock().unwrap() = vec!["screen_share"];
    let rig = rig(host, FakeConnector::default());
    advance(3.0).await;
    assert_eq!(rig.log().published, vec![Source::Screen]);
    rig.finish().await;
}

#[tokio::test(start_paused = true)]
async fn a_revoked_token_is_journaled_once_per_source_and_retried_with_backoff() {
    let host = FakeHost::default();
    host.tokens.lock().unwrap().extend([Err(403), Err(403), Err(403)]);
    let rig = rig(host, FakeConnector::default());
    advance(30.0).await;
    assert_eq!(rig.host.unavailable(), vec![("camera".into(), "credential_revoked".into()), ("screen".into(), "credential_revoked".into())], "once per outage, not per retry");
    let calls = rig.host.token_calls.load(Ordering::SeqCst);
    assert!(calls >= 4, "retried until a token came: {calls}");
    assert!(calls < 30, "backoff, not a busy loop: {calls}");
    assert_eq!(rig.health.lock().unwrap().state, "publishing", "recovered");
    rig.finish().await;
}

#[tokio::test(start_paused = true)]
async fn a_policy_refusal_is_token_refused() {
    let host = FakeHost::default();
    host.tokens.lock().unwrap().push_back(Err(409));
    let rig = rig(host, FakeConnector::default());
    advance(1.0).await;
    assert_eq!(rig.host.unavailable()[0].1, "token_refused");
    rig.finish().await;
}

#[tokio::test(start_paused = true)]
async fn a_lost_media_connection_reconnects_and_a_later_outage_is_reported_again() {
    let rig = rig(FakeHost::default(), FakeConnector::default());
    advance(15.0).await;
    rig.connector.rooms.lock().unwrap()[0].store(false, Ordering::SeqCst);
    advance(10.0).await;
    assert_eq!(rig.host.unavailable(), vec![("camera".into(), "media_unavailable".into()), ("screen".into(), "media_unavailable".into())]);
    assert_eq!(rig.connector.connects.load(Ordering::SeqCst), 2);
    assert_eq!(rig.health.lock().unwrap().state, "publishing");
    // Frames flowed again: the next outage is a new one.
    rig.connector.rooms.lock().unwrap()[1].store(false, Ordering::SeqCst);
    advance(10.0).await;
    assert_eq!(rig.host.unavailable().len(), 4);
    rig.finish().await;
}

#[tokio::test(start_paused = true)]
async fn a_server_that_drops_every_session_at_once_keeps_the_backoff_growing() {
    // #149: connecting is not enough to count as healthy.
    let rig = rig(FakeHost::default(), FakeConnector::default());
    let dropper = {
        let connector = rig.connector.clone();
        tokio::spawn(async move {
            loop {
                for up in connector.rooms.lock().unwrap().iter() {
                    up.store(false, Ordering::SeqCst);
                }
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
    };
    advance(20.0).await;
    let failures = rig.health.lock().unwrap().failures;
    assert!(failures >= 3, "failures keep counting: {failures}");
    let connects = rig.connector.connects.load(Ordering::SeqCst);
    assert!(connects < 40, "not a reconnect every second: {connects}");
    dropper.abort();
    rig.finish().await;
}

#[tokio::test(start_paused = true)]
async fn a_long_healthy_session_starts_the_backoff_over() {
    let connector = FakeConnector { fail_next: AtomicU32::new(3), ..FakeConnector::default() };
    let rig = rig(FakeHost::default(), connector);
    advance(30.0).await;
    assert_eq!(rig.health.lock().unwrap().state, "publishing");
    advance(15.0).await;
    assert_eq!(rig.health.lock().unwrap().failures, 0, "media flowed for over 10 s");
    rig.finish().await;
}

#[tokio::test(start_paused = true)]
async fn a_camera_that_stops_sending_is_reported_after_twelve_missed_frames() {
    let rig = rig(FakeHost::default(), FakeConnector::default());
    advance(1.0).await;
    rig.host.camera.store(false, Ordering::SeqCst);
    advance(1.0).await;
    assert!(rig.host.unavailable().is_empty(), "8 missed frames are not yet an outage");
    advance(1.0).await;
    assert_eq!(rig.host.unavailable(), vec![("camera".into(), "no_frames".into())]);
    advance(3.0).await;
    assert_eq!(rig.host.unavailable().len(), 1, "reported once");
    rig.host.camera.store(true, Ordering::SeqCst);
    advance(1.0).await;
    rig.host.camera.store(false, Ordering::SeqCst);
    advance(3.0).await;
    assert_eq!(rig.host.unavailable().len(), 2, "a new outage after frames came back");
    rig.finish().await;
}

#[tokio::test(start_paused = true)]
async fn the_microphone_publishes_only_when_allowed_and_silence_is_reported() {
    let host = FakeHost::default();
    host.allowed.lock().unwrap().insert(Source::Microphone);
    let rig = rig(host, FakeConnector::default());
    advance(2.0).await;
    assert_eq!(rig.log().published, vec![Source::Camera, Source::Screen, Source::Microphone]);
    assert!(rig.log().audio > 50, "audio chunks flow");
    rig.host.microphone.store(false, Ordering::SeqCst);
    advance(4.0).await;
    assert!(rig.host.unavailable().is_empty());
    advance(2.0).await;
    assert_eq!(rig.host.unavailable(), vec![("microphone".into(), "no_audio".into())]);
    rig.host.allowed.lock().unwrap().remove(&Source::Microphone);
    advance(0.5).await;
    assert_eq!(rig.log().unpublished, vec![Source::Microphone]);
    assert_eq!(rig.host.mic_stops.load(Ordering::SeqCst), 1, "the device is closed when the source is withdrawn");
    rig.finish().await;
}

#[tokio::test(start_paused = true)]
async fn a_track_the_server_refuses_is_reported_and_the_others_still_publish() {
    let connector = FakeConnector { refuse: vec![Source::Screen], ..FakeConnector::default() };
    let rig = rig(FakeHost::default(), connector);
    advance(2.0).await;
    assert_eq!(rig.log().published, vec![Source::Camera]);
    assert_eq!(rig.host.unavailable(), vec![("screen".into(), "publish_failed".into())]);
    assert!(rig.log().video[&Source::Camera] > 10);
    rig.finish().await;
}

#[test]
fn backoff_is_bounded_full_jitter() {
    let mut rng = rand::rngs::StdRng::seed_from_u64(7);
    for failures in 1..40 {
        let d = reconnect_delay(failures, 1.0, 30.0, &mut rng);
        assert!((0.0..=30.0f64.min(2f64.powi(failures as i32 - 1))).contains(&d));
    }
}

#[tokio::test(start_paused = true)]
async fn the_media_endpoints_reach_the_network_lock_before_connecting_and_as_they_change() {
    // The network lock must allow the LiveKit server before the room connects, then the ICE and
    // TURN addresses the connection actually uses (LiveKit Cloud media servers are not the URL host).
    let connector = FakeConnector::default();
    let peers = connector.peers.clone();
    let rig = rig(FakeHost::default(), connector);
    advance(1.0).await;
    assert_eq!(*rig.connector.endpoints_at_connect.lock().unwrap(), vec![1], "the URL was reported before the connect");
    assert_eq!(rig.host.endpoints.lock().unwrap()[0], ("ws://127.0.0.1:7880".to_string(), MediaPeers::default()));
    *peers.lock().unwrap() = MediaPeers { addresses: vec!["13.234.1.2".into()], turn: vec!["turn:t.example:3478".into()] };
    advance(12.0).await;
    let calls = rig.host.endpoints.lock().unwrap().clone();
    assert_eq!(calls.len(), 2, "reported once more, when the peers changed: {calls:?}");
    assert_eq!(calls[1].1.addresses, vec!["13.234.1.2".to_string()]);
    assert_eq!(calls[1].1.turn, vec!["turn:t.example:3478".to_string()]);
    rig.finish().await;
}
