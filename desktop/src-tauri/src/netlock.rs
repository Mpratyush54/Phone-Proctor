//! The exam network lock from the app's side (docs/desktop-app/network-lock-spec.md): asks the
//! privileged service to block other traffic while the exam runs, and journals what it observes
//! (NETWORK_LOCK) and, when the exam requires the phone's hotspot, the network facts
//! (NETWORK_STATUS). The server decides what any of it means.

use serde_json::{json, Value};
use std::sync::atomic::{AtomicU8, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use pp_core::api::Api;
use pp_core::clock;
use pp_core::config::Deployment;
use pp_core::lifecycle::State;
use pp_netlock::client::{self, Handle, Sink};
use pp_netlock::endpoints::AllowSpec;
use pp_netlock::hotspot::{self, StatusReporter, TrafficMeter};

use crate::controller::ExamSession;

const UNKNOWN: u8 = 0;
const AVAILABLE: u8 = 1;
const UNAVAILABLE: u8 = 2;

pub struct NetLock {
    handle: Handle,
    available: Arc<AtomicU8>,
}

impl NetLock {
    /// Whether the last report said the lock can be applied (None before the first report).
    pub fn available(&self) -> Option<bool> {
        match self.available.load(Ordering::SeqCst) {
            AVAILABLE => Some(true),
            UNAVAILABLE => Some(false),
            _ => None,
        }
    }

    /// The app is closing: lift the lock now (closing the connection would too).
    pub fn stop(&self) {
        self.handle.stop();
    }

    /// LiveKit endpoints learned after engaging (the media URL, ICE servers, media addresses).
    #[allow(dead_code)]
    pub fn add_media(&self, allow: AllowSpec) {
        self.handle.update(allow);
    }
}

/// Connect to the service and drive the lock from the exam's lifecycle until the session closes.
/// Called on the async runtime.
pub fn start(session: &Arc<ExamSession>, deployment: &Deployment, api: Api) -> NetLock {
    let available = Arc::new(AtomicU8::new(UNKNOWN));
    let journal = session.journal.clone();
    let development = deployment.development;
    let seen = available.clone();
    let report = Arc::new(move |mut payload: Value| {
        // A development run without the service says so; with the service it locks like any other.
        if development && payload["state"] == "unavailable" && payload["reason"] == "service_missing" {
            payload["reason"] = json!("development");
        }
        seen.store(if payload["available"] == true { AVAILABLE } else { UNAVAILABLE }, Ordering::SeqCst);
        if let Err(error) = journal.append("NETWORK_LOCK", payload, "high") {
            log::warn!("could not journal NETWORK_LOCK: {error}");
        }
    });
    let sink = Sink { report, now: Arc::new(clock::now_s) };
    let handle = client::spawn(pp_netlock::platform::connector(), sink);
    let driver = Driver { session: session.clone(), handle: handle.clone(), origin: deployment.origin(), gateway: deployment.gateway.clone(), api };
    tauri::async_runtime::spawn(driver.run());
    NetLock { handle, available }
}

struct Driver {
    session: Arc<ExamSession>,
    handle: Handle,
    origin: String,
    gateway: String,
    api: Api,
}

fn release_reason(desired: State) -> &'static str {
    match desired {
        State::Ended => "end",
        _ => "pause",
    }
}

impl Driver {
    async fn allow(&self) -> AllowSpec {
        let mut allow = AllowSpec { origins: vec![self.origin.clone()], gateway: Some(self.gateway.clone()), ..Default::default() };
        let livekit = self.session.agent_view().and_then(|v| v.server).map(|s| s["media_transport"] == "livekit").unwrap_or(false);
        if livekit {
            if let Ok(token) = self.api.media_token(&self.session.credential).await {
                allow.media = token["url"].as_str().map(String::from);
            }
        }
        allow
    }

    async fn run(self) {
        let mut engaged = false;
        let hotspot = Mutex::new((TrafficMeter::default(), StatusReporter::default()));
        let mut next_hotspot = tokio::time::Instant::now();
        let closed = || self.session.closed.load(Ordering::SeqCst);
        while !closed() {
            let desired = self.session.supervisor.lock().unwrap().desired;
            if desired == State::InExam && !engaged {
                let allow = self.allow().await;
                self.handle.engage(&self.session.credential.session_id, allow);
                engaged = true;
            } else if desired != State::InExam && engaged {
                self.handle.release(release_reason(desired));
                engaged = false;
            }
            let hotspot_required = self.session.agent_view().and_then(|v| v.server).map(|s| s["hotspot_required"] == true).unwrap_or(false);
            if hotspot_required && tokio::time::Instant::now() >= next_hotspot {
                next_hotspot = tokio::time::Instant::now() + Duration::from_secs_f64(hotspot::CHECK_S);
                let facts = match self.handle.network_status().await {
                    Some(facts) => facts,
                    None => local_facts().await,
                };
                let now = clock::now_s();
                let rx = facts["rx_bytes"].as_u64().unwrap_or(0);
                let tx = facts["tx_bytes"].as_u64().unwrap_or(0);
                let payload = {
                    let mut guard = hotspot.lock().unwrap();
                    let rates = guard.0.sample(now, rx, tx);
                    let (tx_kbps, rx_kbps) = rates.unwrap_or((0.0, 0.0));
                    let payload = json!({"wifi": facts["wifi"], "hotspot_peers": facts["hotspot_peers"], "traffic": {"tx_kbps": tx_kbps, "rx_kbps": rx_kbps}, "observed_at": now});
                    guard.1.due(&payload, now).then_some(payload)
                };
                if let Some(payload) = payload {
                    self.session.journal.append("NETWORK_STATUS", payload, "normal").ok();
                }
            }
            tokio::time::sleep(Duration::from_secs(1)).await;
        }
    }
}

/// Hotspot facts read by the app itself when the service is not there.
async fn local_facts() -> Value {
    tauri::async_runtime::spawn_blocking(|| {
        use pp_netlock::service::Probe;
        let facts = pp_netlock::platform::PlatformProbe.network_facts();
        json!({"wifi": facts.wifi, "hotspot_peers": hotspot::count_peers(&facts.wifi, &facts.neighbors), "rx_bytes": facts.rx_bytes, "tx_bytes": facts.tx_bytes})
    })
    .await
    .unwrap_or_else(|_| json!({"wifi": {"connected": false}, "hotspot_peers": 0}))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn release_reasons() {
        assert_eq!(release_reason(State::Ended), "end");
        assert_eq!(release_reason(State::Paused), "pause");
    }
}
