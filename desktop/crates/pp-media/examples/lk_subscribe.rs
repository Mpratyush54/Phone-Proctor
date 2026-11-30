//! A staff viewer for the media test: joins the exam room with a subscribe-only staff token from the
//! control plane and counts the frames it receives per source.
//!
//!   lk_subscribe <ws url> <token> <seconds>
//!
//! stdout: one JSON line per second, {"camera": n, "screen": n, "microphone": n, "identities": [...],
//! "simulcast": {...}}, the last one when it leaves.

use futures_util::StreamExt;
use livekit::prelude::{RemoteTrack, RoomEvent, RoomOptions, TrackSource};
use livekit::webrtc::audio_stream::native::NativeAudioStream;
use livekit::webrtc::video_stream::native::NativeVideoStream;
use serde_json::json;
use std::collections::{BTreeMap, BTreeSet};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

fn name(source: TrackSource) -> &'static str {
    match source {
        TrackSource::Camera => "camera",
        TrackSource::Screenshare => "screen",
        TrackSource::Microphone => "microphone",
        _ => "other",
    }
}

#[tokio::main]
async fn main() {
    let args: Vec<String> = std::env::args().collect();
    let (url, token, seconds) = (&args[1], &args[2], args.get(3).and_then(|s| s.parse::<u64>().ok()).unwrap_or(30));
    let mut options = RoomOptions::default();
    options.auto_subscribe = true;
    let (_room, mut events) = livekit::Room::connect(url, token, options).await.expect("viewer joins the room");
    let counts: Arc<Mutex<BTreeMap<&'static str, u64>>> = Arc::default();
    let identities: Arc<Mutex<BTreeSet<String>>> = Arc::default();
    let simulcast: Arc<Mutex<BTreeMap<&'static str, bool>>> = Arc::default();
    let (c, i, s) = (counts.clone(), identities.clone(), simulcast.clone());
    tokio::spawn(async move {
        while let Some(event) = events.recv().await {
            if let RoomEvent::TrackSubscribed { track, publication, participant } = event {
                i.lock().unwrap().insert(participant.identity().to_string());
                let source = name(publication.source());
                let counts = c.clone();
                match track {
                    RemoteTrack::Video(video) => {
                        s.lock().unwrap().insert(source, publication.simulcasted());
                        tokio::spawn(async move {
                            let mut stream = NativeVideoStream::new(video.rtc_track(), None);
                            while stream.next().await.is_some() {
                                *counts.lock().unwrap().entry(source).or_default() += 1;
                            }
                        });
                    }
                    RemoteTrack::Audio(audio) => {
                        tokio::spawn(async move {
                            let mut stream = NativeAudioStream::new(audio.rtc_track(), 48_000, 1, None);
                            while stream.next().await.is_some() {
                                *counts.lock().unwrap().entry(source).or_default() += 1;
                            }
                        });
                    }
                }
            }
        }
    });
    let end = Instant::now() + Duration::from_secs(seconds);
    while Instant::now() < end {
        tokio::time::sleep(Duration::from_secs(1)).await;
        println!("{}", json!({"counts": *counts.lock().unwrap(), "identities": *identities.lock().unwrap(), "simulcast": *simulcast.lock().unwrap()}));
    }
}
