//! The LiveKit Rust SDK behind [`crate::publisher::Room`]: publish-only (auto-subscribe off), one
//! video source per camera and screen (simulcast, the bitrates agent/live_publisher.py uses), and a
//! 48 kHz mono audio source fed 10 ms frames.

use futures_util::future::BoxFuture;
use std::borrow::Cow;
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use livekit::options::{TrackPublishOptions, VideoEncoding};
use livekit::prelude::{LocalAudioTrack, LocalTrack, LocalVideoTrack, RoomEvent, RoomOptions, TrackSid, TrackSource};
use livekit::webrtc::audio_frame::AudioFrame;
use livekit::webrtc::audio_source::native::NativeAudioSource;
use livekit::webrtc::audio_source::{AudioSourceOptions, RtcAudioSource};
use livekit::webrtc::video_frame::{I420Buffer, VideoFrame as RtcVideoFrame, VideoRotation};
use livekit::webrtc::video_source::native::NativeVideoSource;
use livekit::webrtc::video_source::{RtcVideoSource, VideoResolution};

use crate::frame::{AudioChunk, VideoFrame, AUDIO_CHUNK, AUDIO_RATE};
use crate::grant::Source;
use crate::publisher::{Connector, MediaError, MediaPeers, Room};

/// Top simulcast layer per video source (#94): bitrate, frame rate, nominal size.
fn encoding(source: Source) -> (u64, f64, u32, u32) {
    match source {
        Source::Screen => (900_000, 5.0, 1280, 720),
        _ => (700_000, 15.0, 640, 480),
    }
}

pub struct LiveKitConnector;

impl Connector for LiveKitConnector {
    fn connect(&self, url: String, token: String) -> BoxFuture<'static, Result<Box<dyn Room>, MediaError>> {
        Box::pin(async move {
            let mut options = RoomOptions::default();
            // The laptop never receives anyone's media.
            options.auto_subscribe = false;
            options.adaptive_stream = false;
            options.dynacast = true;
            let (room, mut events) = livekit::Room::connect(&url, &token, options).await.map_err(|e| MediaError::Room(e.to_string()))?;
            let up = Arc::new(AtomicBool::new(true));
            let flag = up.clone();
            tokio::spawn(async move {
                while let Some(event) = events.recv().await {
                    if matches!(event, RoomEvent::Disconnected { .. }) {
                        break;
                    }
                }
                flag.store(false, Ordering::SeqCst);
            });
            Ok(Box::new(LiveKitRoom { room, up, video: HashMap::new(), audio: None }) as Box<dyn Room>)
        })
    }
}

struct LiveKitRoom {
    room: livekit::Room,
    up: Arc<AtomicBool>,
    video: HashMap<Source, (NativeVideoSource, TrackSid)>,
    audio: Option<(NativeAudioSource, TrackSid)>,
}

fn now_us() -> i64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_micros() as i64).unwrap_or(0)
}

impl Room for LiveKitRoom {
    fn connected(&self) -> bool {
        self.up.load(Ordering::SeqCst) && self.room.connection_state() != livekit::ConnectionState::Disconnected
    }

    /// From WebRTC stats: every remote ICE candidate address, and the TURN server of each local
    /// relay candidate (what the network lock must allow for the media to keep flowing).
    fn peers(&self) -> BoxFuture<'_, MediaPeers> {
        Box::pin(async move {
            use livekit::webrtc::stats::{IceCandidateType, RtcStats};
            let mut peers = MediaPeers::default();
            let Ok(stats) = self.room.get_stats().await else { return peers };
            for stat in stats.publisher_stats.iter().chain(stats.subscriber_stats.iter()) {
                match stat {
                    RtcStats::RemoteCandidate(c) => {
                        let address = &c.remote_candidate.address;
                        if !address.is_empty() && !peers.addresses.contains(address) {
                            peers.addresses.push(address.clone());
                        }
                    }
                    RtcStats::LocalCandidate(c) if c.local_candidate.candidate_type == Some(IceCandidateType::Relay) => {
                        let url = &c.local_candidate.url;
                        if !url.is_empty() && !peers.turn.contains(url) {
                            peers.turn.push(url.clone());
                        }
                    }
                    _ => {}
                }
            }
            peers.addresses.sort();
            peers.turn.sort();
            peers
        })
    }

    fn publish(&mut self, source: Source) -> BoxFuture<'_, Result<(), MediaError>> {
        Box::pin(async move {
            let participant = self.room.local_participant();
            let error = |e: livekit::RoomError| MediaError::Room(e.to_string());
            match source {
                Source::Microphone => {
                    let audio = NativeAudioSource::new(AudioSourceOptions::default(), AUDIO_RATE, 1, 100);
                    let track = LocalAudioTrack::create_audio_track("microphone", RtcAudioSource::Native(audio.clone()));
                    let mut options = TrackPublishOptions::default();
                    options.source = TrackSource::Microphone;
                    let publication = participant.publish_track(LocalTrack::Audio(track), options).await.map_err(error)?;
                    self.audio = Some((audio, publication.sid()));
                }
                Source::Camera | Source::Screen => {
                    let (bitrate, fps, width, height) = encoding(source);
                    let video = NativeVideoSource::new(VideoResolution { width, height }, source == Source::Screen);
                    let name = if source == Source::Screen { "screen" } else { "camera" };
                    let track = LocalVideoTrack::create_video_track(name, RtcVideoSource::Native(video.clone()));
                    let mut options = TrackPublishOptions::default();
                    options.source = if source == Source::Screen { TrackSource::Screenshare } else { TrackSource::Camera };
                    options.simulcast = true;
                    options.video_encoding = Some(VideoEncoding { max_bitrate: bitrate, max_framerate: fps });
                    let publication = participant.publish_track(LocalTrack::Video(track), options).await.map_err(error)?;
                    self.video.insert(source, (video, publication.sid()));
                }
            }
            Ok(())
        })
    }

    fn unpublish(&mut self, source: Source) -> BoxFuture<'_, Result<(), MediaError>> {
        Box::pin(async move {
            let sid = match source {
                Source::Microphone => self.audio.take().map(|(_, sid)| sid),
                _ => self.video.remove(&source).map(|(_, sid)| sid),
            };
            // If the server cannot be told, the caller drops the whole connection (as the Python agent does).
            let sid = sid.ok_or_else(|| MediaError::Room(format!("cannot unpublish {}", source.track())))?;
            self.room.local_participant().unpublish_track(&sid).await.map_err(|e| MediaError::Room(e.to_string()))?;
            Ok(())
        })
    }

    fn push_video(&mut self, source: Source, frame: &VideoFrame) -> Result<(), MediaError> {
        let (video, _) = self.video.get(&source).ok_or_else(|| MediaError::Room("not published".into()))?;
        let mut buffer = I420Buffer::new(frame.width, frame.height);
        let (sy, su, sv) = buffer.strides();
        let (y, u, v) = buffer.data_mut();
        let (w, h) = (frame.width as usize, frame.height as usize);
        for row in 0..h {
            y[row * sy as usize..row * sy as usize + w].copy_from_slice(&frame.y[row * w..(row + 1) * w]);
        }
        for row in 0..h / 2 {
            u[row * su as usize..row * su as usize + w / 2].copy_from_slice(&frame.u[row * (w / 2)..(row + 1) * (w / 2)]);
            v[row * sv as usize..row * sv as usize + w / 2].copy_from_slice(&frame.v[row * (w / 2)..(row + 1) * (w / 2)]);
        }
        let mut rtc = RtcVideoFrame::new(VideoRotation::VideoRotation0, buffer);
        rtc.timestamp_us = now_us();
        video.capture_frame(&rtc);
        Ok(())
    }

    fn push_audio(&mut self, chunk: &AudioChunk) -> BoxFuture<'_, Result<(), MediaError>> {
        let samples = chunk.samples.clone();
        Box::pin(async move {
            let Some((audio, _)) = &self.audio else { return Err(MediaError::Room("not published".into())) };
            for frame in samples.chunks_exact(AUDIO_CHUNK) {
                let frame = AudioFrame { data: Cow::Borrowed(frame), sample_rate: AUDIO_RATE, num_channels: 1, samples_per_channel: AUDIO_CHUNK as u32 };
                audio.capture_frame(&frame).await.map_err(|e| MediaError::Room(e.to_string()))?;
            }
            Ok(())
        })
    }

    fn disconnect(&mut self) -> BoxFuture<'_, ()> {
        Box::pin(async move {
            self.video.clear();
            self.audio = None;
            let _ = tokio::time::timeout(std::time::Duration::from_secs(5), self.room.close()).await;
            self.up.store(false, Ordering::SeqCst);
        })
    }
}
