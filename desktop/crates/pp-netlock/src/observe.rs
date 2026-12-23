//! Tamper observations: what changed in the laptop's networking since the lock engaged.
//!
//! The filters do not depend on interfaces or routes (they match remote addresses on every
//! interface), so a VPN, a second network adapter or a new default route cannot open a path by
//! itself. They are still reported, as facts, because they are what someone trying to get around
//! the lock does; the server decides what they mean.

use serde::Serialize;
use std::collections::BTreeSet;

#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize)]
pub struct Route {
    /// `0.0.0.0/0`, `128.0.0.0/1`, `::/0` …
    pub prefix: String,
    pub gateway: Option<String>,
    pub interface: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize)]
pub struct NetSnapshot {
    /// Up, non-loopback interfaces.
    pub interfaces: BTreeSet<String>,
    /// Default and split-default routes only (what a VPN installs).
    pub routes: BTreeSet<Route>,
}

/// A default route, or one of the halves a VPN uses to override it without replacing it.
pub fn default_like(prefix: &str) -> bool {
    matches!(prefix, "0.0.0.0/0" | "0.0.0.0/1" | "128.0.0.0/1" | "::/0" | "::/1" | "8000::/1")
}

#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize)]
pub struct Deviation {
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub interfaces_added: Vec<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub routes_added: Vec<Route>,
}

impl Deviation {
    pub fn is_empty(&self) -> bool {
        self.interfaces_added.is_empty() && self.routes_added.is_empty()
    }
    /// The NETWORK_LOCK reason for it.
    pub fn reason(&self) -> &'static str {
        if !self.interfaces_added.is_empty() { "interface_added" } else { "routes_changed" }
    }
}

/// What is present now and was not at engage. Something that went away (Wi-Fi dropping) is not a
/// deviation; it coming back the same is not either.
pub fn deviation(baseline: &NetSnapshot, now: &NetSnapshot) -> Deviation {
    Deviation {
        interfaces_added: now.interfaces.difference(&baseline.interfaces).cloned().collect(),
        routes_added: now.routes.difference(&baseline.routes).filter(|r| default_like(&r.prefix)).cloned().collect(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn route(prefix: &str, gw: Option<&str>, iface: &str) -> Route {
        Route { prefix: prefix.into(), gateway: gw.map(Into::into), interface: iface.into() }
    }
    fn snap(ifaces: &[&str], routes: &[Route]) -> NetSnapshot {
        NetSnapshot { interfaces: ifaces.iter().map(|s| s.to_string()).collect(), routes: routes.iter().cloned().collect() }
    }

    #[test]
    fn a_vpn_shows_as_a_new_interface_and_split_default_routes() {
        let base = snap(&["eth0"], &[route("0.0.0.0/0", Some("172.31.0.1"), "eth0")]);
        let vpn = snap(&["eth0", "tun0"], &[route("0.0.0.0/0", Some("172.31.0.1"), "eth0"), route("0.0.0.0/1", None, "tun0"), route("128.0.0.0/1", None, "tun0")]);
        let d = deviation(&base, &vpn);
        assert_eq!(d.interfaces_added, vec!["tun0".to_string()]);
        assert_eq!(d.routes_added.len(), 2);
        assert_eq!(d.reason(), "interface_added");
    }

    #[test]
    fn a_new_default_route_on_the_same_interface_is_a_route_change() {
        let base = snap(&["eth0"], &[route("0.0.0.0/0", Some("172.31.0.1"), "eth0")]);
        let now = snap(&["eth0"], &[route("0.0.0.0/0", Some("172.31.0.1"), "eth0"), route("0.0.0.0/1", Some("172.31.0.1"), "eth0")]);
        let d = deviation(&base, &now);
        assert!(d.interfaces_added.is_empty());
        assert_eq!(d.reason(), "routes_changed");
        assert!(!d.is_empty());
    }

    #[test]
    fn losing_and_regaining_wifi_or_adding_specific_routes_is_not_a_deviation() {
        let base = snap(&["wlan0"], &[route("0.0.0.0/0", Some("192.168.43.1"), "wlan0")]);
        assert!(deviation(&base, &snap(&[], &[])).is_empty());
        assert!(deviation(&base, &base.clone()).is_empty());
        let specific = snap(&["wlan0"], &[route("0.0.0.0/0", Some("192.168.43.1"), "wlan0"), route("10.8.0.0/24", None, "wlan0")]);
        assert!(deviation(&base, &specific).is_empty(), "only default-like routes matter");
    }

    #[test]
    fn default_like_prefixes() {
        for p in ["0.0.0.0/0", "0.0.0.0/1", "128.0.0.0/1", "::/0", "::/1", "8000::/1"] {
            assert!(default_like(p), "{p}");
        }
        for p in ["10.0.0.0/8", "0.0.0.0/2", "2000::/3"] {
            assert!(!default_like(p), "{p}");
        }
    }
}
