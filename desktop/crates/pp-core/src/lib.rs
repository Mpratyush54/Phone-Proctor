//! Phone-Proctor candidate desktop core.
//!
//! Everything here is GUI-free and unit-tested: the Tauri shell (`src-tauri`) supplies the
//! platform pieces (windows, camera, screen) through [`platform::Platform`].
//!
//! The server is the authority. This crate keeps a durable, HMAC-protected local journal so the
//! server can be told everything that happened, in order, even across crashes and outages; it never
//! decides on its own that an exam may continue.

pub use rustls;

pub mod api;
pub mod audit;
pub mod canonical;
pub mod clock;
pub mod config;
pub mod consent;
pub mod credentials;
pub mod gateway;
pub mod integrity;
pub mod journal;
pub mod keystore;
pub mod lifecycle;
pub mod pairing;
pub mod platform;
pub mod prechecks;
pub mod protocol;
pub mod signin;
pub mod terminal;
pub mod tls;
pub mod workspace;
