//! Live media for the candidate desktop app (docs/Software_Design_Document.md: devices stream raw
//! media to the SFU; all judgement is server-side).
//!
//! - [`publisher`]: when to publish what, reconnects and health (port of agent/live_publisher.py),
//!   behind the [`publisher::Room`] trait so it is tested without a media server;
//! - [`frame`]: I420 frames and screen downscaling;
//! - [`grant`]: the publish-only token from the control plane;
//! - `livekit_room` (feature `livekit`): the LiveKit Rust SDK behind that trait;
//! - `microphone` (feature `microphone`): 48 kHz mono capture.
//!
//! Capture and publishing run in Rust only: the exam webview has no camera, microphone, screen or
//! network access at all.

pub mod frame;
pub mod grant;
pub mod publisher;

#[cfg(feature = "livekit")]
pub mod livekit_room;
#[cfg(feature = "microphone")]
pub mod microphone;

pub use frame::{AudioChunk, VideoFrame};
pub use grant::{parse_grant, Grant, Source};
pub use publisher::{Config, Connector, Health, Host, MediaError, MediaPeers, Publisher, Room, Stop};
