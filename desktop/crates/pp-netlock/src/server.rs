//! The service's async loop: one task per app connection, plus a 5-second ticker.

use serde_json::json;
use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, BufReader};
use tokio::sync::mpsc;

use crate::hotspot::count_peers;
use crate::ipc::{encode, parse_request, Peer, Reply, Request, MAX_LINE};
use crate::resolve::{resolve_all, Resolver};
use crate::service::{simple, Core, Firewall, Probe, SysFacts};

pub const TICK: Duration = Duration::from_secs(5);

pub trait Stream: AsyncRead + AsyncWrite + Unpin + Send {}
impl<T: AsyncRead + AsyncWrite + Unpin + Send> Stream for T {}

pub struct Shared<F: Firewall> {
    pub core: Mutex<Core<F>>,
    conns: Mutex<HashMap<u64, mpsc::UnboundedSender<String>>>,
    next_conn: AtomicU64,
    probe: Arc<dyn Probe>,
    resolver: Arc<dyn Resolver>,
    start: Instant,
}

impl<F: Firewall + 'static> Shared<F> {
    pub fn new(core: Core<F>, probe: Arc<dyn Probe>, resolver: Arc<dyn Resolver>) -> Arc<Self> {
        Arc::new(Shared { core: Mutex::new(core), conns: Mutex::new(HashMap::new()), next_conn: AtomicU64::new(1), probe, resolver, start: Instant::now() })
    }

    pub fn now(&self) -> u64 {
        self.start.elapsed().as_secs()
    }

    fn send(&self, conn: u64, line: String) {
        if let Some(tx) = self.conns.lock().unwrap().get(&conn) {
            let _ = tx.send(line);
        }
    }

    pub fn dispatch(&self, events: Vec<(u64, crate::ipc::Event)>) {
        for (conn, event) in events {
            self.send(conn, encode(&event));
        }
    }

    async fn sys_facts(self: &Arc<Self>) -> SysFacts {
        let probe = self.probe.clone();
        tokio::task::spawn_blocking(move || SysFacts { dns: probe.dns_servers(), dns_uid: probe.dns_uid(), dns_app: probe.dns_app(), snapshot: probe.snapshot() })
            .await
            .unwrap_or_default()
    }

    async fn resolve(self: &Arc<Self>, endpoints: Vec<crate::endpoints::Endpoint>) -> crate::service::Resolved {
        let resolver = self.resolver.clone();
        tokio::task::spawn_blocking(move || resolve_all(&endpoints, resolver.as_ref())).await.unwrap_or_default()
    }

    async fn handle(self: &Arc<Self>, conn: u64, peer: &Peer, request: Request) -> Reply {
        let now = self.now();
        if let Some(reply) = simple(&mut self.core.lock().unwrap(), conn, peer, &request, now) {
            return reply;
        }
        match request {
            Request::Engage { session_id, allow } => {
                let endpoints = match Core::<F>::endpoints_for(&allow) {
                    Ok(e) => e,
                    Err(error) => return Reply { ok: false, state: self.core.lock().unwrap().state().as_str().into(), error: Some(error), ..Default::default() },
                };
                let resolved = self.resolve(endpoints.clone()).await;
                let sys = self.sys_facts().await;
                let now = self.now();
                self.core.lock().unwrap().engage(conn, &session_id, endpoints, &resolved, sys, now)
            }
            Request::UpdateEndpoints { allow } => {
                let endpoints = match Core::<F>::endpoints_for(&allow) {
                    Ok(e) => e,
                    Err(error) => return Reply { ok: false, state: self.core.lock().unwrap().state().as_str().into(), error: Some(error), ..Default::default() },
                };
                let resolved = self.resolve(endpoints.clone()).await;
                let now = self.now();
                self.core.lock().unwrap().update(conn, endpoints, &resolved, now)
            }
            Request::NetworkStatus => {
                let mut reply = self.core.lock().unwrap().status(conn);
                if !reply.ok {
                    return reply;
                }
                let probe = self.probe.clone();
                let facts = tokio::task::spawn_blocking(move || probe.network_facts()).await.unwrap_or_default();
                reply.detail = Some(json!({
                    "wifi": facts.wifi, "hotspot_peers": count_peers(&facts.wifi, &facts.neighbors),
                    "rx_bytes": facts.rx_bytes, "tx_bytes": facts.tx_bytes,
                }));
                reply
            }
            _ => unreachable!("handled by simple()"),
        }
    }

    /// Serve one connection until it closes.
    pub async fn serve(self: Arc<Self>, stream: Box<dyn Stream>, peer: Peer) {
        let conn = self.next_conn.fetch_add(1, Ordering::SeqCst);
        let (read, mut write) = tokio::io::split(stream);
        let (tx, mut rx) = mpsc::unbounded_channel::<String>();
        self.conns.lock().unwrap().insert(conn, tx);
        let writer = tokio::spawn(async move {
            while let Some(line) = rx.recv().await {
                if write.write_all(line.as_bytes()).await.is_err() || write.flush().await.is_err() {
                    break;
                }
            }
        });
        // Also runs when this task is cancelled: the stream closes and an owner's lock lifts.
        let guard = ConnGuard { shared: self.clone(), conn, writer };
        let mut reader = BufReader::new(read);
        let mut buf = Vec::with_capacity(512);
        loop {
            buf.clear();
            match (&mut reader).take(MAX_LINE as u64 + 1).read_until(b'\n', &mut buf).await {
                Ok(0) | Err(_) => break,
                Ok(_) if buf.len() > MAX_LINE => break,
                Ok(_) => {}
            }
            let line = String::from_utf8_lossy(&buf);
            if line.trim().is_empty() {
                continue;
            }
            let reply = match parse_request(&line) {
                Ok(request) => self.handle(conn, &peer, request).await,
                Err(error) => Reply { ok: false, state: self.core.lock().unwrap().state().as_str().into(), error: Some(error), ..Default::default() },
            };
            self.send(conn, encode(&reply));
        }
        drop(guard);
    }

    /// Lease, re-resolution, integrity and deviation checks, forever.
    pub async fn ticker(self: Arc<Self>) {
        let mut interval = tokio::time::interval(TICK);
        interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            interval.tick().await;
            self.tick_once().await;
        }
    }

    pub async fn tick_once(self: &Arc<Self>) {
        let now = self.now();
        let (engaged, due) = {
            let core = self.core.lock().unwrap();
            (core.state() == crate::service::State::Engaged, core.refresh_due(now))
        };
        if !engaged {
            return;
        }
        let resolved = match due {
            Some(endpoints) => Some(self.resolve(endpoints).await),
            None => None,
        };
        let probe = self.probe.clone();
        let snapshot = tokio::task::spawn_blocking(move || probe.snapshot()).await.ok();
        let now = self.now();
        let events = self.core.lock().unwrap().tick(now, resolved.as_ref(), snapshot.as_ref());
        self.dispatch(events);
    }

    /// Stop: lift the lock and tell the owner.
    pub fn shutdown(&self, reason: &str) {
        let events = self.core.lock().unwrap().shutdown(reason);
        self.dispatch(events);
    }
}

struct ConnGuard<F: Firewall> {
    shared: Arc<Shared<F>>,
    conn: u64,
    writer: tokio::task::JoinHandle<()>,
}

impl<F: Firewall> Drop for ConnGuard<F> {
    fn drop(&mut self) {
        self.writer.abort();
        self.shared.conns.lock().unwrap().remove(&self.conn);
        if let Ok(mut core) = self.shared.core.lock() {
            core.disconnected(self.conn);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ipc::{AuthPolicy, ServiceMessage};
    use crate::observe::NetSnapshot;
    use crate::service::tests::FakeFw;
    use std::net::IpAddr;
    use std::path::PathBuf;
    use tokio::io::AsyncBufReadExt;

    struct P;
    impl Probe for P {
        fn dns_servers(&self) -> Vec<IpAddr> {
            vec!["172.31.0.2".parse().unwrap()]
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
        PathBuf::from(if cfg!(windows) { r"C:\PP\phone-proctor-exam.exe" } else { "/usr/bin/phone-proctor-exam" })
    }

    async fn roundtrip(lines: &mut tokio::io::Lines<BufReader<tokio::io::ReadHalf<tokio::io::DuplexStream>>>, w: &mut tokio::io::WriteHalf<tokio::io::DuplexStream>, req: &str) -> ServiceMessage {
        w.write_all(format!("{req}\n").as_bytes()).await.unwrap();
        serde_json::from_str(&lines.next_line().await.unwrap().unwrap()).unwrap()
    }

    #[tokio::test]
    async fn a_connection_engages_and_closing_it_releases() {
        let fw = FakeFw::default();
        let core = Core::new(fw.clone(), AuthPolicy { allowed: vec![app()], require_signed: false });
        let shared = Shared::new(core, Arc::new(P), Arc::new(R));
        let (client, server) = tokio::io::duplex(64 * 1024);
        let task = tokio::spawn(shared.clone().serve(Box::new(server), Peer { pid: 5, exe: Some(app()), signed: None }));
        let (r, mut w) = tokio::io::split(client);
        let mut lines = BufReader::new(r).lines();
        let hello = roundtrip(&mut lines, &mut w, r#"{"v":1,"op":"hello","app_pid":5}"#).await;
        assert!(matches!(hello, ServiceMessage::Reply(ref r) if r.ok && r.state == "ready"), "{hello:?}");
        let engaged = roundtrip(&mut lines, &mut w, r#"{"op":"engage","session_id":"s","allow":{"origins":["https://exam.example"]}}"#).await;
        assert!(matches!(engaged, ServiceMessage::Reply(ref r) if r.ok && r.state == "engaged" && r.filters > 0), "{engaged:?}");
        assert!(fw.applied.lock().unwrap().is_some());
        let bad = roundtrip(&mut lines, &mut w, "garbage").await;
        assert!(matches!(bad, ServiceMessage::Reply(ref r) if !r.ok));
        drop(w);
        drop(lines);
        task.await.unwrap();
        assert!(fw.applied.lock().unwrap().is_none(), "closing the connection released the lock");
        assert_eq!(shared.core.lock().unwrap().state(), crate::service::State::Released);
    }

    #[tokio::test]
    async fn an_unknown_program_is_refused_and_an_oversized_line_closes_the_connection() {
        let fw = FakeFw::default();
        let core = Core::new(fw.clone(), AuthPolicy { allowed: vec![app()], require_signed: false });
        let shared = Shared::new(core, Arc::new(P), Arc::new(R));
        let (client, server) = tokio::io::duplex(64 * 1024);
        let task = tokio::spawn(shared.clone().serve(Box::new(server), Peer { pid: 6, exe: Some(PathBuf::from("/tmp/other")), signed: None }));
        let (r, mut w) = tokio::io::split(client);
        let mut lines = BufReader::new(r).lines();
        let hello = roundtrip(&mut lines, &mut w, r#"{"v":1,"op":"hello","app_pid":6}"#).await;
        assert!(matches!(hello, ServiceMessage::Reply(ref r) if !r.ok && r.error.as_deref().unwrap().starts_with("pipe_denied")));
        let engaged = roundtrip(&mut lines, &mut w, r#"{"op":"engage","session_id":"s","allow":{"origins":["https://exam.example"]}}"#).await;
        assert!(matches!(engaged, ServiceMessage::Reply(ref r) if !r.ok));
        assert!(fw.applied.lock().unwrap().is_none());
        w.write_all(&vec![b'x'; MAX_LINE + 10]).await.unwrap();
        task.await.unwrap();
    }

    #[tokio::test]
    async fn the_ticker_lifts_a_lock_without_heartbeats_and_tells_the_owner() {
        let fw = FakeFw::default();
        let core = Core::new(fw.clone(), AuthPolicy { allowed: vec![app()], require_signed: false });
        let shared = Shared::new(core, Arc::new(P), Arc::new(R));
        let (client, server) = tokio::io::duplex(64 * 1024);
        tokio::spawn(shared.clone().serve(Box::new(server), Peer { pid: 7, exe: Some(app()), signed: None }));
        let (r, mut w) = tokio::io::split(client);
        let mut lines = BufReader::new(r).lines();
        roundtrip(&mut lines, &mut w, r#"{"v":1,"op":"hello","app_pid":7}"#).await;
        roundtrip(&mut lines, &mut w, r#"{"op":"engage","session_id":"s","allow":{"origins":["https://exam.example"]}}"#).await;
        // Shared::now() uses a real Instant; drive the core directly at a later time instead.
        let events = shared.core.lock().unwrap().tick(10_000, None, None);
        shared.dispatch(events);
        let msg: ServiceMessage = serde_json::from_str(&lines.next_line().await.unwrap().unwrap()).unwrap();
        assert!(matches!(msg, ServiceMessage::Event(ref e) if e.event == "released" && e.reason == "heartbeat_lost"), "{msg:?}");
        assert!(fw.applied.lock().unwrap().is_none());
    }
}
