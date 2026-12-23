//! Client tests against the real server loop over in-memory streams.

use super::*;
use crate::ipc::{AuthPolicy, Peer};
use crate::observe::NetSnapshot;
use crate::resolve::Resolver;
use crate::server::Shared;
use crate::service::tests::FakeFw;
use crate::service::{Core, Integrity, Probe};
use std::net::IpAddr;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;

struct P;
impl Probe for P {
    fn dns_servers(&self) -> Vec<IpAddr> {
        vec![]
    }
    fn snapshot(&self) -> NetSnapshot {
        NetSnapshot::default()
    }
}
struct R;
impl Resolver for R {
    fn resolve(&self, _host: &str) -> Result<Vec<IpAddr>, String> {
        Ok(vec!["13.0.0.1".parse().unwrap()])
    }
}
fn app() -> PathBuf {
    PathBuf::from("/opt/pp/phone-proctor-exam")
}

struct Harness {
    fw: FakeFw,
    shared: Arc<Shared<FakeFw>>,
    /// The service the connector reaches (replace it to simulate a restart).
    current: Arc<Mutex<Arc<Shared<FakeFw>>>>,
    reports: Arc<Mutex<Vec<Value>>>,
    handle: Handle,
    /// Server-side connection tasks (abort them to simulate the service dying).
    tasks: Arc<Mutex<Vec<tokio::task::JoinHandle<()>>>>,
    up: Arc<AtomicBool>,
}

fn harness() -> Harness {
    let fw = FakeFw::default();
    let core = Core::new(fw.clone(), AuthPolicy { allowed: vec![app()], require_signed: false });
    let shared = Shared::new(core, Arc::new(P), Arc::new(R));
    let tasks: Arc<Mutex<Vec<tokio::task::JoinHandle<()>>>> = Arc::default();
    let up = Arc::new(AtomicBool::new(true));
    let current = Arc::new(Mutex::new(shared.clone()));
    let (c, t, u) = (current.clone(), tasks.clone(), up.clone());
    let connect: Connector = Arc::new(move || {
        let (s, t, u) = (c.lock().unwrap().clone(), t.clone(), u.clone());
        Box::pin(async move {
            if !u.load(Ordering::SeqCst) {
                return Err("service_missing".to_string());
            }
            let (client, server) = tokio::io::duplex(64 * 1024);
            let peer = Peer { pid: std::process::id(), exe: Some(app()), signed: None };
            t.lock().unwrap().push(tokio::spawn(s.serve(Box::new(server), peer)));
            Ok(Box::new(client) as Box<dyn Stream>)
        })
    });
    let reports: Arc<Mutex<Vec<Value>>> = Arc::default();
    let r = reports.clone();
    let sink = Sink { report: Arc::new(move |v| r.lock().unwrap().push(v)), now: Arc::new(|| 1.0) };
    let handle = spawn(connect, sink);
    Harness { fw, shared, current, reports, handle, tasks, up }
}

async fn wait_for(reports: &Arc<Mutex<Vec<Value>>>, state: &str, reason: &str) -> Value {
    for _ in 0..800 {
        if let Some(v) = reports.lock().unwrap().iter().rev().find(|v| v["state"] == state && v["reason"] == reason) {
            return v.clone();
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    panic!("no {state}/{reason} in {:?}", reports.lock().unwrap());
}

fn allow() -> AllowSpec {
    AllowSpec { origins: vec!["https://exam.example".into()], ..Default::default() }
}

fn kill_service(h: &Harness) {
    h.up.store(false, Ordering::SeqCst);
    for t in h.tasks.lock().unwrap().drain(..) {
        t.abort();
    }
}

#[tokio::test]
async fn ready_engaged_released() {
    let h = harness();
    wait_for(&h.reports, "ready", "connected").await;
    h.handle.engage("s1", allow());
    let engaged = wait_for(&h.reports, "engaged", "start").await;
    assert!(engaged["filters"].as_u64().unwrap() > 0);
    assert_eq!(engaged["available"], true);
    assert!(h.fw.applied.lock().unwrap().is_some());
    h.handle.release("pause");
    wait_for(&h.reports, "released", "pause").await;
    assert!(h.fw.applied.lock().unwrap().is_none());
}

#[tokio::test]
async fn a_missing_service_is_unavailable() {
    let reports: Arc<Mutex<Vec<Value>>> = Arc::default();
    let r = reports.clone();
    let connect: Connector = Arc::new(|| Box::pin(async { Err::<Box<dyn Stream>, _>("service_missing".to_string()) }));
    let _handle = spawn(connect, Sink { report: Arc::new(move |v| r.lock().unwrap().push(v)), now: Arc::new(|| 1.0) });
    let first = wait_for(&reports, "unavailable", "service_missing").await;
    assert_eq!(first["available"], false);
}

#[tokio::test]
async fn the_service_dying_mid_exam_is_tampering_and_the_lock_comes_back() {
    let h = harness();
    h.handle.engage("s1", allow());
    wait_for(&h.reports, "engaged", "start").await;
    kill_service(&h);
    wait_for(&h.reports, "tampered", "service_stopped").await;
    h.up.store(true, Ordering::SeqCst);
    for _ in 0..1500 {
        if h.reports.lock().unwrap().last().is_some_and(|v| v["state"] == "engaged") {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert_eq!(h.reports.lock().unwrap().last().unwrap()["state"], "engaged", "re-engaged after the service returned");
}

#[tokio::test]
async fn a_service_stopped_before_the_exam_is_unavailable_not_tampering() {
    let h = harness();
    wait_for(&h.reports, "ready", "connected").await;
    kill_service(&h);
    wait_for(&h.reports, "unavailable", "service_missing").await;
    assert!(!h.reports.lock().unwrap().iter().any(|v| v["state"] == "tampered"));
}

#[tokio::test]
async fn service_tamper_events_are_reported_with_their_facts() {
    let h = harness();
    h.handle.engage("s1", allow());
    wait_for(&h.reports, "engaged", "start").await;
    *h.fw.tamper.lock().unwrap() = Some(Integrity::Missing(serde_json::json!({"expected": 9, "present": 0})));
    let now = h.shared.now();
    let events = h.shared.core.lock().unwrap().tick(now, None, None);
    h.shared.dispatch(events);
    let t = wait_for(&h.reports, "tampered", "filters_removed").await;
    assert_eq!(t["observations"]["restored"], true);
    assert_eq!(t["available"], false);
}

#[tokio::test]
async fn a_heartbeat_loss_lift_during_the_exam_is_tampering() {
    let h = harness();
    h.handle.engage("s1", allow());
    wait_for(&h.reports, "engaged", "start").await;
    let events = h.shared.core.lock().unwrap().tick(100_000, None, None);
    h.shared.dispatch(events);
    wait_for(&h.reports, "tampered", "heartbeat_lost").await;
}

#[tokio::test]
async fn a_service_stopped_mid_exam_stays_tampered_and_re_engages_promptly() {
    // Found on Linux (systemctl stop): the client reported failed, then unavailable, and waited
    // 30 s before re-engaging after the restart.
    let h = harness();
    h.handle.engage("s1", allow());
    wait_for(&h.reports, "engaged", "start").await;
    let events = h.shared.shutdown("service_stopping");
    let _ = events;
    tokio::time::sleep(Duration::from_millis(300)).await;
    kill_service(&h);
    wait_for(&h.reports, "tampered", "service_stopped").await;
    let after_stop = h.reports.lock().unwrap().len();
    // A fresh service comes up (systemd / the SCM restart it).
    let fresh = Shared::new(Core::new(FakeFw::default(), AuthPolicy { allowed: vec![app()], require_signed: false }), Arc::new(P), Arc::new(R));
    *h.current.lock().unwrap() = fresh;
    h.up.store(true, Ordering::SeqCst);
    let start = std::time::Instant::now();
    loop {
        if h.reports.lock().unwrap().last().is_some_and(|v| v["state"] == "engaged") {
            break;
        }
        assert!(start.elapsed() < Duration::from_secs(12), "re-engaged within a reconnect, not after the 30 s retry: {:?}", h.reports.lock().unwrap());
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    let reports = h.reports.lock().unwrap().clone();
    assert!(!reports.iter().any(|v| v["state"] == "failed" || v["state"] == "unavailable"), "stopping is tampering, not a failure: {reports:?}");
    assert!(reports[after_stop..].iter().all(|v| v["state"] != "ready"), "no 'ready' while the exam wants the lock");
}

#[tokio::test]
async fn media_endpoints_learned_before_the_start_are_part_of_the_engage() {
    // The publisher gets its grant (and connects) around the same moment the exam starts: what it
    // reports first must not be lost because the lock was not engaged yet.
    let h = harness();
    wait_for(&h.reports, "ready", "connected").await;
    h.handle.update(AllowSpec { media_ips: vec!["52.66.10.20".into()], ..Default::default() });
    tokio::time::sleep(Duration::from_millis(100)).await;
    h.handle.engage("s1", allow());
    wait_for(&h.reports, "engaged", "start").await;
    let rules = h.fw.applied.lock().unwrap().clone().unwrap();
    assert!(rules.permits.iter().any(|p| p.ip.to_string() == "52.66.10.20" && p.port.is_none()), "{:?}", rules.permits);
    // And ones learned while engaged are added to the running lock.
    h.handle.update(AllowSpec { media_ips: vec!["52.66.10.21".into()], ..Default::default() });
    for _ in 0..200 {
        if h.fw.applied.lock().unwrap().as_ref().is_some_and(|r| r.permits.iter().any(|p| p.ip.to_string() == "52.66.10.21")) {
            return;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    panic!("the running lock never got the new media address");
}

#[tokio::test]
async fn an_endpoint_update_while_engaged_is_reported_with_the_new_counts() {
    let h = harness();
    h.handle.engage("s1", allow());
    let first = wait_for(&h.reports, "engaged", "start").await;
    h.handle.update(AllowSpec { media: Some("wss://lk.example".into()), ..Default::default() });
    let updated = wait_for(&h.reports, "engaged", "endpoints_updated").await;
    assert!(updated["endpoints"].as_u64() > first["endpoints"].as_u64(), "{first} -> {updated}");
}

#[tokio::test]
async fn stop_releases_before_exiting() {
    let h = harness();
    h.handle.engage("s1", allow());
    wait_for(&h.reports, "engaged", "start").await;
    h.handle.stop();
    wait_for(&h.reports, "released", "exit").await;
    assert!(h.fw.applied.lock().unwrap().is_none());
}

#[tokio::test]
async fn network_status_goes_through_the_service() {
    let h = harness();
    wait_for(&h.reports, "ready", "connected").await;
    let status = h.handle.network_status().await.unwrap();
    assert_eq!(status["hotspot_peers"], 0);
    assert_eq!(status["wifi"]["connected"], false);
}

#[test]
fn failure_reasons_are_codes() {
    assert_eq!(failure_reason("wfp_0x80320009"), "wfp_0x80320009");
    assert_eq!(failure_reason("pipe_denied:not_exam_app"), "pipe_denied");
    assert_eq!(failure_reason("unresolved:exam.example"), "unresolved");
    assert_eq!(failure_reason("::"), "error");
}
