//! Publish synthetic webcam, screen and microphone media through the real publisher and the real
//! LiveKit SDK (the media test in desktop/e2e/livekit-media.mjs drives it).
//!
//!   PP_API=http://127.0.0.1:PORT PP_SESSION=… PP_DEVICE=… PP_REFRESH=… lk_publish
//!
//! It asks the control plane's desktop media-token route exactly as the app does. stdin lines:
//! `pause` (leave the active state: unpublish and disconnect), `resume`, `stop`. stdout: one JSON
//! line per journal report and per second of health.

use futures_util::future::BoxFuture;
use pp_media::frame::{AudioChunk, VideoFrame, AUDIO_CHUNK, AUDIO_RATE};
use pp_media::{Config, Health, Host, Publisher, Source, Stop};
use serde_json::{json, Value};
use std::collections::BTreeSet;
use std::io::BufRead;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

struct Synthetic {
    api: String,
    session: String,
    device: String,
    refresh: String,
    active: Arc<AtomicBool>,
    started: Instant,
    audio_sent: Mutex<u64>,
}

impl Host for Synthetic {
    fn token(&self) -> BoxFuture<'static, Result<Value, u16>> {
        let url = format!("{}/api/v1/desktop/{}/media/token", self.api, self.session);
        let (device, refresh) = (self.device.clone(), self.refresh.clone());
        Box::pin(async move {
            let response = reqwest::Client::new().post(url).header("authorization", format!("Bearer {refresh}")).header("x-device-credential-id", device)
                .send().await.map_err(|_| 0u16)?;
            let status = response.status().as_u16();
            if status != 200 {
                return Err(status);
            }
            response.json::<Value>().await.map_err(|_| 0u16)
        })
    }
    fn should_publish(&self) -> bool {
        self.active.load(Ordering::SeqCst)
    }
    fn allowed(&self) -> BTreeSet<Source> {
        Source::ALL.into_iter().collect()
    }
    fn camera_frame(&self) -> Option<VideoFrame> {
        let t = self.started.elapsed().as_millis() as u32 / 40;
        let (w, h) = (640u32, 480u32);
        let mut px = Vec::with_capacity((w * h * 3) as usize);
        for y in 0..h {
            for x in 0..w {
                let bar = (x + t * 4) % w < 24;
                let colour = if bar { [240, 240, 240] } else { [(x / 3) as u8, (y / 2) as u8, 120] };
                px.extend_from_slice(&colour);
            }
        }
        VideoFrame::from_packed(w, h, 3, &px)
    }
    fn screen_frame(&self) -> Option<VideoFrame> {
        let (w, h) = (2560u32, 1440u32);
        let shade = (self.started.elapsed().as_secs() % 200) as u8;
        let px: Vec<u8> = (0..w * h).flat_map(|i| [200, shade, ((i % w) / 10) as u8, 255]).collect();
        let (fw, fh, fitted) = pp_media::frame::fit(w, h, 4, &px, 1280, 720);
        VideoFrame::from_packed(fw, fh, 4, &fitted)
    }
    fn microphone(&self) -> Option<AudioChunk> {
        // A 440 Hz tone, produced in real time.
        let due = (self.started.elapsed().as_secs_f64() * AUDIO_RATE as f64) as u64;
        let mut sent = self.audio_sent.lock().unwrap();
        let count = (due.saturating_sub(*sent) as usize) / AUDIO_CHUNK * AUDIO_CHUNK;
        if count == 0 {
            return None;
        }
        let samples = (0..count as u64).map(|i| ((((*sent + i) as f64) / AUDIO_RATE as f64 * 440.0 * std::f64::consts::TAU).sin() * 3000.0) as i16).collect();
        *sent += count as u64;
        Some(AudioChunk { samples })
    }
    fn report(&self, event_type: &str, payload: Value) {
        println!("{}", json!({"report": event_type, "payload": payload}));
    }
}

fn health(h: &Health) -> Value {
    json!({"health": {"state": h.state, "published": h.published.iter().map(|s| s.track()).collect::<Vec<_>>(),
        "frames": h.frames.iter().map(|(s, n)| (s.track().to_owned(), json!(n))).collect::<serde_json::Map<_, _>>(), "failures": h.failures, "sessions": h.sessions}})
}

#[tokio::main]
async fn main() {
    let env = |name: &str| std::env::var(name).unwrap_or_else(|_| panic!("{name} is required"));
    let active = Arc::new(AtomicBool::new(true));
    let host = Synthetic { api: env("PP_API"), session: env("PP_SESSION"), device: env("PP_DEVICE"), refresh: env("PP_REFRESH"), active: active.clone(), started: Instant::now(), audio_sent: Mutex::new(0) };
    let cfg = Config { development: true, ..Config::default() };
    let mut publisher = Publisher::new(cfg, Arc::new(host), Arc::new(pp_media::livekit_room::LiveKitConnector));
    let state = publisher.health.clone();
    let stop = Stop::default();
    let control = stop.clone();
    std::thread::spawn(move || {
        for line in std::io::stdin().lock().lines() {
            match line.as_deref().map(str::trim) {
                Ok("pause") => active.store(false, Ordering::SeqCst),
                Ok("resume") => active.store(true, Ordering::SeqCst),
                Ok("stop") | Err(_) => break,
                _ => {}
            }
        }
        control.stop();
    });
    let printer = tokio::spawn(async move {
        loop {
            tokio::time::sleep(Duration::from_secs(1)).await;
            println!("{}", health(&state.lock().unwrap()));
        }
    });
    publisher.run(stop).await;
    printer.abort();
    println!("{}", json!({"stopped": true}));
}
