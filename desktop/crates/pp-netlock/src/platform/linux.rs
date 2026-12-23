//! Linux: an nftables table (`inet phoneproctor_netlock`) and a systemd unit.
//!
//! nftables evaluates every base chain on a hook, and a drop in any of them is final, so another
//! table's `accept` (ufw, firewalld, Docker) cannot override the lock; removing or editing the
//! table is detected within 5 s and undone.

use serde_json::json;
use std::net::IpAddr;
use std::path::{Path, PathBuf};

use super::parse;
use super::unix::{find_tool, interfaces, read, run};
use crate::hotspot::{NetworkFacts, WifiFacts};
use crate::observe::{NetSnapshot, Route};
use crate::rules::{nft_delete, nft_expected_shape, nft_parse_shape, render_nft, RuleSet, NFT_TABLE};
use crate::service::{Firewall, Integrity, Probe};

pub use super::unix::{allowed_apps, connector, listen, Listener};

const NFT: &[&str] = &["/usr/sbin/nft", "/sbin/nft", "/usr/bin/nft"];
const IP: &[&str] = &["/usr/sbin/ip", "/sbin/ip", "/usr/bin/ip", "/bin/ip"];
const IW: &[&str] = &["/usr/sbin/iw", "/sbin/iw", "/usr/bin/iw"];
const SYSTEMCTL: &[&str] = &["/usr/bin/systemctl", "/bin/systemctl"];
pub const UNIT_NAME: &str = "phone-proctor-netlock.service";
const UNIT_PATH: &str = "/etc/systemd/system/phone-proctor-netlock.service";

pub fn exe_of(pid: u32) -> Option<PathBuf> {
    std::fs::read_link(format!("/proc/{pid}/exe")).ok()
}

pub fn supported() -> Result<(), String> {
    find_tool(NFT).map(|_| ()).ok_or_else(|| "nft_missing".to_string())
}

#[derive(Default)]
pub struct PlatformFirewall;

impl PlatformFirewall {
    pub fn new() -> Self {
        PlatformFirewall
    }
}

fn nft(script: &str) -> Result<(), String> {
    let tool = find_tool(NFT).ok_or("nft_missing")?;
    let (ok, _, err) = run(tool, &["-f", "-"], Some(script));
    if ok { Ok(()) } else { Err(format!("nft_error: {}", err.trim().chars().take(200).collect::<String>())) }
}

impl Firewall for PlatformFirewall {
    fn apply(&mut self, rules: &RuleSet) -> Result<usize, String> {
        nft(&render_nft(rules))?;
        let shape = nft_expected_shape(rules);
        Ok(shape.output_rules + shape.input_rules + 1)
    }

    fn remove(&mut self) -> Result<(), String> {
        nft(&nft_delete())
    }

    fn verify(&mut self, rules: &RuleSet) -> Integrity {
        let expected = nft_expected_shape(rules);
        let Some(tool) = find_tool(NFT) else { return Integrity::Missing(json!({"nft": "missing"})) };
        let (_, out, _) = run(tool, &["-j", "list", "table", "inet", NFT_TABLE], None);
        let Some(present) = nft_parse_shape(&out) else {
            return Integrity::Missing(json!({"table": "absent", "expected_rules": expected.output_rules + expected.input_rules}));
        };
        if present == expected {
            return Integrity::Intact;
        }
        let detail = json!({
            "expected": {"output": expected.output_rules, "input": expected.input_rules, "forward_drop": expected.forward_drop, "sets": expected.sets},
            "present": {"output": present.output_rules, "input": present.input_rules, "forward": present.forward_rules, "forward_drop": present.forward_drop, "sets": present.sets},
        });
        let fewer = present.output_rules < expected.output_rules || present.input_rules < expected.input_rules
            || present.sets.iter().zip(&expected.sets).any(|(p, e)| p.1 < e.1) || !present.forward_drop;
        if fewer && present.output_rules <= expected.output_rules && present.input_rules <= expected.input_rules && present.forward_rules == 0 {
            Integrity::Missing(detail)
        } else {
            let mut detail = detail;
            detail["modified"] = json!(true);
            Integrity::Modified(detail)
        }
    }
}

/// `--release`: remove the table whether or not a service is running.
pub fn cleanup() -> Result<(), String> {
    if find_tool(NFT).is_none() {
        return Ok(());
    }
    nft(&nft_delete())
}

pub struct PlatformProbe;

impl Probe for PlatformProbe {
    fn dns_servers(&self) -> Vec<IpAddr> {
        let mut all = parse::resolv_conf(&read("/etc/resolv.conf"));
        all.extend(parse::resolv_conf(&read("/run/systemd/resolve/resolv.conf")));
        all.sort();
        all.dedup();
        all
    }

    /// With systemd-resolved's stub (127.0.0.53) as the only resolver, programs resolve through it
    /// and only resolved itself needs the upstream servers: limit port 53 to its user, so nothing
    /// else can tunnel through DNS.
    fn dns_uid(&self) -> Option<u32> {
        let configured = parse::resolv_conf(&read("/etc/resolv.conf"));
        let stub_only = !configured.is_empty() && configured.iter().all(|ip| ip.is_loopback());
        if !stub_only {
            return None;
        }
        let name = std::ffi::CString::new("systemd-resolve").ok()?;
        let pw = unsafe { libc::getpwnam(name.as_ptr()) };
        (!pw.is_null()).then(|| unsafe { (*pw).pw_uid })
    }

    fn snapshot(&self) -> NetSnapshot {
        let mut routes: Vec<Route> = parse::proc_route(&read("/proc/net/route"));
        routes.extend(parse::proc_ipv6_route(&read("/proc/net/ipv6_route")));
        NetSnapshot { interfaces: interfaces().into_iter().map(|(n, _)| n).collect(), routes: routes.into_iter().collect() }
    }

    fn network_facts(&self) -> NetworkFacts {
        let ifaces = interfaces();
        let wifi_if = ifaces.iter().find(|(n, _)| Path::new(&format!("/sys/class/net/{n}/wireless")).exists() || Path::new(&format!("/sys/class/net/{n}/phy80211")).exists());
        let mut facts = NetworkFacts::default();
        let counters = |name: &str| -> (u64, u64) {
            let get = |what: &str| read(&format!("/sys/class/net/{name}/statistics/{what}")).trim().parse::<u64>().unwrap_or(0);
            (get("rx_bytes"), get("tx_bytes"))
        };
        match wifi_if {
            Some((name, address)) => {
                let (connected, ssid, bssid) = match find_tool(IW) {
                    Some(iw) => parse::iw_link(&run(iw, &["dev", name, "link"], None).1),
                    None => (read(&format!("/sys/class/net/{name}/operstate")).trim() == "up", None, None),
                };
                facts.wifi = WifiFacts { connected, ssid, bssid, gateway: parse::proc_route_gateway(&read("/proc/net/route"), name), interface: Some(name.clone()), address: *address };
                (facts.rx_bytes, facts.tx_bytes) = counters(name);
            }
            None => {
                for (name, _) in &ifaces {
                    let (rx, tx) = counters(name);
                    facts.rx_bytes += rx;
                    facts.tx_bytes += tx;
                }
            }
        }
        if let Some(ip) = find_tool(IP) {
            facts.neighbors = parse::ip_neigh_json(&run(ip, &["-j", "neigh", "show"], None).1);
        }
        facts
    }
}

/// Register and start the systemd unit (run as root by the package's postinst).
pub fn install(exe: &Path) -> Result<(), String> {
    let exe = exe.display();
    let unit = format!(
        "[Unit]\nDescription=Phone-Proctor Network Lock\nAfter=network-pre.target\nWants=network-pre.target\n\n\
         [Service]\nType=simple\nExecStartPre={exe} --release\nExecStart={exe} --run\nExecStopPost={exe} --release\n\
         Restart=always\nRestartSec=2\nProtectHome=yes\nPrivateTmp=yes\n\n[Install]\nWantedBy=multi-user.target\n"
    );
    std::fs::write(UNIT_PATH, unit).map_err(|e| e.to_string())?;
    let systemctl = find_tool(SYSTEMCTL).ok_or("systemctl_missing")?;
    run(systemctl, &["daemon-reload"], None);
    let (ok, _, err) = run(systemctl, &["enable", "--now", UNIT_NAME], None);
    if ok { Ok(()) } else { Err(err) }
}

pub fn uninstall() -> Result<(), String> {
    if let Some(systemctl) = find_tool(SYSTEMCTL) {
        run(systemctl, &["disable", "--now", UNIT_NAME], None);
        let _ = std::fs::remove_file(UNIT_PATH);
        run(systemctl, &["daemon-reload"], None);
    }
    cleanup()
}
