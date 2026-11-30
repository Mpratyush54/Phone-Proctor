//! The rule set, and how it is written for each firewall: nftables (Linux), pf (macOS) and the
//! Windows Filtering Platform. Everything here is pure; the backends in `platform/` apply it.
//!
//! The policy is the same everywhere:
//! - allow loopback, DHCP (v4 and v6) and IPv6 neighbour discovery, so the laptop keeps its address;
//! - allow DNS (port 53) only to the system's own resolvers;
//! - allow the resolved exam endpoints (one port, or every port for media and TURN);
//! - block everything else, in and out, IPv4 and IPv6.

use sha2::{Digest, Sha256};
use std::net::IpAddr;

use crate::resolve::Permit;

/// Everything a backend needs.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct RuleSet {
    pub permits: Vec<Permit>,
    /// The system's DNS resolvers (never loopback: loopback is always allowed).
    pub dns: Vec<IpAddr>,
    /// Linux: only this user may reach the resolvers on port 53 (systemd-resolved's own user), so
    /// other programs cannot tunnel data through DNS queries. None: any program may.
    pub dns_uid: Option<u32>,
    /// Windows: only this program (the DNS Client service host, svchost.exe) may reach port 53.
    pub dns_app: Option<String>,
}

impl RuleSet {
    pub fn new(mut permits: Vec<Permit>, dns: Vec<IpAddr>) -> Self {
        permits.sort();
        permits.dedup();
        let mut dns: Vec<IpAddr> = dns.into_iter().filter(|ip| !ip.is_loopback() && crate::endpoints::permissible_ip(ip)).collect();
        dns.sort();
        dns.dedup();
        RuleSet { permits, dns, dns_uid: None, dns_app: None }
    }

    /// A stable digest of the rules (reported, and compared to detect drift).
    pub fn fingerprint(&self) -> String {
        let mut h = Sha256::new();
        for p in &self.permits {
            h.update(format!("p {} {:?}\n", p.ip, p.port));
        }
        for d in &self.dns {
            h.update(format!("d {d}\n"));
        }
        h.update(format!("u {:?} a {:?}\n", self.dns_uid, self.dns_app));
        hex::encode(&h.finalize()[..8])
    }

    fn split<'a>(&'a self, v6: bool) -> (Vec<&'a IpAddr>, Vec<(&'a IpAddr, u16)>, Vec<&'a IpAddr>) {
        let fam = |ip: &IpAddr| ip.is_ipv6() == v6;
        let any = self.permits.iter().filter(|p| p.port.is_none() && fam(&p.ip)).map(|p| &p.ip).collect();
        let ported = self.permits.iter().filter(|p| fam(&p.ip)).filter_map(|p| p.port.map(|port| (&p.ip, port))).collect();
        let dns = self.dns.iter().filter(|ip| fam(ip)).collect();
        (any, ported, dns)
    }
}

// ------------------------------------------------------------------------------------ nftables

pub const NFT_TABLE: &str = "phoneproctor_netlock";

fn nft_set(name: &str, ty: &str, ips: &[&IpAddr]) -> String {
    let elements = if ips.is_empty() { String::new() } else { format!(" elements = {{ {} }};", ips.iter().map(|ip| ip.to_string()).collect::<Vec<_>>().join(", ")) };
    format!("  set {name} {{ type {ty};{elements} }}\n")
}

/// One `nft -f -` transaction that replaces the table atomically (create, delete, define).
pub fn render_nft(rs: &RuleSet) -> String {
    let (any4, port4, dns4) = rs.split(false);
    let (any6, port6, dns6) = rs.split(true);
    let skuid = rs.dns_uid.map(|uid| format!("meta skuid {uid} ")).unwrap_or_default();
    let mut s = String::new();
    s.push_str(&format!("table inet {NFT_TABLE}\ndelete table inet {NFT_TABLE}\ntable inet {NFT_TABLE} {{\n"));
    s.push_str(&nft_set("any4", "ipv4_addr", &any4));
    s.push_str(&nft_set("any6", "ipv6_addr", &any6));
    s.push_str(&nft_set("dns4", "ipv4_addr", &dns4));
    s.push_str(&nft_set("dns6", "ipv6_addr", &dns6));

    s.push_str("  chain output {\n    type filter hook output priority -10; policy accept;\n");
    s.push_str("    oif \"lo\" accept\n");
    s.push_str("    udp sport 68 udp dport 67 accept\n");
    s.push_str("    udp sport 546 udp dport 547 accept\n");
    s.push_str("    icmpv6 type { nd-router-solicit, nd-neighbor-solicit, nd-neighbor-advert } accept\n");
    s.push_str(&format!("    ip daddr @dns4 meta l4proto {{ tcp, udp }} th dport 53 {skuid}accept\n"));
    s.push_str(&format!("    ip6 daddr @dns6 meta l4proto {{ tcp, udp }} th dport 53 {skuid}accept\n"));
    s.push_str("    ip daddr @any4 accept\n");
    s.push_str("    ip6 daddr @any6 accept\n");
    for (ip, port) in &port4 {
        s.push_str(&format!("    ip daddr {ip} meta l4proto {{ tcp, udp }} th dport {port} accept\n"));
    }
    for (ip, port) in &port6 {
        s.push_str(&format!("    ip6 daddr {ip} meta l4proto {{ tcp, udp }} th dport {port} accept\n"));
    }
    s.push_str("    counter reject with icmpx type admin-prohibited\n  }\n");

    s.push_str("  chain input {\n    type filter hook input priority -10; policy accept;\n");
    s.push_str("    iif \"lo\" accept\n");
    s.push_str("    udp sport 67 udp dport 68 accept\n");
    s.push_str("    udp sport 547 udp dport 546 accept\n");
    s.push_str("    icmpv6 type { nd-router-advert, nd-neighbor-solicit, nd-neighbor-advert } accept\n");
    s.push_str("    ip saddr @dns4 meta l4proto { tcp, udp } th sport 53 accept\n");
    s.push_str("    ip6 saddr @dns6 meta l4proto { tcp, udp } th sport 53 accept\n");
    s.push_str("    ip saddr @any4 accept\n");
    s.push_str("    ip6 saddr @any6 accept\n");
    for (ip, port) in &port4 {
        s.push_str(&format!("    ip saddr {ip} meta l4proto {{ tcp, udp }} th sport {port} accept\n"));
    }
    for (ip, port) in &port6 {
        s.push_str(&format!("    ip6 saddr {ip} meta l4proto {{ tcp, udp }} th sport {port} accept\n"));
    }
    s.push_str("    counter drop\n  }\n");

    // The laptop must not route for another device (connection sharing) while locked.
    s.push_str("  chain forward {\n    type filter hook forward priority -10; policy drop;\n  }\n}\n");
    s
}

pub fn nft_delete() -> String {
    format!("table inet {NFT_TABLE}\ndelete table inet {NFT_TABLE}\n")
}

/// What the table should look like, compared with what `nft -j list table` shows.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct NftShape {
    pub output_rules: usize,
    pub input_rules: usize,
    pub forward_rules: usize,
    pub forward_drop: bool,
    /// Set name → element count.
    pub sets: Vec<(String, usize)>,
}

pub fn nft_expected_shape(rs: &RuleSet) -> NftShape {
    let (any4, port4, dns4) = rs.split(false);
    let (any6, port6, dns6) = rs.split(true);
    let ported = port4.len() + port6.len();
    let mut sets = vec![("any4".to_string(), any4.len()), ("any6".to_string(), any6.len()), ("dns4".to_string(), dns4.len()), ("dns6".to_string(), dns6.len())];
    sets.sort();
    NftShape { output_rules: 9 + ported, input_rules: 9 + ported, forward_rules: 0, forward_drop: true, sets }
}

/// Parse `nft -j list table inet phoneproctor_netlock`. None when the table is absent or unreadable.
pub fn nft_parse_shape(json: &str) -> Option<NftShape> {
    let v: serde_json::Value = serde_json::from_str(json).ok()?;
    let items = v.get("nftables")?.as_array()?;
    let mut shape = NftShape::default();
    let mut found_table = false;
    for item in items {
        if let Some(t) = item.get("table") {
            found_table |= t.get("name").and_then(|n| n.as_str()) == Some(NFT_TABLE);
        }
        if let Some(set) = item.get("set") {
            let count = set.get("elem").and_then(|e| e.as_array()).map(|a| a.len()).unwrap_or(0);
            shape.sets.push((set.get("name")?.as_str()?.to_string(), count));
        }
        if let Some(chain) = item.get("chain") {
            if chain.get("name").and_then(|n| n.as_str()) == Some("forward") {
                shape.forward_drop = chain.get("policy").and_then(|p| p.as_str()) == Some("drop");
            }
        }
        if let Some(rule) = item.get("rule") {
            match rule.get("chain").and_then(|c| c.as_str()) {
                Some("output") => shape.output_rules += 1,
                Some("input") => shape.input_rules += 1,
                Some("forward") => shape.forward_rules += 1,
                _ => {}
            }
        }
    }
    shape.sets.sort();
    found_table.then_some(shape)
}

// ------------------------------------------------------------------------------------------ pf

/// Rules in an anchor under `com.apple/`, which macOS's stock /etc/pf.conf already evaluates
/// (`anchor "com.apple/*"`), so the system ruleset is never edited.
pub const PF_ANCHOR: &str = "com.apple/250.PhoneProctorNetLock";

pub fn render_pf(rs: &RuleSet) -> String {
    let list = |ips: &[&IpAddr]| ips.iter().map(|ip| ip.to_string()).collect::<Vec<_>>().join(", ");
    let (any4, port4, dns4) = rs.split(false);
    let (any6, port6, dns6) = rs.split(true);
    let any: Vec<&IpAddr> = any4.iter().chain(any6.iter()).copied().collect();
    let dns: Vec<&IpAddr> = dns4.iter().chain(dns6.iter()).copied().collect();
    let mut s = String::new();
    s.push_str(&format!("table <pp_allow> {{ {} }}\n", list(&any)));
    s.push_str(&format!("table <pp_dns> {{ {} }}\n", list(&dns)));
    // Stateless: the backend flushes pf's state table after loading, so a connection opened before
    // the lock (to a host now blocked) cannot live on through its state entry.
    s.push_str("pass quick on lo0 all no state\n");
    s.push_str("pass out quick inet proto udp from any port 68 to any port 67 no state\n");
    s.push_str("pass in quick inet proto udp from any port 67 to any port 68 no state\n");
    s.push_str("pass out quick inet6 proto udp from any port 546 to any port 547 no state\n");
    s.push_str("pass in quick inet6 proto udp from any port 547 to any port 546 no state\n");
    s.push_str("pass quick inet6 proto icmp6 all icmp6-type { routersol, routeradv, neighbrsol, neighbradv } no state\n");
    s.push_str("pass out quick proto { tcp, udp } to <pp_dns> port 53 no state\n");
    s.push_str("pass in quick proto { tcp, udp } from <pp_dns> port 53 no state\n");
    s.push_str("pass out quick to <pp_allow> no state\n");
    s.push_str("pass in quick from <pp_allow> no state\n");
    for (ip, port) in port4.iter().chain(port6.iter()) {
        s.push_str(&format!("pass out quick proto {{ tcp, udp }} to {ip} port {port} no state\n"));
        s.push_str(&format!("pass in quick proto {{ tcp, udp }} from {ip} port {port} no state\n"));
    }
    s.push_str("block return out quick all\n");
    s.push_str("block drop in quick all\n");
    s
}

// ----------------------------------------------------------------------------------------- WFP

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub enum WfpLayer {
    ConnectV4,
    ConnectV6,
    RecvAcceptV4,
    RecvAcceptV6,
}

impl WfpLayer {
    pub const ALL: [WfpLayer; 4] = [WfpLayer::ConnectV4, WfpLayer::ConnectV6, WfpLayer::RecvAcceptV4, WfpLayer::RecvAcceptV6];
    pub fn v6(self) -> bool {
        matches!(self, WfpLayer::ConnectV6 | WfpLayer::RecvAcceptV6)
    }
    pub fn outbound(self) -> bool {
        matches!(self, WfpLayer::ConnectV4 | WfpLayer::ConnectV6)
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WfpCond {
    Loopback,
    Protocol(u8),
    LocalPort(u16),
    RemotePort(u16),
    RemoteAddr(IpAddr),
    /// The program path (`FwpmGetAppIdFromFileName0`).
    App(String),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WfpFilter {
    pub layer: WfpLayer,
    pub permit: bool,
    /// Permits 15, the block 0, inside the lock's own maximum-weight sublayer.
    pub weight: u8,
    pub conds: Vec<WfpCond>,
    pub name: String,
}

const UDP: u8 = 17;

/// The filters for a rule set (network-lock-spec §1). Within a sublayer the highest-weight
/// matching filter decides, so every permit outranks the catch-all block.
pub fn wfp_plan(rs: &RuleSet) -> Vec<WfpFilter> {
    let mut out = Vec::new();
    let permit = |layer, conds, name: &str| WfpFilter { layer, permit: true, weight: 15, conds, name: format!("Phone-Proctor: {name}") };
    for layer in WfpLayer::ALL {
        out.push(permit(layer, vec![WfpCond::Loopback], "loopback"));
        let (client, server) = if layer.v6() { (546, 547) } else { (68, 67) };
        out.push(permit(layer, vec![WfpCond::Protocol(UDP), WfpCond::LocalPort(client), WfpCond::RemotePort(server)], "DHCP"));
        for dns in rs.dns.iter().filter(|ip| ip.is_ipv6() == layer.v6()) {
            if !layer.outbound() {
                continue; // replies to our own queries are part of the outbound flow
            }
            let mut conds = vec![WfpCond::RemoteAddr(*dns), WfpCond::RemotePort(53)];
            if let Some(app) = &rs.dns_app {
                conds.push(WfpCond::App(app.clone()));
            }
            out.push(permit(layer, conds, "DNS"));
        }
        for p in rs.permits.iter().filter(|p| p.ip.is_ipv6() == layer.v6()) {
            let mut conds = vec![WfpCond::RemoteAddr(p.ip)];
            if let Some(port) = p.port {
                conds.push(WfpCond::RemotePort(port));
            }
            out.push(permit(layer, conds, "exam endpoint"));
        }
        out.push(WfpFilter { layer, permit: false, weight: 0, conds: vec![], name: "Phone-Proctor: block all other traffic".into() });
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ip(s: &str) -> IpAddr {
        s.parse().unwrap()
    }
    fn rs() -> RuleSet {
        RuleSet::new(
            vec![
                Permit { ip: ip("13.0.0.1"), port: Some(443) },
                Permit { ip: ip("13.0.0.2"), port: None },
                Permit { ip: ip("2600::2"), port: None },
                Permit { ip: ip("2600::1"), port: Some(8443) },
            ],
            vec![ip("172.31.0.2"), ip("127.0.0.53"), ip("fd00::53")],
        )
    }

    #[test]
    fn loopback_resolvers_are_dropped_and_sorted() {
        let r = rs();
        assert_eq!(r.dns, vec![ip("172.31.0.2"), ip("fd00::53")]);
        assert_eq!(r.permits[0].ip, ip("13.0.0.1"));
    }

    #[test]
    fn nft_script_replaces_the_table_and_ends_with_reject_and_drop() {
        let s = render_nft(&rs());
        assert!(s.starts_with("table inet phoneproctor_netlock\ndelete table inet phoneproctor_netlock\n"), "atomic replace");
        assert!(s.contains("set any4 { type ipv4_addr; elements = { 13.0.0.2 }; }"));
        assert!(s.contains("set any6 { type ipv6_addr; elements = { 2600::2 }; }"));
        assert!(s.contains("set dns4 { type ipv4_addr; elements = { 172.31.0.2 }; }"));
        assert!(s.contains("ip daddr 13.0.0.1 meta l4proto { tcp, udp } th dport 443 accept"));
        assert!(s.contains("ip6 daddr 2600::1 meta l4proto { tcp, udp } th dport 8443 accept"));
        assert!(s.contains("ip saddr 13.0.0.1 meta l4proto { tcp, udp } th sport 443 accept"));
        assert!(!s.contains("127.0.0.53"));
        let out = s.split("chain output").nth(1).unwrap().split("chain input").next().unwrap();
        assert!(out.trim_end().trim_end_matches('}').trim_end().ends_with("counter reject with icmpx type admin-prohibited"), "the last output rule rejects");
        let input = s.split("chain input").nth(1).unwrap().split("chain forward").next().unwrap();
        assert!(input.trim_end().trim_end_matches('}').trim_end().ends_with("counter drop"));
        assert!(s.contains("hook forward priority -10; policy drop;"));
        assert!(!s.contains("ct state"), "established flows to blocked hosts must not survive the lock");
    }

    #[test]
    fn nft_empty_sets_and_dns_uid() {
        let mut r = RuleSet::new(vec![Permit { ip: ip("13.0.0.1"), port: Some(443) }], vec![]);
        r.dns_uid = Some(101);
        let s = render_nft(&r);
        assert!(s.contains("set any6 { type ipv6_addr; }"));
        assert!(s.contains("th dport 53 meta skuid 101 accept"));
    }

    #[test]
    fn nft_shape_matches_rendered_rule_count() {
        let r = rs();
        let s = render_nft(&r);
        let count = |chain: &str, next: &str| s.split(chain).nth(1).unwrap().split(next).next().unwrap().lines().filter(|l| l.starts_with("    ") && !l.contains("type filter hook")).count();
        let shape = nft_expected_shape(&r);
        assert_eq!(shape.output_rules, count("chain output", "chain input"));
        assert_eq!(shape.input_rules, count("chain input", "chain forward"));
        assert_eq!(shape.sets, vec![("any4".into(), 1), ("any6".into(), 1), ("dns4".into(), 1), ("dns6".into(), 1)]);
    }

    #[test]
    fn nft_parse_shape_reads_nft_json() {
        let json = r#"{"nftables":[{"metainfo":{"json_schema_version":1}},
          {"table":{"family":"inet","name":"phoneproctor_netlock","handle":5}},
          {"set":{"family":"inet","name":"any4","table":"phoneproctor_netlock","type":"ipv4_addr","handle":1,"elem":["13.0.0.2"]}},
          {"set":{"family":"inet","name":"any6","table":"phoneproctor_netlock","type":"ipv6_addr","handle":2}},
          {"chain":{"family":"inet","table":"phoneproctor_netlock","name":"output","handle":3,"type":"filter","hook":"output","prio":-10,"policy":"accept"}},
          {"chain":{"family":"inet","table":"phoneproctor_netlock","name":"forward","handle":4,"type":"filter","hook":"forward","prio":-10,"policy":"drop"}},
          {"rule":{"family":"inet","table":"phoneproctor_netlock","chain":"output","handle":7,"expr":[]}},
          {"rule":{"family":"inet","table":"phoneproctor_netlock","chain":"input","handle":8,"expr":[]}}]}"#;
        let shape = nft_parse_shape(json).unwrap();
        assert_eq!(shape.output_rules, 1);
        assert_eq!(shape.input_rules, 1);
        assert!(shape.forward_drop);
        assert_eq!(shape.sets, vec![("any4".into(), 1), ("any6".into(), 0)]);
        assert!(nft_parse_shape(r#"{"nftables":[{"metainfo":{}}]}"#).is_none(), "no table");
        assert!(nft_parse_shape("Error: No such file or directory").is_none());
    }

    #[test]
    fn pf_anchor_rules() {
        let s = render_pf(&rs());
        assert!(s.contains("table <pp_allow> { 13.0.0.2, 2600::2 }"));
        assert!(s.contains("table <pp_dns> { 172.31.0.2, fd00::53 }"));
        assert!(s.contains("pass out quick proto { tcp, udp } to 13.0.0.1 port 443 no state"));
        assert!(s.contains("pass in quick proto { tcp, udp } from 13.0.0.1 port 443 no state"));
        assert!(s.contains("pass out quick proto { tcp, udp } to 2600::1 port 8443 no state"));
        assert!(s.lines().filter(|l| l.starts_with("pass")).all(|l| l.ends_with("no state")), "stateless passes");
        let last: Vec<&str> = s.lines().rev().take(2).collect();
        assert_eq!(last, vec!["block drop in quick all", "block return out quick all"]);
    }

    #[test]
    fn wfp_plan_covers_every_layer_with_a_block_and_scoped_permits() {
        let mut r = rs();
        r.dns_app = Some(r"C:\Windows\System32\svchost.exe".into());
        let plan = wfp_plan(&r);
        for layer in WfpLayer::ALL {
            let in_layer: Vec<&WfpFilter> = plan.iter().filter(|f| f.layer == layer).collect();
            let blocks: Vec<&&WfpFilter> = in_layer.iter().filter(|f| !f.permit).collect();
            assert_eq!(blocks.len(), 1, "{layer:?}: one catch-all block");
            assert!(blocks[0].conds.is_empty() && blocks[0].weight == 0);
            assert!(in_layer.iter().filter(|f| f.permit).all(|f| f.weight > 0 && !f.conds.is_empty()), "no unconditional permit");
            for f in &in_layer {
                for c in &f.conds {
                    if let WfpCond::RemoteAddr(a) = c {
                        assert_eq!(a.is_ipv6(), layer.v6(), "address family matches the layer");
                    }
                }
            }
        }
        let dns: Vec<&WfpFilter> = plan.iter().filter(|f| f.name.ends_with("DNS")).collect();
        assert_eq!(dns.len(), 2, "one per resolver, outbound only");
        assert!(dns.iter().all(|f| f.conds.contains(&WfpCond::RemotePort(53)) && f.conds.iter().any(|c| matches!(c, WfpCond::App(_)))));
        let v4_endpoints: Vec<&WfpFilter> = plan.iter().filter(|f| f.layer == WfpLayer::ConnectV4 && f.name.ends_with("exam endpoint")).collect();
        assert_eq!(v4_endpoints.len(), 2);
        assert!(v4_endpoints.iter().any(|f| f.conds == vec![WfpCond::RemoteAddr(ip("13.0.0.1")), WfpCond::RemotePort(443)]));
        assert!(v4_endpoints.iter().any(|f| f.conds == vec![WfpCond::RemoteAddr(ip("13.0.0.2"))]));
        assert!(plan.iter().any(|f| f.layer == WfpLayer::ConnectV6 && f.conds == vec![WfpCond::Protocol(17), WfpCond::LocalPort(546), WfpCond::RemotePort(547)]));
    }

    #[test]
    fn fingerprint_changes_with_the_rules() {
        let a = rs();
        let mut b = rs();
        assert_eq!(a.fingerprint(), b.fingerprint());
        b.permits.pop();
        assert_ne!(a.fingerprint(), b.fingerprint());
    }
}
