//! Exam network lock (docs/desktop-app/network-lock-spec.md).
//!
//! While the exam runs, a privileged service blocks every connection on the laptop except the exam
//! server, the LiveKit media server (and TURN), DNS to the system resolvers, loopback and DHCP.
//! The unprivileged app asks it to engage and release over an authenticated local channel and
//! heartbeats; if the app dies, hangs or the exam ends the rules are removed. Tampering is
//! detected and reported as facts; the server decides.
//!
//! - Windows: WFP filters in a dynamic session (Windows removes them if the service dies).
//! - Linux: an nftables table.
//! - macOS: a pf anchor under `com.apple/`.

pub mod client;
pub mod endpoints;
pub mod server;
pub mod hotspot;
pub mod ipc;
pub mod lease;
pub mod observe;
pub mod platform;
pub mod report;
pub mod resolve;
pub mod rules;
pub mod service;
