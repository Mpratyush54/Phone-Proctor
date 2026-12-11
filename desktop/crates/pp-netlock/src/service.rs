//! The service's state machine (network-lock-spec §1–4), independent of the OS.
//!
//! One app connection at a time owns the lock. Every request except `hello` needs a connection the
//! kernel identified as the installed exam app. The lock is lifted when the owner asks, when its
//! connection closes (the app exited or crashed), when heartbeats stop for 15 s, and when the
//! service stops. While engaged the service re-checks its rules every 5 s and puts them back if they
//! were removed or changed, telling the app (`tampered`), and reports new interfaces and default
//! routes (a VPN, a second adapter) as facts.

use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet};
use std::net::IpAddr;

use crate::endpoints::{self, Endpoint};
use crate::hotspot::NetworkFacts;
use crate::ipc::{authorize, AuthPolicy, Event, Peer, Reply, Request};
use crate::lease::Lease;
use crate::observe::{deviation, Deviation, NetSnapshot};
use crate::resolve::{AllowTable, REFRESH_S};
use crate::rules::RuleSet;

/// How the installed rules compare with what the service applied.
#[derive(Debug, Clone, PartialEq)]
pub enum Integrity {
    Intact,
    /// Some or all of the rules are gone.
    Missing(Value),
    /// Rules were added to or changed in the lock's own table/anchor/sublayer.
    Modified(Value),
    /// Another program added rules that can override the lock (Windows hard permits).
    Foreign(Value),
}

pub trait Firewall: Send {
    /// Apply the rules, atomically replacing any applied before. Returns how many filters/rules.
    fn apply(&mut self, rules: &RuleSet) -> Result<usize, String>;
    /// Remove everything the lock installed. Must succeed when nothing is installed.
    fn remove(&mut self) -> Result<(), String>;
    fn verify(&mut self, rules: &RuleSet) -> Integrity;
}

/// Facts about the system the service reads.
pub trait Probe: Send + Sync {
    fn dns_servers(&self) -> Vec<IpAddr>;
    fn snapshot(&self) -> NetSnapshot;
    /// Linux: the uid allowed to reach the upstream resolvers (systemd-resolved).
    fn dns_uid(&self) -> Option<u32> {
        None
    }
    /// Windows: the program allowed to reach the resolvers (the DNS Client's svchost).
    fn dns_app(&self) -> Option<String> {
        None
    }
    fn network_facts(&self) -> NetworkFacts {
        NetworkFacts::default()
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum State {
    Ready,
    Engaged,
    Released,
    Failed,
}

impl State {
    pub fn as_str(self) -> &'static str {
        match self {
            State::Ready => "ready",
            State::Engaged => "engaged",
            State::Released => "released",
            State::Failed => "failed",
        }
    }
}

/// System facts gathered (off the lock) for an engage.
#[derive(Debug, Clone, Default)]
pub struct SysFacts {
    pub dns: Vec<IpAddr>,
    pub dns_uid: Option<u32>,
    pub dns_app: Option<String>,
    pub snapshot: NetSnapshot,
}

pub type Resolved = BTreeMap<String, Result<Vec<IpAddr>, String>>;

pub struct Core<F: Firewall> {
    fw: F,
    policy: AuthPolicy,
    state: State,
    authorized: BTreeSet<u64>,
    owner: Option<u64>,
    session_id: Option<String>,
    endpoints: Vec<Endpoint>,
    table: AllowTable,
    rules: Option<RuleSet>,
    sys: SysFacts,
    filters: usize,
    lease: Lease,
    last_refresh: u64,
    reported: Deviation,
    reported_foreign: Option<Value>,
    /// The service is stopping: nothing may engage again.
    stopping: bool,
}

fn fail(state: State, error: &str) -> Reply {
    Reply { ok: false, state: state.as_str().into(), error: Some(error.into()), ..Default::default() }
}

impl<F: Firewall> Core<F> {
    pub fn new(fw: F, policy: AuthPolicy) -> Self {
        Core {
            fw,
            policy,
            state: State::Ready,
            authorized: BTreeSet::new(),
            owner: None,
            session_id: None,
            endpoints: vec![],
            table: AllowTable::new(),
            rules: None,
            sys: SysFacts::default(),
            filters: 0,
            lease: Lease::default(),
            last_refresh: 0,
            reported: Deviation::default(),
            reported_foreign: None,
            stopping: false,
        }
    }

    pub fn state(&self) -> State {
        self.state
    }
    pub fn owner(&self) -> Option<u64> {
        self.owner
    }
    pub fn firewall(&mut self) -> &mut F {
        &mut self.fw
    }

    fn reply(&self) -> Reply {
        Reply { ok: true, state: self.state.as_str().into(), filters: self.filters, endpoints: self.endpoints.len(), error: None, detail: None }
    }

    /// `hello`: the kernel's view of the peer decides.
    pub fn hello(&mut self, conn: u64, peer: &Peer, app_pid: u32, version: u32) -> Reply {
        if version != crate::ipc::PROTOCOL_VERSION {
            return fail(self.state, "unsupported_version");
        }
        match authorize(&self.policy, peer, app_pid) {
            Ok(()) => {
                self.authorized.insert(conn);
                self.reply()
            }
            Err(denied) => {
                log::warn!("refused pid {} ({:?}): {}", peer.pid, peer.exe, denied.as_str());
                fail(self.state, &format!("pipe_denied:{}", denied.as_str()))
            }
        }
    }

    /// Validate an allow spec (before resolving it).
    pub fn endpoints_for(spec: &endpoints::AllowSpec) -> Result<Vec<Endpoint>, String> {
        endpoints::endpoints(spec).map_err(|e| format!("bad_endpoints: {e}"))
    }

    /// Whether `conn` may act on the lock: authorized, and the owner when someone owns it.
    fn gate(&self, conn: u64) -> Result<(), Reply> {
        if self.stopping {
            return Err(fail(self.state, "service_stopping"));
        }
        if !self.authorized.contains(&conn) {
            return Err(fail(self.state, "pipe_denied:no_hello"));
        }
        if self.state == State::Engaged && self.owner.is_some() && self.owner != Some(conn) {
            return Err(fail(self.state, "busy"));
        }
        Ok(())
    }

    fn build_rules(&self) -> RuleSet {
        let mut rules = RuleSet::new(self.table.permits(), self.sys.dns.clone());
        rules.dns_uid = self.sys.dns_uid;
        rules.dns_app = self.sys.dns_app.clone();
        rules
    }

    fn apply_current(&mut self) -> Result<(), String> {
        let rules = self.build_rules();
        let filters = self.fw.apply(&rules)?;
        self.filters = filters;
        self.rules = Some(rules);
        Ok(())
    }

    pub fn engage(&mut self, conn: u64, session_id: &str, endpoints: Vec<Endpoint>, resolved: &Resolved, sys: SysFacts, now: u64) -> Reply {
        if let Err(r) = self.gate(conn) {
            return r;
        }
        let mut table = AllowTable::new();
        let refresh = table.refresh(&endpoints, resolved, now);
        if table.addresses() == 0 {
            // Nothing resolved: engaging would cut the exam off from its own server.
            return fail(self.state, &format!("unresolved:{}", refresh.failures.join(",")));
        }
        self.endpoints = endpoints;
        self.table = table;
        self.sys = sys;
        self.session_id = Some(session_id.to_owned());
        match self.apply_current() {
            Ok(()) => {
                self.state = State::Engaged;
                self.owner = Some(conn);
                self.lease.start(now);
                self.last_refresh = now;
                self.reported = Deviation::default();
                self.reported_foreign = None;
                log::info!("engaged: {} filters, {} endpoints, rules {}", self.filters, self.endpoints.len(), self.rules.as_ref().map(|r| r.fingerprint()).unwrap_or_default());
                let mut reply = self.reply();
                if !refresh.failures.is_empty() {
                    reply.detail = Some(json!({"unresolved": refresh.failures}));
                }
                reply
            }
            Err(error) => {
                let _ = self.fw.remove();
                self.state = State::Failed;
                self.filters = 0;
                self.rules = None;
                log::error!("engage failed: {error}");
                fail(self.state, &error)
            }
        }
    }

    pub fn update(&mut self, conn: u64, endpoints: Vec<Endpoint>, resolved: &Resolved, now: u64) -> Reply {
        if let Err(r) = self.gate(conn) {
            return r;
        }
        let mut merged = self.endpoints.clone();
        merged.extend(endpoints);
        merged.sort();
        merged.dedup();
        self.endpoints = merged;
        if self.state != State::Engaged {
            return self.reply();
        }
        let eps = self.endpoints.clone();
        self.table.refresh(&eps, resolved, now);
        match self.apply_current() {
            Ok(()) => self.reply(),
            Err(error) => fail(self.state, &error),
        }
    }

    fn lift(&mut self) -> Result<(), String> {
        let result = self.fw.remove();
        self.lease.end();
        self.filters = 0;
        self.rules = None;
        self.state = State::Released;
        result
    }

    pub fn release(&mut self, conn: u64, reason: &str) -> Reply {
        if let Err(r) = self.gate(conn) {
            return r;
        }
        if matches!(self.state, State::Engaged | State::Failed) {
            log::info!("released by the app: {reason}");
            if let Err(error) = self.lift() {
                return fail(State::Failed, &error);
            }
        }
        self.reply()
    }

    pub fn heartbeat(&mut self, conn: u64, now: u64) -> Reply {
        if let Err(r) = self.gate(conn) {
            return r;
        }
        if self.owner == Some(conn) {
            self.lease.beat(now);
        }
        self.reply()
    }

    pub fn status(&mut self, conn: u64) -> Reply {
        if !self.authorized.contains(&conn) {
            return fail(self.state, "pipe_denied:no_hello");
        }
        let mut reply = self.reply();
        if !self.reported.is_empty() {
            reply.detail = Some(json!({"deviation": self.reported}));
        }
        reply
    }

    /// The connection closed: an owner that leaves releases the lock (the app exited or crashed).
    pub fn disconnected(&mut self, conn: u64) {
        self.authorized.remove(&conn);
        if self.owner == Some(conn) {
            self.owner = None;
            if self.state == State::Engaged {
                log::warn!("the app's connection closed while engaged: releasing (app_exit)");
                let _ = self.lift();
            }
        }
    }

    /// The endpoints to re-resolve, when a refresh is due.
    pub fn refresh_due(&self, now: u64) -> Option<Vec<Endpoint>> {
        (self.state == State::Engaged && now.saturating_sub(self.last_refresh) >= REFRESH_S).then(|| self.endpoints.clone())
    }

    /// Periodic work (every 5 s): lease, re-resolution, integrity, deviations. Returns events for
    /// the owner connection.
    pub fn tick(&mut self, now: u64, resolved: Option<&Resolved>, snapshot: Option<&NetSnapshot>) -> Vec<(u64, Event)> {
        let mut out = Vec::new();
        if self.state != State::Engaged {
            return out;
        }
        let owner = self.owner.unwrap_or(0);
        if self.lease.expired(now) {
            log::warn!("no heartbeat: releasing (heartbeat_lost)");
            let _ = self.lift();
            out.push((owner, Event { event: "released".into(), reason: "heartbeat_lost".into(), detail: None }));
            return out;
        }
        if let Some(resolved) = resolved {
            self.last_refresh = now;
            let eps = self.endpoints.clone();
            let refresh = self.table.refresh(&eps, resolved, now);
            if refresh.changed {
                if let Err(error) = self.apply_current() {
                    log::error!("re-resolution apply failed: {error}");
                }
            }
        }
        if let Some(rules) = self.rules.clone() {
            match self.fw.verify(&rules) {
                Integrity::Intact => self.reported_foreign = None,
                Integrity::Missing(detail) | Integrity::Modified(detail) => {
                    let reason = if detail.get("modified").is_some() { "rules_modified" } else { "filters_removed" };
                    log::warn!("lock rules {reason}: {detail}; putting them back");
                    let restored = self.apply_current().is_ok();
                    let mut detail = detail;
                    detail["restored"] = json!(restored);
                    out.push((owner, Event { event: "tampered".into(), reason: reason.into(), detail: Some(detail) }));
                }
                Integrity::Foreign(detail) => {
                    if self.reported_foreign.as_ref() != Some(&detail) {
                        self.reported_foreign = Some(detail.clone());
                        out.push((owner, Event { event: "tampered".into(), reason: "foreign_filters".into(), detail: Some(detail) }));
                    }
                }
            }
        }
        if let Some(snapshot) = snapshot {
            let d = deviation(&self.sys.snapshot, snapshot);
            if d != self.reported {
                let event = if d.is_empty() {
                    Event { event: "intact".into(), reason: "restored".into(), detail: None }
                } else {
                    Event { event: "tampered".into(), reason: d.reason().into(), detail: Some(serde_json::to_value(&d).unwrap_or_default()) }
                };
                self.reported = d;
                out.push((owner, event));
            }
        }
        out
    }

    /// The service is stopping or the machine shutting down.
    pub fn shutdown(&mut self, reason: &str) -> Vec<(u64, Event)> {
        self.stopping = true;
        let owner = self.owner;
        let was = self.state;
        let _ = self.lift();
        match (owner, was) {
            (Some(owner), State::Engaged) => vec![(owner, Event { event: "released".into(), reason: reason.into(), detail: None })],
            _ => vec![],
        }
    }
}

/// Dispatch one parsed request that needs no resolution.
pub fn simple<F: Firewall>(core: &mut Core<F>, conn: u64, peer: &Peer, req: &Request, now: u64) -> Option<Reply> {
    match req {
        Request::Hello { v, app_pid } => Some(core.hello(conn, peer, *app_pid, *v)),
        Request::Release { reason } => Some(core.release(conn, reason)),
        Request::Heartbeat { .. } => Some(core.heartbeat(conn, now)),
        Request::Status => Some(core.status(conn)),
        _ => None,
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use crate::endpoints::{AllowSpec, Host};
    use crate::observe::Route;
    use std::path::PathBuf;
    use std::sync::{Arc, Mutex};

    /// A firewall that records what it was told and can be tampered with.
    #[derive(Clone, Default)]
    pub struct FakeFw {
        pub applied: Arc<Mutex<Option<RuleSet>>>,
        pub applies: Arc<Mutex<usize>>,
        pub fail_apply: Arc<Mutex<Option<String>>>,
        pub tamper: Arc<Mutex<Option<Integrity>>>,
    }

    impl Firewall for FakeFw {
        fn apply(&mut self, rules: &RuleSet) -> Result<usize, String> {
            if let Some(e) = self.fail_apply.lock().unwrap().clone() {
                return Err(e);
            }
            *self.applies.lock().unwrap() += 1;
            *self.applied.lock().unwrap() = Some(rules.clone());
            *self.tamper.lock().unwrap() = None;
            Ok(crate::rules::wfp_plan(rules).len())
        }
        fn remove(&mut self) -> Result<(), String> {
            *self.applied.lock().unwrap() = None;
            Ok(())
        }
        fn verify(&mut self, _rules: &RuleSet) -> Integrity {
            self.tamper.lock().unwrap().clone().unwrap_or(Integrity::Intact)
        }
    }

    fn app() -> PathBuf {
        PathBuf::from(if cfg!(windows) { r"C:\Program Files\PP\phone-proctor-exam.exe" } else { "/usr/bin/phone-proctor-exam" })
    }
    pub fn core() -> (Core<FakeFw>, FakeFw) {
        let fw = FakeFw::default();
        (Core::new(fw.clone(), AuthPolicy { allowed: vec![app()], require_signed: false }), fw)
    }
    fn peer(pid: u32) -> Peer {
        Peer { pid, exe: Some(app()), signed: None }
    }
    fn spec() -> AllowSpec {
        AllowSpec { origins: vec!["https://exam.example".into()], gateway: Some("wss://exam.example/agent".into()), media: Some("wss://lk.example".into()), ..Default::default() }
    }
    fn resolved() -> Resolved {
        let mut r = Resolved::new();
        r.insert("exam.example".into(), Ok(vec!["13.0.0.1".parse().unwrap()]));
        r.insert("lk.example".into(), Ok(vec!["13.0.0.2".parse().unwrap(), "2600::2".parse().unwrap()]));
        r
    }
    fn sys() -> SysFacts {
        SysFacts {
            dns: vec!["172.31.0.2".parse().unwrap()],
            snapshot: NetSnapshot { interfaces: ["eth0".to_string()].into(), routes: [Route { prefix: "0.0.0.0/0".into(), gateway: Some("172.31.0.1".into()), interface: "eth0".into() }].into() },
            ..Default::default()
        }
    }
    fn engaged() -> (Core<FakeFw>, FakeFw) {
        let (mut c, fw) = core();
        assert!(c.hello(1, &peer(10), 10, 1).ok);
        let r = c.engage(1, "s1", Core::<FakeFw>::endpoints_for(&spec()).unwrap(), &resolved(), sys(), 100);
        assert!(r.ok, "{r:?}");
        (c, fw)
    }

    #[test]
    fn nothing_works_before_an_authorized_hello() {
        let (mut c, fw) = core();
        let eps = Core::<FakeFw>::endpoints_for(&spec()).unwrap();
        let r = c.engage(1, "s1", eps.clone(), &resolved(), sys(), 0);
        assert_eq!(r.error.as_deref(), Some("pipe_denied:no_hello"));
        assert!(fw.applied.lock().unwrap().is_none());
        let stranger = Peer { exe: Some(PathBuf::from("/tmp/evil")), ..peer(11) };
        assert!(c.hello(2, &stranger, 11, 1).error.unwrap().starts_with("pipe_denied:not_exam_app"));
        assert!(!c.release(2, "end").ok, "a refused connection cannot release");
        assert!(!c.status(2).ok);
        assert!(c.hello(3, &peer(12), 12, 2).error.as_deref() == Some("unsupported_version"));
    }

    #[test]
    fn engage_applies_the_resolved_allow_list_and_reports_counts() {
        let (c, fw) = engaged();
        assert_eq!(c.state(), State::Engaged);
        let rules = fw.applied.lock().unwrap().clone().unwrap();
        let ips: Vec<String> = rules.permits.iter().map(|p| format!("{}:{:?}", p.ip, p.port)).collect();
        assert_eq!(ips, vec!["13.0.0.1:Some(443)", "13.0.0.2:None", "2600::2:None"]);
        assert_eq!(rules.dns, vec!["172.31.0.2".parse::<IpAddr>().unwrap()]);
        assert!(c.reply().filters > 0);
        assert_eq!(c.reply().endpoints, 2, "exam.example:443 (origin and gateway) and lk.example");
    }

    #[test]
    fn engage_refuses_when_nothing_resolves_and_fails_cleanly_on_firewall_errors() {
        let (mut c, fw) = core();
        c.hello(1, &peer(10), 10, 1);
        let mut bad = Resolved::new();
        bad.insert("exam.example".into(), Err("nxdomain".into()));
        bad.insert("lk.example".into(), Err("nxdomain".into()));
        let r = c.engage(1, "s1", Core::<FakeFw>::endpoints_for(&spec()).unwrap(), &bad, sys(), 0);
        assert!(!r.ok && r.error.unwrap().starts_with("unresolved:"));
        assert_eq!(c.state(), State::Ready);
        *fw.fail_apply.lock().unwrap() = Some("wfp_0x80320009".into());
        let r = c.engage(1, "s1", Core::<FakeFw>::endpoints_for(&spec()).unwrap(), &resolved(), sys(), 0);
        assert_eq!((r.ok, r.state.as_str(), r.error.as_deref()), (false, "failed", Some("wfp_0x80320009")));
        assert!(fw.applied.lock().unwrap().is_none(), "nothing left behind");
    }

    #[test]
    fn a_second_app_connection_cannot_take_over_or_release() {
        let (mut c, fw) = engaged();
        assert!(c.hello(2, &peer(20), 20, 1).ok);
        assert_eq!(c.release(2, "end").error.as_deref(), Some("busy"));
        assert_eq!(c.engage(2, "s2", Core::<FakeFw>::endpoints_for(&spec()).unwrap(), &resolved(), sys(), 1).error.as_deref(), Some("busy"));
        assert!(fw.applied.lock().unwrap().is_some());
        assert!(c.release(1, "end").ok);
        assert!(fw.applied.lock().unwrap().is_none());
        assert_eq!(c.state(), State::Released);
    }

    #[test]
    fn the_lock_lifts_when_the_owner_disconnects() {
        let (mut c, fw) = engaged();
        c.disconnected(2);
        assert_eq!(c.state(), State::Engaged, "another connection closing changes nothing");
        c.disconnected(1);
        assert_eq!(c.state(), State::Released);
        assert!(fw.applied.lock().unwrap().is_none());
    }

    #[test]
    fn missing_heartbeats_lift_the_lock() {
        let (mut c, fw) = engaged();
        assert!(c.tick(110, None, None).is_empty());
        c.heartbeat(1, 112);
        assert!(c.tick(127, None, None).is_empty(), "renewed at 112");
        let events = c.tick(128, None, None);
        assert_eq!(events, vec![(1, Event { event: "released".into(), reason: "heartbeat_lost".into(), detail: None })]);
        assert!(fw.applied.lock().unwrap().is_none());
        assert!(c.tick(200, None, None).is_empty());
    }

    #[test]
    fn heartbeats_from_a_non_owner_do_not_renew() {
        let (mut c, _fw) = engaged();
        c.hello(2, &peer(20), 20, 1);
        c.heartbeat(2, 114);
        assert!(!c.tick(116, None, None).is_empty(), "only the owner keeps the lease");
    }

    #[test]
    fn removed_rules_are_reported_and_put_back() {
        let (mut c, fw) = engaged();
        *fw.tamper.lock().unwrap() = Some(Integrity::Missing(json!({"expected": 20, "present": 0})));
        let before = *fw.applies.lock().unwrap();
        let events = c.tick(105, None, None);
        assert_eq!(events.len(), 1);
        assert_eq!((events[0].1.event.as_str(), events[0].1.reason.as_str()), ("tampered", "filters_removed"));
        assert_eq!(events[0].1.detail.as_ref().unwrap()["restored"], true);
        assert_eq!(*fw.applies.lock().unwrap(), before + 1, "re-applied");
        *fw.tamper.lock().unwrap() = Some(Integrity::Modified(json!({"modified": true})));
        assert_eq!(c.tick(106, None, None)[0].1.reason, "rules_modified");
    }

    #[test]
    fn foreign_overrides_are_reported_once_per_change() {
        let (mut c, fw) = engaged();
        *fw.tamper.lock().unwrap() = Some(Integrity::Foreign(json!({"filters": ["x"]})));
        assert_eq!(c.tick(105, None, None)[0].1.reason, "foreign_filters");
        assert!(c.tick(106, None, None).is_empty());
        *fw.tamper.lock().unwrap() = Some(Integrity::Foreign(json!({"filters": ["x", "y"]})));
        assert_eq!(c.tick(107, None, None).len(), 1);
    }

    #[test]
    fn interface_and_route_deviations_are_reported_and_cleared() {
        let (mut c, _fw) = engaged();
        let mut vpn = sys().snapshot;
        vpn.interfaces.insert("tun0".into());
        let events = c.tick(105, None, Some(&vpn));
        assert_eq!((events[0].1.event.as_str(), events[0].1.reason.as_str()), ("tampered", "interface_added"));
        assert!(c.tick(110, None, Some(&vpn)).is_empty(), "reported once");
        assert_eq!(c.status(1).detail.unwrap()["deviation"]["interfaces_added"][0], "tun0");
        let events = c.tick(111, None, Some(&sys().snapshot));
        assert_eq!(events[0].1.event, "intact");
    }

    #[test]
    fn re_resolution_swaps_rules_when_addresses_change() {
        let (mut c, fw) = engaged();
        assert!(c.refresh_due(150).is_none());
        let eps = c.refresh_due(160).unwrap();
        assert_eq!(eps.len(), 2);
        let mut r = resolved();
        r.insert("exam.example".into(), Ok(vec!["13.0.0.9".parse().unwrap()]));
        c.heartbeat(1, 160);
        c.tick(160, Some(&r), None);
        let rules = fw.applied.lock().unwrap().clone().unwrap();
        assert!(rules.permits.iter().any(|p| p.ip.to_string() == "13.0.0.9"));
        assert!(rules.permits.iter().any(|p| p.ip.to_string() == "13.0.0.1"), "the old address is retained");
        assert!(c.refresh_due(170).is_none());
    }

    #[test]
    fn update_adds_media_endpoints() {
        let (mut c, fw) = engaged();
        let extra = vec![Endpoint { host: Host::Ip("52.66.1.1".parse().unwrap()), port: None }];
        assert!(c.update(1, extra, &Resolved::new(), 101).ok);
        assert!(fw.applied.lock().unwrap().clone().unwrap().permits.iter().any(|p| p.ip.to_string() == "52.66.1.1"));
    }

    #[test]
    fn shutdown_releases_and_tells_the_owner() {
        let (mut c, fw) = engaged();
        let events = c.shutdown("service_stopping");
        assert_eq!(events[0].1.reason, "service_stopping");
        assert!(fw.applied.lock().unwrap().is_none());
        assert!(c.shutdown("shutdown").is_empty(), "nothing engaged");
    }

    #[test]
    fn a_stopping_service_refuses_to_engage_again() {
        // Found on Linux: the app re-engaged in the moment between the release event and the exit.
        let (mut c, fw) = engaged();
        c.shutdown("service_stopping");
        let r = c.engage(1, "s1", Core::<FakeFw>::endpoints_for(&spec()).unwrap(), &resolved(), sys(), 101);
        assert_eq!((r.ok, r.error.as_deref()), (false, Some("service_stopping")));
        assert!(!c.update(1, vec![], &Resolved::new(), 101).ok);
        assert!(fw.applied.lock().unwrap().is_none());
    }
}
