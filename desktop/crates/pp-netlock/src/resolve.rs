//! The allow-list: endpoints resolved to addresses, kept current.
//!
//! Names are re-resolved every [`REFRESH_S`] and whenever the app sends new endpoints. An address a
//! name stops returning stays allowed for [`RETAIN_S`]: CDNs and load balancers rotate addresses and
//! the app's own resolver may still hold an older answer, so dropping it at once would cut the exam
//! off. A name that fails to resolve keeps its addresses (until they age out) for the same reason.

use std::collections::{BTreeMap, BTreeSet};
use std::net::IpAddr;

use crate::endpoints::{permissible_ip, Endpoint, Host};

pub const REFRESH_S: u64 = 60;
pub const RETAIN_S: u64 = 600;
/// At most this many addresses per name (a wildcard-DNS name must not open half the internet).
pub const MAX_ADDRS_PER_NAME: usize = 16;

pub trait Resolver: Send + Sync {
    fn resolve(&self, host: &str) -> Result<Vec<IpAddr>, String>;
}

/// The system resolver (getaddrinfo / GetAddrInfoW), the same one the app's connections use.
pub struct SystemResolver;

impl Resolver for SystemResolver {
    fn resolve(&self, host: &str) -> Result<Vec<IpAddr>, String> {
        use std::net::ToSocketAddrs;
        (host, 443u16).to_socket_addrs().map(|addrs| addrs.map(|a| a.ip()).collect()).map_err(|e| e.to_string())
    }
}

/// Resolve every name in `endpoints` (blocking; run off any lock).
pub fn resolve_all(endpoints: &[Endpoint], resolver: &dyn Resolver) -> BTreeMap<String, Result<Vec<IpAddr>, String>> {
    let mut out = BTreeMap::new();
    for e in endpoints {
        if let Host::Name(name) = &e.host {
            if !out.contains_key(name) {
                out.insert(name.clone(), resolver.resolve(name));
            }
        }
    }
    out
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct Seen {
    any_port: bool,
    ports: BTreeSet<u16>,
    last_seen: u64,
}

/// One permitted address: every port, or the listed ports (TCP and UDP).
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct Permit {
    pub ip: IpAddr,
    pub port: Option<u16>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct AllowTable {
    seen: BTreeMap<IpAddr, Seen>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Refresh {
    /// Names that did not resolve this time.
    pub failures: Vec<String>,
    /// Whether the permitted set changed (filters need swapping).
    pub changed: bool,
}

impl AllowTable {
    pub fn new() -> Self {
        Self::default()
    }

    /// Fold a resolution into the table at `now` (seconds, monotonic) and age out old addresses.
    pub fn refresh(&mut self, endpoints: &[Endpoint], resolved: &BTreeMap<String, Result<Vec<IpAddr>, String>>, now: u64) -> Refresh {
        let before = self.permits();
        let mut failures = Vec::new();
        for endpoint in endpoints {
            let ips: Vec<IpAddr> = match &endpoint.host {
                Host::Ip(ip) => vec![*ip],
                Host::Name(name) => match resolved.get(name) {
                    Some(Ok(ips)) if !ips.is_empty() => {
                        let mut unique: Vec<IpAddr> = ips.iter().copied().filter(permissible_ip).collect::<BTreeSet<_>>().into_iter().collect();
                        unique.truncate(MAX_ADDRS_PER_NAME);
                        unique
                    }
                    _ => {
                        if !failures.contains(name) {
                            failures.push(name.clone());
                        }
                        continue;
                    }
                },
            };
            for ip in ips {
                let entry = self.seen.entry(ip).or_insert(Seen { any_port: false, ports: BTreeSet::new(), last_seen: now });
                entry.last_seen = now;
                match endpoint.port {
                    None => entry.any_port = true,
                    Some(port) => {
                        entry.ports.insert(port);
                    }
                }
            }
        }
        self.seen.retain(|_, s| now.saturating_sub(s.last_seen) <= RETAIN_S);
        Refresh { failures, changed: self.permits() != before }
    }

    /// Forget everything (a new engage replaces the allow-list).
    pub fn clear(&mut self) {
        self.seen.clear();
    }

    pub fn permits(&self) -> Vec<Permit> {
        let mut out = Vec::new();
        for (ip, seen) in &self.seen {
            if seen.any_port {
                out.push(Permit { ip: *ip, port: None });
            } else {
                out.extend(seen.ports.iter().map(|p| Permit { ip: *ip, port: Some(*p) }));
            }
        }
        out
    }

    pub fn addresses(&self) -> usize {
        self.seen.len()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ip(s: &str) -> IpAddr {
        s.parse().unwrap()
    }
    fn name(h: &str, port: Option<u16>) -> Endpoint {
        Endpoint { host: Host::Name(h.into()), port }
    }
    fn answers(pairs: &[(&str, &[&str])]) -> BTreeMap<String, Result<Vec<IpAddr>, String>> {
        pairs.iter().map(|(h, ips)| (h.to_string(), Ok(ips.iter().map(|s| ip(s)).collect()))).collect()
    }

    #[test]
    fn resolves_names_and_keeps_ports() {
        let mut t = AllowTable::new();
        let eps = vec![name("exam.example", Some(443)), name("lk.example", None), Endpoint { host: Host::Ip(ip("2600::1")), port: None }];
        let r = t.refresh(&eps, &answers(&[("exam.example", &["1.1.1.10", "2606::10"]), ("lk.example", &["1.1.1.20"])]), 0);
        assert!(r.changed && r.failures.is_empty());
        assert_eq!(
            t.permits(),
            vec![
                Permit { ip: ip("1.1.1.10"), port: Some(443) },
                Permit { ip: ip("1.1.1.20"), port: None },
                Permit { ip: ip("2600::1"), port: None },
                Permit { ip: ip("2606::10"), port: Some(443) },
            ]
        );
    }

    #[test]
    fn rotated_addresses_are_retained_then_aged_out() {
        let mut t = AllowTable::new();
        let eps = vec![name("exam.example", Some(443))];
        t.refresh(&eps, &answers(&[("exam.example", &["1.1.1.10"])]), 0);
        let r = t.refresh(&eps, &answers(&[("exam.example", &["1.1.1.11"])]), 60);
        assert!(r.changed);
        assert_eq!(t.addresses(), 2, "the old address is still allowed");
        t.refresh(&eps, &answers(&[("exam.example", &["1.1.1.11"])]), RETAIN_S);
        assert_eq!(t.addresses(), 2, "exactly RETAIN_S old is kept");
        let r = t.refresh(&eps, &answers(&[("exam.example", &["1.1.1.11"])]), RETAIN_S + 1);
        assert!(r.changed);
        assert_eq!(t.permits(), vec![Permit { ip: ip("1.1.1.11"), port: Some(443) }]);
    }

    #[test]
    fn a_failed_resolution_keeps_the_previous_addresses() {
        let mut t = AllowTable::new();
        let eps = vec![name("exam.example", Some(443))];
        t.refresh(&eps, &answers(&[("exam.example", &["1.1.1.10"])]), 0);
        let mut failed = BTreeMap::new();
        failed.insert("exam.example".to_string(), Err("timeout".to_string()));
        let r = t.refresh(&eps, &failed, 30);
        assert_eq!(r.failures, vec!["exam.example".to_string()]);
        assert!(!r.changed);
        assert_eq!(t.addresses(), 1);
        let r = t.refresh(&eps, &answers(&[("exam.example", &[])]), 40);
        assert_eq!(r.failures.len(), 1, "an empty answer counts as a failure");
    }

    #[test]
    fn caps_and_filters_answers() {
        let mut t = AllowTable::new();
        let many: Vec<String> = (1..=40).map(|i| format!("10.0.0.{i}")).collect();
        let refs: Vec<&str> = many.iter().map(|s| s.as_str()).chain(["0.0.0.0", "224.0.0.1", "ff02::1"]).collect();
        t.refresh(&[name("wild.example", Some(443))], &answers(&[("wild.example", &refs)]), 0);
        assert_eq!(t.addresses(), MAX_ADDRS_PER_NAME);
        assert!(t.permits().iter().all(|p| permissible_ip(&p.ip)));
    }

    #[test]
    fn unchanged_refresh_reports_no_change() {
        let mut t = AllowTable::new();
        let eps = vec![name("exam.example", Some(443))];
        t.refresh(&eps, &answers(&[("exam.example", &["1.1.1.10"])]), 0);
        assert!(!t.refresh(&eps, &answers(&[("exam.example", &["1.1.1.10"])]), 60).changed);
    }

    struct Fake;
    impl Resolver for Fake {
        fn resolve(&self, host: &str) -> Result<Vec<IpAddr>, String> {
            if host == "down.example" { Err("nxdomain".into()) } else { Ok(vec![ip("9.9.9.9")]) }
        }
    }

    #[test]
    fn resolve_all_resolves_each_name_once() {
        let eps = vec![name("a.example", Some(443)), name("a.example", Some(80)), name("down.example", None), Endpoint { host: Host::Ip(ip("1.2.3.4")), port: None }];
        let r = resolve_all(&eps, &Fake);
        assert_eq!(r.len(), 2);
        assert!(r["down.example"].is_err());
    }
}
