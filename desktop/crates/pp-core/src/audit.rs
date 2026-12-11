//! The running-app and device audit as integrity hints: the facts pp-sysaudit collects (the old
//! Python app's master: network/advanced_monitor.py, screen/proctor_thread.py,
//! screen/hardware_monitor.py), reduced to what the server needs (docs/desktop-app/integrity-audit-spec.md).
//!
//! What it reports, every hint cycle (about 15 s, while the candidate is taking the exam and has
//! agreed to the integrity notice laptop.integrity.v2):
//!
//! - every running app's image, checked for a valid code signature (Windows: Authenticode, embedded
//!   or by a Windows catalog for inbox binaries; macOS: codesign) and the signer's name; apps that
//!   are unsigned, carry a broken signature or are signed by a publisher outside
//!   [`TRUSTED_SIGNERS`] are listed by app name, signature state, publisher and the category of the
//!   folder they run from (never the path itself, never a window title);
//! - apps on the block list ([`BLOCKLIST`]: browsers, chat and meeting apps, AI assistants, remote
//!   access and keyboard/mouse sharing, recorders, script engines, virtual-machine guest tools),
//!   with whether they show a window and hold internet connections; a shell that started this app
//!   (a terminal in development) is left out;
//! - established TCP connections on remote-desktop ports ([`REMOTE_PORTS`]);
//! - Bluetooth, virtual and loopback audio devices, capture cards, USB and removable drives, and
//!   the number of active display outputs (a mirrored display counts).

pub use pp_sysaudit::*;

use serde_json::{json, Map, Value};
use std::collections::{BTreeMap, BTreeSet, HashMap};

/// The hint fields this module fills (integrity::FIELDS).
pub const FIELDS: [&str; 8] =
    ["display_targets", "untrusted_processes", "blocked_apps", "script_engines", "remote_connections", "audio_devices", "capture_devices", "usb_storage"];

/// The hint fields from one audit's facts (see [`FIELDS`]), plus `process_summary` (counts, sent
/// with every hint but not compared for changes, like the old app's periodic process snapshot).
pub fn hint_fields(facts: &Facts) -> (Map<String, Value>, Vec<String>) {
    let mut out = Map::new();
    let mut errors = Vec::new();
    let mut fail = |out: &mut Map<String, Value>, fields: &[&str], error: &str| {
        for field in fields {
            out.insert((*field).into(), json!(crate::integrity::UNKNOWN));
        }
        errors.push(crate::integrity::bounded_text(&format!("{}: {error}", fields.join(","))));
    };

    match &facts.display_targets {
        Ok(n) => {
            out.insert("display_targets".into(), json!(n));
        }
        Err(e) => fail(&mut out, &["display_targets"], e),
    }

    match &facts.processes {
        Err(e) => fail(&mut out, &["untrusted_processes", "blocked_apps", "script_engines", "remote_connections"], e),
        Ok(processes) => {
            let (own, _) = lineage(processes, facts.me);
            let names: HashMap<u32, &str> = processes.iter().map(|p| (p.pid, p.name.as_str())).collect();
            let conns = facts.connections.as_ref().ok();
            let mut per_pid: HashMap<u32, u32> = HashMap::new();
            for c in conns.into_iter().flatten().filter(|c| !c.loopback) {
                *per_pid.entry(c.pid).or_default() += 1;
            }

            // Untrusted images: one row per (name, status, signer, location), worst first.
            let mut untrusted: BTreeSet<(u8, String, &'static str, String, &'static str)> = BTreeSet::new();
            let mut summary: BTreeMap<&'static str, u64> = BTreeMap::new();
            for p in processes.iter().filter(|p| !own.contains(&p.pid) && p.pid != 0) {
                *summary.entry("total").or_default() += 1;
                let key = match p.signature.untrusted() {
                    None if p.signature.status == SignatureStatus::Valid => "trusted",
                    None => "unverified",
                    Some((_, status)) => status,
                };
                *summary.entry(key).or_default() += 1;
                if let Some((rank, status)) = p.signature.untrusted() {
                    let signer = p.signature.signer.as_deref().map(|s| bounded(s, MAX_SIGNER)).unwrap_or_default();
                    untrusted.insert((rank, bounded(&p.name, MAX_NAME), status, signer, p.location.as_str()));
                }
            }
            let untrusted: Vec<Value> = untrusted
                .into_iter()
                .take(MAX_LIST)
                .map(|(_, name, status, signer, location)| {
                    let mut row = json!({"name": name, "status": status, "location": location});
                    if !signer.is_empty() {
                        row["signer"] = json!(signer);
                    }
                    row
                })
                .collect();
            out.insert("untrusted_processes".into(), Value::Array(untrusted));
            out.insert("process_summary".into(), json!(summary));

            // Blocked apps (script engines separately): one row per (name, category).
            let mut blocked: BTreeMap<(String, Category), (bool, u32)> = BTreeMap::new();
            let mut scripts: BTreeSet<String> = BTreeSet::new();
            for app in blocked_from(processes, facts.me) {
                if app.category == Category::Script {
                    scripts.insert(app.name.to_lowercase());
                    continue;
                }
                let entry = blocked.entry((app.name.to_lowercase(), app.category)).or_default();
                entry.0 |= app.has_window;
                entry.1 += per_pid.get(&app.pid).copied().unwrap_or(0);
            }
            let blocked: Vec<Value> = blocked
                .into_iter()
                .take(MAX_LIST)
                .map(|((name, category), (window, connections))| {
                    let mut row = json!({"name": name, "category": category.as_str(), "has_window": window});
                    if conns.is_some() {
                        row["connections"] = json!(connections);
                    }
                    row
                })
                .collect();
            out.insert("blocked_apps".into(), Value::Array(blocked));
            out.insert("script_engines".into(), json!(scripts.into_iter().take(MAX_DEVICES).collect::<Vec<_>>()));

            match &facts.connections {
                Err(e) => fail(&mut out, &["remote_connections"], e),
                Ok(list) => {
                    let mut rows: BTreeSet<(String, u16, &'static str, &'static str)> = BTreeSet::new();
                    for c in list.iter().filter(|c| !c.loopback && !own.contains(&c.pid)) {
                        let (port, inbound) = if let Some(p) = REMOTE_PORTS.iter().find(|(p, _)| *p == c.local_port) {
                            (p, true)
                        } else if let Some(p) = REMOTE_PORTS.iter().find(|(p, _)| *p == c.remote_port) {
                            (p, false)
                        } else {
                            continue;
                        };
                        let process = names.get(&c.pid).map(|n| bounded(&n.to_lowercase(), MAX_NAME)).unwrap_or_else(|| crate::integrity::UNKNOWN.into());
                        rows.insert((process, port.0, port.1, if inbound { "inbound" } else { "outbound" }));
                    }
                    let rows: Vec<Value> = rows
                        .into_iter()
                        .take(MAX_DEVICES)
                        .map(|(process, port, protocol, direction)| json!({"process": process, "port": port, "protocol": protocol, "direction": direction}))
                        .collect();
                    out.insert("remote_connections".into(), Value::Array(rows));
                }
            }
        }
    }

    match &facts.audio {
        Err(e) => fail(&mut out, &["audio_devices"], e),
        Ok(list) => {
            out.insert("audio_devices".into(), json!(classify_audio(list)));
        }
    }
    match &facts.capture {
        Err(e) => fail(&mut out, &["capture_devices"], e),
        Ok(list) => {
            out.insert("capture_devices".into(), json!(capture_cards(list)));
        }
    }
    match &facts.storage {
        Err(e) => fail(&mut out, &["usb_storage"], e),
        Ok(list) => {
            let names: BTreeSet<String> = list.iter().map(|d| bounded(&d.name, MAX_NAME)).filter(|n| !n.is_empty()).collect();
            out.insert("usb_storage".into(), json!(names.into_iter().take(MAX_DEVICES).collect::<Vec<_>>()));
        }
    }
    (out, errors)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn p(pid: u32, ppid: u32, name: &str) -> Proc {
        Proc { pid, ppid, name: name.into(), created: Some(pid as u64), path: None, location: Location::Unknown, original_name: None, signature: Signature::UNKNOWN, has_window: false }
    }
    fn signed(mut proc: Proc, status: SignatureStatus, signer: Option<&str>) -> Proc {
        proc.signature = Signature { status, signer: signer.map(str::to_owned), catalog: false };
        proc
    }
    fn at(mut proc: Proc, location: Location) -> Proc {
        proc.location = location;
        proc
    }

    fn facts(processes: Vec<Proc>, connections: Vec<Conn>) -> Facts {
        Facts {
            me: 30,
            processes: Ok(processes),
            connections: Ok(connections),
            audio: Ok(vec![]),
            capture: Ok(vec![]),
            storage: Ok(vec![]),
            display_targets: Ok(1),
        }
    }

    #[test]
    fn hint_fields_report_untrusted_blocked_scripts_and_remote_connections() {
        let procs = vec![
            signed(p(1, 0, "explorer.exe"), SignatureStatus::Valid, Some("Microsoft Windows")),
            at(signed(p(5, 1, "helper.exe"), SignatureStatus::Unsigned, None), Location::UserProfile),
            at(signed(p(6, 1, "helper.exe"), SignatureStatus::Unsigned, None), Location::UserProfile),
            at(signed(p(7, 1, "patched.exe"), SignatureStatus::Invalid, Some("Contoso")), Location::Temp),
            at(signed(p(8, 1, "zoom.exe"), SignatureStatus::Valid, Some("Zoom Video Communications, Inc.")), Location::ProgramFiles),
            signed(p(9, 1, "mstsc.exe"), SignatureStatus::Valid, Some("Microsoft Windows")),
            signed(p(11, 1, "powershell.exe"), SignatureStatus::Valid, Some("Microsoft Windows")),
            signed(p(30, 1, "phone-proctor-exam.exe"), SignatureStatus::Unsigned, None),
            p(12, 1, "System Idle"),
        ];
        let conns = vec![
            Conn { pid: 8, local_port: 50000, remote_port: 443, loopback: false },
            Conn { pid: 8, local_port: 50001, remote_port: 443, loopback: false },
            Conn { pid: 8, local_port: 50002, remote_port: 8080, loopback: true },
            Conn { pid: 9, local_port: 50003, remote_port: 3389, loopback: false },
            Conn { pid: 1, local_port: 5900, remote_port: 61000, loopback: false },
            Conn { pid: 30, local_port: 50004, remote_port: 5938, loopback: false },
        ];
        let (out, errors) = hint_fields(&facts(procs, conns));
        assert!(errors.is_empty(), "{errors:?}");
        assert_eq!(
            out["untrusted_processes"],
            json!([
                {"name": "helper.exe", "status": "unsigned", "location": "user_profile"},
                {"name": "patched.exe", "status": "invalid", "signer": "Contoso", "location": "temp"},
                {"name": "zoom.exe", "status": "untrusted_signer", "signer": "Zoom Video Communications, Inc.", "location": "program_files"},
            ]),
            "unsigned first, one row per image, never this app, never a path"
        );
        assert_eq!(
            out["blocked_apps"],
            json!([
                {"name": "mstsc.exe", "category": "remote", "has_window": false, "connections": 1},
                {"name": "zoom.exe", "category": "chat", "has_window": false, "connections": 2},
            ])
        );
        assert_eq!(out["script_engines"], json!(["powershell.exe"]));
        assert_eq!(
            out["remote_connections"],
            json!([
                {"process": "explorer.exe", "port": 5900, "protocol": "vnc", "direction": "inbound"},
                {"process": "mstsc.exe", "port": 3389, "protocol": "rdp", "direction": "outbound"},
            ]),
            "loopback and this app's own connections are not reported"
        );
        assert_eq!(out["process_summary"]["unsigned"], 2);
        assert_eq!(out["process_summary"]["trusted"], 3);
        assert_eq!(out["display_targets"], 1);
    }

    #[test]
    fn a_failed_probe_is_unknown_never_clean() {
        let mut f = facts(vec![p(1, 0, "explorer.exe")], vec![]);
        f.connections = Err("denied".into());
        f.audio = Err("no setupapi".into());
        f.display_targets = Err("nope".into());
        let (out, errors) = hint_fields(&f);
        assert_eq!(out["remote_connections"], "unknown");
        assert_eq!(out["audio_devices"], "unknown");
        assert_eq!(out["display_targets"], "unknown");
        assert_eq!(out["blocked_apps"], json!([]));
        assert_eq!(errors.len(), 3);
        f.processes = Err("snapshot".into());
        let (out, _) = hint_fields(&f);
        for field in ["untrusted_processes", "blocked_apps", "script_engines", "remote_connections"] {
            assert_eq!(out[field], "unknown", "{field}");
        }
        // Without the connection table a blocked app's connection count is left out, not 0.
        let mut f = facts(vec![p(8, 1, "zoom.exe")], vec![]);
        f.connections = Err("denied".into());
        assert_eq!(hint_fields(&f).0["blocked_apps"], json!([{"name": "zoom.exe", "category": "chat", "has_window": false}]));
    }

    #[test]
    fn ai_and_vm_apps_are_blocked_apps_with_their_category() {
        let procs = vec![p(1, 0, "explorer.exe"), p(5, 1, "ChatGPT.exe"), p(6, 1, "vmtoolsd.exe"), p(7, 1, "barrierd.exe")];
        let (out, _) = hint_fields(&facts(procs, vec![]));
        assert_eq!(
            out["blocked_apps"],
            json!([
                {"name": "barrierd.exe", "category": "remote", "has_window": false, "connections": 0},
                {"name": "chatgpt.exe", "category": "ai", "has_window": false, "connections": 0},
                {"name": "vmtoolsd.exe", "category": "vm", "has_window": false, "connections": 0},
            ])
        );
    }

    #[test]
    fn worst_case_hints_fit_the_event_limit() {
        // Every list at its bound with the longest names: the INTEGRITY_HINT payload stays far
        // below the server's 16 KiB event limit.
        let long = "x".repeat(500);
        let mut procs = Vec::new();
        for i in 0..200u32 {
            let name = format!("{i}{long}.exe");
            procs.push(at(signed(p(100 + i, 1, &name), SignatureStatus::Invalid, Some(&long)), Location::UserProfile));
            procs.push(signed(p(1000 + i, 1, &format!("chrome{i}")), SignatureStatus::Valid, Some("Google LLC")));
        }
        for (i, name) in ["chrome", "discord", "obs64", "cmd", "powershell", "pwsh", "wscript", "cscript", "mshta", "zoom", "slack", "teams", "msedge", "firefox", "opera", "brave", "vivaldi", "skype", "telegram", "whatsapp", "signal", "viber", "chatgpt", "claude", "vmtoolsd"].iter().enumerate() {
            procs.push(p(5000 + i as u32, 1, &format!("{name}.exe")));
        }
        let conns: Vec<Conn> = (0..200u16).map(|i| Conn { pid: 100 + i as u32, local_port: 1000 + i, remote_port: 3389, loopback: false }).collect();
        let mut f = facts(procs, conns);
        let devs: Vec<Device> = (0..50).map(|i| Device { name: format!("VB-Audio Elgato {i}{long}"), enumerator: "ROOT".into() }).collect();
        f.audio = Ok(devs.clone());
        f.capture = Ok(devs.clone());
        f.storage = Ok(devs);
        let (out, _) = hint_fields(&f);
        let mut hints = crate::integrity::unknown_snapshot("x");
        for (k, v) in out {
            hints[k] = v;
        }
        let payload = json!({"event_type": "INTEGRITY_HINT", "capability": "workspace", "hints": hints, "changed": crate::integrity::FIELDS, "observed_at": 1.0});
        let bytes = serde_json::to_vec(&payload).unwrap().len();
        assert!(bytes < 12 * 1024, "{bytes} bytes");
    }
}
