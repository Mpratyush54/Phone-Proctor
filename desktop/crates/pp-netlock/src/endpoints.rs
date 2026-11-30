//! What the app asks the service to allow, and the validated endpoints the service derives from it.
//!
//! The app names hosts (URLs), never addresses it resolved itself, except `media_ips`: the LiveKit
//! media addresses the app learned over the authenticated signalling connection (ICE candidates).
//! The service resolves names with the system resolver and keeps them current (`resolve.rs`).

use serde::{Deserialize, Serialize};
use std::net::IpAddr;
use url::Url;

pub const MAX_ORIGINS: usize = 8;
pub const MAX_ICE: usize = 16;
pub const MAX_MEDIA_IPS: usize = 32;

/// The `allow` object of `engage` / `update_endpoints` (network-lock-spec §2).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct AllowSpec {
    /// API origins, e.g. `https://exam.example`.
    #[serde(default)]
    pub origins: Vec<String>,
    /// Gateway WebSocket URL, e.g. `wss://exam.example/agent`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub gateway: Option<String>,
    /// LiveKit URL from the media token response, e.g. `wss://lk.example`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub media: Option<String>,
    /// ICE servers (`turn:host:port?transport=udp`, `turns:…`, `stun:…`).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub ice: Vec<String>,
    /// LiveKit media server addresses from signalling (ICE candidates). Global unicast only.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub media_ips: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum Host {
    Name(String),
    Ip(IpAddr),
}

/// One thing to allow: a host, and either one port (TCP and UDP) or every port.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct Endpoint {
    pub host: Host,
    /// None: any port (LiveKit media and TURN use the same addresses on many ports).
    pub port: Option<u16>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EndpointError(pub String);

impl std::fmt::Display for EndpointError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}", self.0)
    }
}

fn bad(what: &str, value: &str) -> EndpointError {
    let shown: String = value.chars().take(80).collect();
    EndpointError(format!("invalid {what}: {shown}"))
}

/// An address the lock may ever permit: not unspecified, multicast or broadcast.
pub fn permissible_ip(ip: &IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => !(v4.is_unspecified() || v4.is_multicast() || v4.is_broadcast()),
        IpAddr::V6(v6) => !(v6.is_unspecified() || v6.is_multicast()),
    }
}

fn valid_hostname(host: &str) -> bool {
    !host.is_empty()
        && host.len() <= 253
        && host.split('.').all(|label| {
            !label.is_empty() && label.len() <= 63 && !label.starts_with('-') && !label.ends_with('-') && label.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
        })
}

fn host_of(raw: &str, what: &str) -> Result<Host, EndpointError> {
    let trimmed = raw.trim_start_matches('[').trim_end_matches(']');
    if let Ok(ip) = trimmed.parse::<IpAddr>() {
        return if permissible_ip(&ip) { Ok(Host::Ip(ip)) } else { Err(bad(what, raw)) };
    }
    let lower = trimmed.to_ascii_lowercase();
    let lower = lower.trim_end_matches('.');
    if !valid_hostname(lower) {
        return Err(bad(what, raw));
    }
    Ok(Host::Name(lower.to_owned()))
}

/// A URL whose port is fixed (`https://h`, `wss://h:8443/agent`): that host and port only.
fn fixed_port_url(raw: &str, schemes: &[&str], what: &str) -> Result<Endpoint, EndpointError> {
    let url = Url::parse(raw).map_err(|_| bad(what, raw))?;
    if !schemes.contains(&url.scheme()) || !url.username().is_empty() || url.password().is_some() {
        return Err(bad(what, raw));
    }
    let host = url.host_str().ok_or_else(|| bad(what, raw))?;
    let port = url.port_or_known_default().ok_or_else(|| bad(what, raw))?;
    Ok(Endpoint { host: host_of(host, what)?, port: Some(port) })
}

/// A media URL: the host on every port (signalling, ICE/TCP, media UDP).
fn any_port_url(raw: &str, schemes: &[&str], what: &str) -> Result<Endpoint, EndpointError> {
    let mut endpoint = fixed_port_url(raw, schemes, what)?;
    endpoint.port = None;
    Ok(endpoint)
}

/// `turn:host[:port][?transport=…]`, `turns:…`, `stun:…` (RFC 7064/7065): the host on every port.
fn ice_server(raw: &str) -> Result<Endpoint, EndpointError> {
    let (scheme, rest) = raw.split_once(':').ok_or_else(|| bad("ICE server", raw))?;
    if !matches!(scheme.to_ascii_lowercase().as_str(), "turn" | "turns" | "stun" | "stuns") {
        return Err(bad("ICE server", raw));
    }
    let rest = rest.trim_start_matches("//");
    let hostport = rest.split('?').next().unwrap_or_default();
    let hostport = hostport.rsplit('@').next().unwrap_or_default();
    let host = if let Some(inner) = hostport.strip_prefix('[') {
        inner.split(']').next().unwrap_or_default().to_owned()
    } else if hostport.matches(':').count() > 1 {
        hostport.to_owned() // bare IPv6
    } else {
        hostport.split(':').next().unwrap_or_default().to_owned()
    };
    Ok(Endpoint { host: host_of(&host, "ICE server")?, port: None })
}

/// Validate an allow spec and list its endpoints, deduplicated (an any-port entry absorbs the
/// same host's fixed-port entries). Refuses the whole spec on any invalid entry: a half-applied
/// allow-list would block the exam itself.
pub fn endpoints(spec: &AllowSpec) -> Result<Vec<Endpoint>, EndpointError> {
    if spec.origins.len() > MAX_ORIGINS || spec.ice.len() > MAX_ICE || spec.media_ips.len() > MAX_MEDIA_IPS {
        return Err(EndpointError("too many endpoints".into()));
    }
    let mut out = Vec::new();
    for origin in &spec.origins {
        out.push(fixed_port_url(origin, &["https", "http"], "origin")?);
    }
    if let Some(gateway) = &spec.gateway {
        out.push(fixed_port_url(gateway, &["wss", "ws"], "gateway")?);
    }
    if let Some(media) = &spec.media {
        out.push(any_port_url(media, &["wss", "ws", "https", "http"], "media URL")?);
    }
    for ice in &spec.ice {
        out.push(ice_server(ice)?);
    }
    for ip in &spec.media_ips {
        let parsed: IpAddr = ip.parse().map_err(|_| bad("media address", ip))?;
        if !global_unicast(&parsed) {
            return Err(bad("media address", ip));
        }
        out.push(Endpoint { host: Host::Ip(parsed), port: None });
    }
    if out.is_empty() {
        return Err(EndpointError("nothing to allow".into()));
    }
    out.sort();
    out.dedup();
    let any_port: Vec<Host> = out.iter().filter(|e| e.port.is_none()).map(|e| e.host.clone()).collect();
    out.retain(|e| e.port.is_none() || !any_port.contains(&e.host));
    Ok(out)
}

/// What the app learned from its live-media session, as an allow spec the service accepts: the
/// LiveKit URL from the grant, the remote ICE candidate addresses the connection actually uses
/// (public unicast IP literals only; mDNS names and LAN addresses are dropped: a self-hosted node's
/// address is the URL host, which is already allowed) and the TURN/STUN servers of its relay
/// candidates. Never a wildcard; capped like any spec.
pub fn media_spec(url: Option<&str>, remote_addresses: &[String], turn_urls: &[String]) -> AllowSpec {
    let mut spec = AllowSpec::default();
    spec.media = url.filter(|u| any_port_url(u, &["wss", "ws", "https", "http"], "media URL").is_ok()).map(String::from);
    for raw in remote_addresses {
        let Ok(ip) = raw.trim().trim_start_matches('[').trim_end_matches(']').parse::<IpAddr>() else { continue };
        let text = ip.to_string();
        if global_unicast(&ip) && !spec.media_ips.contains(&text) && spec.media_ips.len() < MAX_MEDIA_IPS {
            spec.media_ips.push(text);
        }
    }
    for raw in turn_urls {
        if ice_server(raw).is_ok() && !spec.ice.contains(raw) && spec.ice.len() < MAX_ICE {
            spec.ice.push(raw.clone());
        }
    }
    spec
}

/// Media addresses come from the app: only public unicast, never a LAN, loopback or link-local
/// address (that would open the local network, e.g. a helper's laptop on the same Wi-Fi).
pub fn global_unicast(ip: &IpAddr) -> bool {
    if !permissible_ip(ip) {
        return false;
    }
    match ip {
        IpAddr::V4(v4) => {
            let o = v4.octets();
            !(v4.is_private() || v4.is_loopback() || v4.is_link_local() || v4.is_documentation() || o[0] == 0 || (o[0] == 100 && (o[1] & 0xC0) == 64) || o[0] >= 240)
        }
        IpAddr::V6(v6) => {
            let s = v6.segments();
            !(v6.is_loopback() || (s[0] & 0xFE00) == 0xFC00 || (s[0] & 0xFFC0) == 0xFE80 || s[0] == 0x2001 && s[1] == 0x0db8)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn spec(origins: &[&str], gateway: Option<&str>, media: Option<&str>, ice: &[&str]) -> AllowSpec {
        AllowSpec {
            origins: origins.iter().map(|s| s.to_string()).collect(),
            gateway: gateway.map(Into::into),
            media: media.map(Into::into),
            ice: ice.iter().map(|s| s.to_string()).collect(),
            media_ips: vec![],
        }
    }
    fn name(h: &str, port: Option<u16>) -> Endpoint {
        Endpoint { host: Host::Name(h.into()), port }
    }

    #[test]
    fn origins_and_gateway_get_their_fixed_port() {
        let e = endpoints(&spec(&["https://Exam.Example"], Some("wss://exam.example:8443/agent"), None, &[])).unwrap();
        assert_eq!(e, vec![name("exam.example", Some(443)), name("exam.example", Some(8443))]);
        let e = endpoints(&spec(&["http://127.0.0.1:18180"], Some("ws://127.0.0.1:18181/agent"), None, &[])).unwrap();
        assert_eq!(e[0], Endpoint { host: Host::Ip("127.0.0.1".parse().unwrap()), port: Some(18180) });
    }

    #[test]
    fn media_and_ice_allow_every_port_and_absorb_fixed_ports() {
        let e = endpoints(&spec(&["https://lk.example"], None, Some("wss://lk.example"), &["turn:turn.example:3478?transport=udp", "turns:[2001:4860::1]:5349", "stun:1.2.3.4"])).unwrap();
        assert!(e.contains(&name("lk.example", None)));
        assert!(!e.contains(&name("lk.example", Some(443))), "the any-port entry absorbs the fixed one");
        assert!(e.contains(&name("turn.example", None)));
        assert!(e.contains(&Endpoint { host: Host::Ip("2001:4860::1".parse().unwrap()), port: None }));
        assert!(e.contains(&Endpoint { host: Host::Ip("1.2.3.4".parse().unwrap()), port: None }));
    }

    #[test]
    fn refuses_bad_schemes_hosts_and_credentials() {
        for bad in [
            spec(&["ftp://exam.example"], None, None, &[]),
            spec(&["https://user:pw@exam.example"], None, None, &[]),
            spec(&["https://exa_mple.com"], None, None, &[]),
            spec(&["https://0.0.0.0"], None, None, &[]),
            spec(&["https://224.0.0.1"], None, None, &[]),
            spec(&[], Some("https://exam.example/agent"), None, &[]),
            spec(&[], None, None, &["http://turn.example"]),
            spec(&[], None, None, &[]),
        ] {
            assert!(endpoints(&bad).is_err(), "{bad:?}");
        }
    }

    #[test]
    fn media_ips_must_be_public_unicast() {
        let mut s = spec(&["https://exam.example"], None, None, &[]);
        s.media_ips = vec!["13.234.1.2".into(), "2600:1f18::5".into()];
        assert_eq!(endpoints(&s).unwrap().len(), 3);
        for private in ["192.168.43.7", "10.0.0.1", "172.16.0.1", "127.0.0.1", "169.254.1.1", "100.64.0.1", "fe80::1", "fd00::1", "::1", "not-an-ip"] {
            s.media_ips = vec![private.into()];
            assert!(endpoints(&s).is_err(), "{private} must be refused");
        }
    }

    #[test]
    fn limits() {
        let many: Vec<&str> = vec!["https://a.example"; MAX_ORIGINS + 1];
        assert!(endpoints(&spec(&many, None, None, &[])).is_err());
        let ok: Vec<&str> = vec!["https://a.example"; MAX_ORIGINS];
        assert_eq!(endpoints(&spec(&ok, None, None, &[])).unwrap().len(), 1, "duplicates collapse");
    }

    #[test]
    fn media_spec_keeps_only_what_the_lock_may_allow() {
        let remote = ["13.234.10.20", "13.234.10.20", "10.77.1.209", "[2600:1f18::7]", "f81d4fae.local", "not an address", "0.0.0.0"].map(String::from);
        let turn = ["turn:turn.example:3478?transport=udp", "turns:turn.example:443?transport=tcp", "turn:turn.example:3478?transport=udp", "http://evil.example"].map(String::from);
        let s = media_spec(Some("wss://lk.example"), &remote, &turn);
        assert_eq!(s.media.as_deref(), Some("wss://lk.example"));
        assert_eq!(s.media_ips, vec!["13.234.10.20".to_string(), "2600:1f18::7".to_string()], "public unicast only, once each; no names, no LAN");
        assert_eq!(s.ice, vec!["turn:turn.example:3478?transport=udp".to_string(), "turns:turn.example:443?transport=tcp".to_string()]);
        assert!(s.origins.is_empty() && s.gateway.is_none());
        assert!(endpoints(&s).is_ok(), "always a spec the service accepts");
    }

    #[test]
    fn media_spec_caps_and_drops_a_bad_url() {
        let remote: Vec<String> = (1..=60).map(|i| format!("13.234.0.{i}")).collect();
        let s = media_spec(Some("ftp://lk.example"), &remote, &[]);
        assert!(s.media.is_none());
        assert_eq!(s.media_ips.len(), MAX_MEDIA_IPS);
        assert!(endpoints(&s).is_ok());
        assert_eq!(media_spec(None, &[], &[]), AllowSpec::default());
    }

    #[test]
    fn unknown_fields_are_refused() {
        assert!(serde_json::from_str::<AllowSpec>(r#"{"origins":[],"any":true}"#).is_err());
    }
}
