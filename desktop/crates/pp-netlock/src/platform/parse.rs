//! Parsers for the OS facts the Unix backends read (kernel tables and tool output that does not
//! change with the system language). Pure, so they are tested on every OS.

#![allow(dead_code)]

use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};

use crate::hotspot::{NeighState, Neighbor};
use crate::observe::{default_like, Route};

/// `nameserver` lines of a resolv.conf.
pub fn resolv_conf(text: &str) -> Vec<IpAddr> {
    text.lines()
        .filter_map(|l| {
            let mut parts = l.split_whitespace();
            (parts.next() == Some("nameserver")).then(|| parts.next()).flatten()
        })
        .filter_map(|s| s.split('%').next().and_then(|s| s.parse().ok()))
        .collect()
}

fn hex_le_v4(s: &str) -> Option<Ipv4Addr> {
    let v = u32::from_str_radix(s, 16).ok()?;
    Some(Ipv4Addr::from(v.swap_bytes()))
}

/// Linux `/proc/net/route`: default-like IPv4 routes.
pub fn proc_route(text: &str) -> Vec<Route> {
    let mut out = Vec::new();
    for line in text.lines().skip(1) {
        let f: Vec<&str> = line.split_whitespace().collect();
        if f.len() < 8 {
            continue;
        }
        let (Some(dest), Some(gw), Some(mask)) = (hex_le_v4(f[1]), hex_le_v4(f[2]), hex_le_v4(f[7])) else { continue };
        let flags = u32::from_str_radix(f[3], 16).unwrap_or(0);
        if flags & 0x1 == 0 {
            continue; // RTF_UP
        }
        let prefix = format!("{dest}/{}", u32::from(mask).count_ones());
        if !default_like(&prefix) {
            continue;
        }
        let gateway = (!gw.is_unspecified()).then(|| gw.to_string());
        out.push(Route { prefix, gateway, interface: f[0].to_string() });
    }
    out
}

/// The IPv4 gateway of an interface's default route.
pub fn proc_route_gateway(text: &str, iface: &str) -> Option<String> {
    proc_route(text).into_iter().find(|r| r.prefix == "0.0.0.0/0" && r.interface == iface).and_then(|r| r.gateway)
}

fn hex_v6(s: &str) -> Option<Ipv6Addr> {
    if s.len() != 32 {
        return None;
    }
    let v = u128::from_str_radix(s, 16).ok()?;
    Some(Ipv6Addr::from(v))
}

/// Linux `/proc/net/ipv6_route`: default-like IPv6 routes (not the kernel's reject routes on lo).
pub fn proc_ipv6_route(text: &str) -> Vec<Route> {
    let mut out = Vec::new();
    for line in text.lines() {
        let f: Vec<&str> = line.split_whitespace().collect();
        if f.len() < 10 {
            continue;
        }
        let (Some(dest), Ok(len), Some(gw)) = (hex_v6(f[0]), u8::from_str_radix(f[1], 16), hex_v6(f[4])) else { continue };
        let flags = u32::from_str_radix(f[8], 16).unwrap_or(0);
        if f[9] == "lo" || flags & 0x0200 != 0 || flags & 0x1 == 0 {
            continue; // RTF_REJECT, not RTF_UP
        }
        let prefix = format!("{dest}/{len}");
        if !default_like(&prefix) {
            continue;
        }
        out.push(Route { prefix, gateway: (!gw.is_unspecified()).then(|| gw.to_string()), interface: f[9].to_string() });
    }
    out
}

/// `iw dev <if> link`: (connected, ssid, bssid).
pub fn iw_link(text: &str) -> (bool, Option<String>, Option<String>) {
    let mut bssid = None;
    let mut ssid = None;
    for line in text.lines() {
        let t = line.trim();
        if let Some(rest) = t.strip_prefix("Connected to ") {
            bssid = rest.split_whitespace().next().map(|s| s.to_ascii_lowercase());
        } else if let Some(rest) = t.strip_prefix("SSID: ") {
            ssid = Some(rest.to_string());
        }
    }
    (bssid.is_some(), ssid, bssid)
}

/// `ip -j neigh show`.
pub fn ip_neigh_json(text: &str) -> Vec<Neighbor> {
    let Ok(serde_json::Value::Array(items)) = serde_json::from_str::<serde_json::Value>(text) else { return vec![] };
    items
        .iter()
        .filter_map(|n| {
            let ip: IpAddr = n.get("dst")?.as_str()?.parse().ok()?;
            let interface = n.get("dev")?.as_str()?.to_string();
            let states: Vec<&str> = n.get("state").and_then(|s| s.as_array()).map(|a| a.iter().filter_map(|x| x.as_str()).collect()).unwrap_or_default();
            let state = if states.contains(&"PERMANENT") || states.contains(&"NOARP") {
                NeighState::Permanent
            } else if states.iter().any(|s| matches!(*s, "REACHABLE" | "DELAY" | "PROBE")) {
                NeighState::Reachable
            } else if states.contains(&"STALE") {
                NeighState::Stale
            } else {
                NeighState::Unreachable
            };
            Some(Neighbor { ip, interface, state })
        })
        .collect()
}

/// macOS `arp -an`: `? (192.168.43.1) at aa:bb:cc:dd:ee:ff on en0 ifscope [ethernet]`.
pub fn arp_an(text: &str) -> Vec<Neighbor> {
    text.lines()
        .filter_map(|l| {
            let ip: IpAddr = l.split('(').nth(1)?.split(')').next()?.parse().ok()?;
            let interface = l.split(" on ").nth(1)?.split_whitespace().next()?.to_string();
            let state = if l.contains("(incomplete)") {
                NeighState::Unreachable
            } else if l.contains("permanent") {
                NeighState::Permanent
            } else {
                NeighState::Reachable
            };
            Some(Neighbor { ip, interface, state })
        })
        .collect()
}

fn mac_prefix(dest: &str, v6: bool) -> Option<String> {
    if dest == "default" {
        return Some(if v6 { "::/0".into() } else { "0.0.0.0/0".into() });
    }
    let (net, len) = dest.split_once('/')?;
    if v6 {
        return Some(format!("{}/{len}", net.split('%').next()?));
    }
    // netstat abbreviates IPv4 networks: "0/1", "128.0/1".
    let mut octets: Vec<&str> = net.split('.').collect();
    while octets.len() < 4 {
        octets.push("0");
    }
    Some(format!("{}/{len}", octets.join(".")))
}

/// macOS `netstat -rn`: default-like routes from the Internet and Internet6 sections.
pub fn netstat_rn(text: &str) -> Vec<Route> {
    let mut out = Vec::new();
    let mut v6 = None;
    for line in text.lines() {
        if line.starts_with("Internet6") {
            v6 = Some(true);
            continue;
        }
        if line.starts_with("Internet") {
            v6 = Some(false);
            continue;
        }
        let Some(is_v6) = v6 else { continue };
        let f: Vec<&str> = line.split_whitespace().collect();
        if f.len() < 4 || f[0] == "Destination" {
            continue;
        }
        let Some(prefix) = mac_prefix(f[0], is_v6) else { continue };
        if !default_like(&prefix) {
            continue;
        }
        let gateway = f[1].parse::<IpAddr>().ok().map(|g| g.to_string());
        out.push(Route { prefix, gateway, interface: f[3].to_string() });
    }
    out
}

/// `pfctl -E` prints `Token : 1234567` on stderr.
pub fn pf_token(text: &str) -> Option<String> {
    text.lines().find_map(|l| l.trim().strip_prefix("Token : ").map(|t| t.trim().to_string())).filter(|t| t.chars().all(|c| c.is_ascii_digit()) && !t.is_empty())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolv_conf_nameservers() {
        let t = "# generated\nnameserver 127.0.0.53\noptions edns0\nnameserver fe80::1%eth0\nnameserver   172.31.0.2\nsearch x\n";
        assert_eq!(resolv_conf(t), vec!["127.0.0.53".parse::<IpAddr>().unwrap(), "fe80::1".parse().unwrap(), "172.31.0.2".parse().unwrap()]);
    }

    #[test]
    fn linux_ipv4_routes() {
        let t = "Iface\tDestination\tGateway \tFlags\tRefCnt\tUse\tMetric\tMask\t\tMTU\tWindow\tIRTT\n\
                 ens5\t00000000\t01101FAC\t0003\t0\t0\t100\t00000000\t0\t0\t0\n\
                 ens5\t00101FAC\t00000000\t0001\t0\t0\t100\t00F0FFFF\t0\t0\t0\n\
                 tun0\t00000000\t00000000\t0001\t0\t0\t0\t00000080\t0\t0\t0\n\
                 tun0\t00000080\t00000000\t0001\t0\t0\t0\t00000080\t0\t0\t0\n";
        let r = proc_route(t);
        assert_eq!(r.len(), 3);
        assert_eq!(r[0], Route { prefix: "0.0.0.0/0".into(), gateway: Some("172.31.16.1".into()), interface: "ens5".into() });
        assert_eq!(r[1].prefix, "0.0.0.0/1");
        assert_eq!(r[2].prefix, "128.0.0.0/1");
        assert_eq!(proc_route_gateway(t, "ens5").as_deref(), Some("172.31.16.1"));
        assert_eq!(proc_route_gateway(t, "wlan0"), None);
    }

    #[test]
    fn linux_ipv6_routes() {
        let t = "00000000000000000000000000000000 00 00000000000000000000000000000000 00 fe800000000000000000000000000001 00000400 00000001 00000000 00000003 ens5\n\
                 00000000000000000000000000000000 00 00000000000000000000000000000000 00 00000000000000000000000000000000 ffffffff 00000001 00000000 00200200       lo\n\
                 26001f1800000000000000000000000000 40 00000000000000000000000000000000 00 00000000000000000000000000000000 00000100 00000001 00000000 00000001 ens5\n";
        let r = proc_ipv6_route(t);
        assert_eq!(r, vec![Route { prefix: "::/0".into(), gateway: Some("fe80::1".into()), interface: "ens5".into() }]);
    }

    #[test]
    fn iw_link_output() {
        let t = "Connected to aa:BB:cc:dd:ee:ff (on wlp2s0)\n\tSSID: Pixel 7\n\tfreq: 2437\n";
        assert_eq!(iw_link(t), (true, Some("Pixel 7".into()), Some("aa:bb:cc:dd:ee:ff".into())));
        assert_eq!(iw_link("Not connected.\n"), (false, None, None));
    }

    #[test]
    fn ip_neigh_states() {
        let t = r#"[{"dst":"192.168.43.1","dev":"wlan0","lladdr":"aa:bb:cc:dd:ee:ff","state":["REACHABLE"]},
                   {"dst":"192.168.43.9","dev":"wlan0","lladdr":"aa:bb:cc:dd:ee:00","state":["STALE"]},
                   {"dst":"192.168.43.10","dev":"wlan0","state":["FAILED"]},
                   {"dst":"192.168.43.11","dev":"wlan0","lladdr":"aa","state":["PERMANENT"]},
                   {"dst":"192.168.43.12","dev":"wlan0","lladdr":"aa","state":["DELAY"]}]"#;
        let n = ip_neigh_json(t);
        let states: Vec<NeighState> = n.iter().map(|n| n.state).collect();
        assert_eq!(states, vec![NeighState::Reachable, NeighState::Stale, NeighState::Unreachable, NeighState::Permanent, NeighState::Reachable]);
        assert!(ip_neigh_json("garbage").is_empty());
    }

    #[test]
    fn mac_arp_and_routes() {
        let arp = "? (172.20.10.1) at aa:bb:cc:dd:ee:ff on en0 ifscope [ethernet]\n? (172.20.10.5) at (incomplete) on en0 ifscope [ethernet]\n? (224.0.0.251) at 1:0:5e:0:0:fb on en0 ifscope permanent [ethernet]\n";
        let n = arp_an(arp);
        assert_eq!(n.len(), 3);
        assert_eq!((n[0].state, n[1].state, n[2].state), (NeighState::Reachable, NeighState::Unreachable, NeighState::Permanent));
        let rn = "Routing tables\n\nInternet:\nDestination        Gateway            Flags        Netif Expire\ndefault            172.20.10.1        UGScg          en0\n0/1                10.8.0.1           UGSc         utun3\n127                127.0.0.1          UCS            lo0\n128.0/1            10.8.0.1           UGSc         utun3\n\nInternet6:\nDestination                             Gateway                                 Flags         Netif Expire\ndefault                                 fe80::1%en0                             UGcg            en0\n";
        let r = netstat_rn(rn);
        let prefixes: Vec<&str> = r.iter().map(|r| r.prefix.as_str()).collect();
        assert_eq!(prefixes, vec!["0.0.0.0/0", "0.0.0.0/1", "128.0.0.0/1", "::/0"]);
        assert_eq!(r[0].gateway.as_deref(), Some("172.20.10.1"));
        assert_eq!(r[3].gateway, None, "scoped link-local gateway text is not an address");
    }

    #[test]
    fn pf_enable_token() {
        assert_eq!(pf_token("No ALTQ support in kernel\npf enabled\nToken : 13836137098325633\n").as_deref(), Some("13836137098325633"));
        assert_eq!(pf_token("pf already enabled"), None);
    }
}
