//! macOS: a pf anchor under `com.apple/` (evaluated by the stock /etc/pf.conf) and a launchd
//! daemon. Not yet tested on a real Mac (see THREAT-MODEL / network-lock-spec "macOS").

use serde_json::json;
use std::net::IpAddr;
use std::path::{Path, PathBuf};

use super::parse;
use super::unix::{interfaces, read, run};
use crate::hotspot::{NetworkFacts, WifiFacts};
use crate::observe::NetSnapshot;
use crate::rules::{render_pf, RuleSet, PF_ANCHOR};
use crate::service::{Firewall, Integrity, Probe};

pub use super::unix::{allowed_apps, connector, listen, Listener};

const PFCTL: &str = "/sbin/pfctl";
const NETSTAT: &str = "/usr/sbin/netstat";
const ARP: &str = "/usr/sbin/arp";
const LAUNCHCTL: &str = "/bin/launchctl";
const PLIST: &str = "/Library/LaunchDaemons/app.phoneproctor.netlock.plist";

pub fn exe_of(pid: u32) -> Option<PathBuf> {
    let mut buf = vec![0u8; libc::PROC_PIDPATHINFO_MAXSIZE as usize];
    let n = unsafe { libc::proc_pidpath(pid as libc::c_int, buf.as_mut_ptr() as *mut libc::c_void, buf.len() as u32) };
    (n > 0).then(|| PathBuf::from(String::from_utf8_lossy(&buf[..n as usize]).into_owned()))
}

pub fn supported() -> Result<(), String> {
    if Path::new(PFCTL).exists() { Ok(()) } else { Err("pfctl_missing".into()) }
}

#[derive(Default)]
pub struct PlatformFirewall {
    /// `pfctl -E` reference token, released with `pfctl -X` (pf stays on if something else enabled it).
    token: Option<String>,
    /// Rule count pf reported right after loading.
    loaded: Option<usize>,
}

impl PlatformFirewall {
    pub fn new() -> Self {
        Self::default()
    }
}

fn anchor_rules() -> Vec<String> {
    run(PFCTL, &["-a", PF_ANCHOR, "-s", "rules"], None).1.lines().filter(|l| !l.trim().is_empty()).map(String::from).collect()
}

fn pf_enabled() -> bool {
    run(PFCTL, &["-s", "info"], None).1.lines().any(|l| l.starts_with("Status: Enabled"))
}

impl Firewall for PlatformFirewall {
    fn apply(&mut self, rules: &RuleSet) -> Result<usize, String> {
        let (ok, _, err) = run(PFCTL, &["-a", PF_ANCHOR, "-f", "-"], Some(&render_pf(rules)));
        if !ok {
            return Err(format!("pf_error: {}", err.trim().chars().take(200).collect::<String>()));
        }
        if self.token.is_none() {
            let (_, out, err) = run(PFCTL, &["-E"], None);
            self.token = parse::pf_token(&err).or_else(|| parse::pf_token(&out));
        }
        // Connections opened before the lock must not live on through pf's state table.
        run(PFCTL, &["-F", "states"], None);
        let count = anchor_rules().len();
        self.loaded = Some(count);
        Ok(count)
    }

    fn remove(&mut self) -> Result<(), String> {
        run(PFCTL, &["-a", PF_ANCHOR, "-F", "all"], None);
        if let Some(token) = self.token.take() {
            run(PFCTL, &["-X", &token], None);
        }
        self.loaded = None;
        Ok(())
    }

    fn verify(&mut self, _rules: &RuleSet) -> Integrity {
        let present = anchor_rules().len();
        let expected = self.loaded.unwrap_or(0);
        if !pf_enabled() {
            return Integrity::Missing(json!({"pf": "disabled"}));
        }
        if present == expected {
            Integrity::Intact
        } else if present < expected {
            Integrity::Missing(json!({"expected": expected, "present": present}))
        } else {
            Integrity::Modified(json!({"expected": expected, "present": present, "modified": true}))
        }
    }
}

pub fn cleanup() -> Result<(), String> {
    run(PFCTL, &["-a", PF_ANCHOR, "-F", "all"], None);
    Ok(())
}

pub struct PlatformProbe;

impl Probe for PlatformProbe {
    fn dns_servers(&self) -> Vec<IpAddr> {
        parse::resolv_conf(&read("/etc/resolv.conf"))
    }

    fn snapshot(&self) -> NetSnapshot {
        NetSnapshot {
            interfaces: interfaces().into_iter().map(|(n, _)| n).collect(),
            routes: parse::netstat_rn(&run(NETSTAT, &["-rn"], None).1).into_iter().collect(),
        }
    }

    /// The SSID needs CoreWLAN and Location Services on current macOS; it is not read here, so the
    /// server falls back to the gateway subnet and the phone's own report.
    fn network_facts(&self) -> NetworkFacts {
        let ifaces = interfaces();
        let routes = parse::netstat_rn(&run(NETSTAT, &["-rn"], None).1);
        let default = routes.iter().find(|r| r.prefix == "0.0.0.0/0");
        let mut facts = NetworkFacts::default();
        if let Some(route) = default {
            let address = ifaces.iter().find(|(n, _)| *n == route.interface).and_then(|(_, a)| *a);
            facts.wifi = WifiFacts { connected: route.interface == "en0", ssid: None, bssid: None, gateway: route.gateway.clone(), interface: Some(route.interface.clone()), address };
        }
        facts.neighbors = parse::arp_an(&run(ARP, &["-an"], None).1);
        facts
    }
}

pub fn install(exe: &Path) -> Result<(), String> {
    let plist = format!(
        "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<!DOCTYPE plist PUBLIC \"-//Apple//DTD PLIST 1.0//EN\" \"http://www.apple.com/DTDs/PropertyList-1.0.dtd\">\n\
         <plist version=\"1.0\"><dict><key>Label</key><string>app.phoneproctor.netlock</string>\
         <key>ProgramArguments</key><array><string>{}</string><string>--run</string></array>\
         <key>RunAtLoad</key><true/><key>KeepAlive</key><true/></dict></plist>\n",
        exe.display()
    );
    std::fs::write(PLIST, plist).map_err(|e| e.to_string())?;
    let (ok, _, err) = run(LAUNCHCTL, &["bootstrap", "system", PLIST], None);
    if ok { Ok(()) } else { Err(err) }
}

pub fn uninstall() -> Result<(), String> {
    run(LAUNCHCTL, &["bootout", "system", PLIST], None);
    let _ = std::fs::remove_file(PLIST);
    cleanup()
}
