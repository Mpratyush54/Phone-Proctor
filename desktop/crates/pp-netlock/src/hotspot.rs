//! Hotspot facts for NETWORK_STATUS (network-lock-spec §6), only when the exam requires the phone's
//! hotspot. The app reports facts (Wi-Fi network, gateway, other devices on that subnet, interface
//! byte rates); the server hashes the names and decides (NOT_ON_HOTSPOT, HOTSPOT_EXTRA_DEVICES,
//! NETWORK_DATA_SPIKE). No traffic is captured or inspected.

use serde::Serialize;
use serde_json::{json, Value};
use std::net::{IpAddr, Ipv4Addr};

/// Check this often; report on change.
pub const CHECK_S: f64 = 15.0;
/// And at least this often.
pub const KEEPALIVE_S: f64 = 60.0;

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
pub struct WifiFacts {
    pub connected: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ssid: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bssid: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub gateway: Option<String>,
    /// The Wi-Fi interface (not reported).
    #[serde(skip)]
    pub interface: Option<String>,
    /// The laptop's own IPv4 address and prefix on it (not reported).
    #[serde(skip)]
    pub address: Option<(Ipv4Addr, u8)>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NeighState {
    Reachable,
    Stale,
    Permanent,
    Unreachable,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Neighbor {
    pub ip: IpAddr,
    pub interface: String,
    pub state: NeighState,
}

/// Raw facts a platform collector returns.
#[derive(Debug, Clone, Default)]
pub struct NetworkFacts {
    pub wifi: WifiFacts,
    pub neighbors: Vec<Neighbor>,
    /// Byte counters of the Wi-Fi interface (or all interfaces when there is none).
    pub rx_bytes: u64,
    pub tx_bytes: u64,
}

fn in_subnet(ip: Ipv4Addr, net: Ipv4Addr, prefix: u8) -> bool {
    let mask = if prefix == 0 { 0 } else { u32::MAX << (32 - prefix.min(32) as u32) };
    (u32::from(ip) & mask) == (u32::from(net) & mask)
}

/// Other devices on the hotspot: live neighbour entries on the Wi-Fi interface and subnet, except
/// the gateway (the phone), the laptop itself, the subnet's network and broadcast addresses and
/// multicast; stale, unreachable and permanent entries do not count.
pub fn count_peers(wifi: &WifiFacts, neighbors: &[Neighbor]) -> usize {
    let (Some(iface), Some((own, prefix))) = (&wifi.interface, wifi.address) else { return 0 };
    let gateway: Option<Ipv4Addr> = wifi.gateway.as_deref().and_then(|g| g.parse().ok());
    let mask = if prefix == 0 { 0 } else { u32::MAX << (32 - prefix.min(32) as u32) };
    let network = u32::from(own) & mask;
    let broadcast = network | !mask;
    let mut seen = std::collections::BTreeSet::new();
    for n in neighbors {
        let IpAddr::V4(ip) = n.ip else { continue };
        if &n.interface != iface || n.state != NeighState::Reachable || !in_subnet(ip, own, prefix) {
            continue;
        }
        let raw = u32::from(ip);
        if Some(ip) == gateway || ip == own || raw == network || raw == broadcast || ip.is_multicast() || ip.is_broadcast() {
            continue;
        }
        seen.insert(ip);
    }
    seen.len()
}

/// Interface byte rates from counter deltas.
#[derive(Debug, Default)]
pub struct TrafficMeter {
    last: Option<(f64, u64, u64)>,
}

impl TrafficMeter {
    /// (tx_kbps, rx_kbps) since the previous sample; None on the first sample or a counter reset.
    pub fn sample(&mut self, now: f64, rx_bytes: u64, tx_bytes: u64) -> Option<(f64, f64)> {
        let previous = self.last.replace((now, rx_bytes, tx_bytes));
        let (t, rx, tx) = previous?;
        let dt = now - t;
        if dt <= 0.0 || rx_bytes < rx || tx_bytes < tx {
            return None;
        }
        let kbps = |delta: u64| ((delta as f64 * 8.0 / 1000.0 / dt) * 10.0).round() / 10.0;
        Some((kbps(tx_bytes - tx), kbps(rx_bytes - rx)))
    }
}

/// The NETWORK_STATUS payload.
pub fn status_payload(wifi: &WifiFacts, peers: usize, rates: Option<(f64, f64)>, observed_at: f64) -> Value {
    let (tx, rx) = rates.unwrap_or((0.0, 0.0));
    json!({
        "wifi": wifi,
        "hotspot_peers": peers,
        "traffic": {"tx_kbps": tx, "rx_kbps": rx},
        "observed_at": observed_at,
    })
}

/// When to send: on a change of the network facts (rates are compared coarsely, so ordinary jitter
/// does not count as a change) and every [`KEEPALIVE_S`].
#[derive(Debug, Default)]
pub struct StatusReporter {
    last_key: Option<String>,
    last_at: f64,
}

impl StatusReporter {
    pub fn due(&mut self, payload: &Value, now: f64) -> bool {
        let bucket = |v: &Value| (v.as_f64().unwrap_or(0.0) / 1000.0).floor() as i64;
        let key = format!("{}|{}|{}|{}", payload["wifi"], payload["hotspot_peers"], bucket(&payload["traffic"]["tx_kbps"]), bucket(&payload["traffic"]["rx_kbps"]));
        if self.last_key.as_deref() != Some(key.as_str()) || now - self.last_at >= KEEPALIVE_S {
            self.last_key = Some(key);
            self.last_at = now;
            return true;
        }
        false
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn wifi() -> WifiFacts {
        WifiFacts {
            connected: true,
            ssid: Some("Pixel".into()),
            bssid: Some("aa:bb:cc:dd:ee:ff".into()),
            gateway: Some("192.168.43.1".into()),
            interface: Some("wlan0".into()),
            address: Some(("192.168.43.20".parse().unwrap(), 24)),
        }
    }
    fn n(ip: &str, iface: &str, state: NeighState) -> Neighbor {
        Neighbor { ip: ip.parse().unwrap(), interface: iface.into(), state }
    }

    #[test]
    fn counts_only_other_live_devices_on_the_hotspot_subnet() {
        let entries = vec![
            n("192.168.43.1", "wlan0", NeighState::Reachable),   // gateway (the phone)
            n("192.168.43.20", "wlan0", NeighState::Reachable),  // the laptop
            n("192.168.43.55", "wlan0", NeighState::Reachable),  // another device
            n("192.168.43.55", "wlan0", NeighState::Reachable),  // listed twice
            n("192.168.43.56", "wlan0", NeighState::Stale),
            n("192.168.43.57", "wlan0", NeighState::Permanent),
            n("192.168.43.58", "wlan0", NeighState::Unreachable),
            n("192.168.43.255", "wlan0", NeighState::Reachable), // broadcast
            n("192.168.43.0", "wlan0", NeighState::Reachable),   // network
            n("224.0.0.251", "wlan0", NeighState::Reachable),    // multicast
            n("10.0.0.9", "wlan0", NeighState::Reachable),       // other subnet
            n("192.168.43.60", "eth0", NeighState::Reachable),   // other interface
            n("fe80::1", "wlan0", NeighState::Reachable),
        ];
        assert_eq!(count_peers(&wifi(), &entries), 1);
        let mut iphone = wifi();
        iphone.gateway = Some("172.20.10.1".into());
        iphone.address = Some(("172.20.10.2".parse().unwrap(), 28));
        let entries = vec![n("172.20.10.3", "wlan0", NeighState::Reachable), n("172.20.10.15", "wlan0", NeighState::Reachable), n("172.20.10.16", "wlan0", NeighState::Reachable)];
        assert_eq!(count_peers(&iphone, &entries), 1, "the /28 broadcast and the next subnet do not count");
        assert_eq!(count_peers(&WifiFacts::default(), &entries), 0, "no Wi-Fi, no peers");
    }

    #[test]
    fn traffic_rates_from_counter_deltas() {
        let mut m = TrafficMeter::default();
        assert_eq!(m.sample(0.0, 1_000, 1_000), None);
        assert_eq!(m.sample(10.0, 1_000 + 12_500_000, 1_000 + 1_250_000), Some((1000.0, 10000.0)));
        assert_eq!(m.sample(20.0, 5, 5), None, "counter reset");
        assert_eq!(m.sample(20.0, 5, 5), None, "no time passed");
        assert_eq!(m.sample(25.0, 5, 5), Some((0.0, 0.0)));
    }

    #[test]
    fn payload_shape_hides_interface_and_address() {
        let p = status_payload(&wifi(), 2, Some((12.0, 34.0)), 9.0);
        assert_eq!(p["wifi"], json!({"connected":true,"ssid":"Pixel","bssid":"aa:bb:cc:dd:ee:ff","gateway":"192.168.43.1"}));
        assert_eq!(p["hotspot_peers"], 2);
        assert_eq!(p["traffic"], json!({"tx_kbps":12.0,"rx_kbps":34.0}));
        let p = status_payload(&WifiFacts::default(), 0, None, 1.0);
        assert_eq!(p["wifi"], json!({"connected":false}));
    }

    #[test]
    fn reports_on_change_and_keepalive() {
        let mut r = StatusReporter::default();
        let a = status_payload(&wifi(), 0, Some((100.0, 200.0)), 0.0);
        assert!(r.due(&a, 0.0));
        assert!(!r.due(&status_payload(&wifi(), 0, Some((180.0, 900.0)), 15.0), 15.0), "jitter within the bucket");
        assert!(r.due(&status_payload(&wifi(), 1, Some((180.0, 900.0)), 30.0), 30.0), "a new device");
        assert!(!r.due(&status_payload(&wifi(), 1, Some((180.0, 900.0)), 45.0), 45.0));
        assert!(r.due(&status_payload(&wifi(), 1, Some((180.0, 900.0)), 90.0), 90.0), "keep-alive");
        assert!(r.due(&status_payload(&wifi(), 1, Some((180.0, 25_000.0)), 95.0), 95.0), "a spike");
    }
}
