//! Running-app and device audit: the facts the old Python app collected (master:
//! network/advanced_monitor.py, screen/proctor_thread.py, screen/hardware_monitor.py), collected
//! natively and reported as integrity hints (docs/desktop-app/integrity-audit-spec.md).
//!
//! What it reports, every hint cycle (about 15 s, while the candidate is taking the exam and has
//! agreed to the integrity notice):
//!
//! - every running app's image, checked for a valid Authenticode signature (embedded, or a
//!   Windows catalog for inbox binaries) and the signer's name; apps that are unsigned, carry a
//!   broken signature or are signed by a publisher outside [`TRUSTED_SIGNERS`] are listed;
//! - apps on the block list ([`BLOCKLIST`]: browsers, chat and meeting apps, remote access,
//!   recorders and streaming, script engines), with whether they show a window and hold internet
//!   connections; script engines that started this app (a terminal in development) are left out;
//! - established TCP connections on remote-desktop ports ([`REMOTE_PORTS`]);
//! - Bluetooth, virtual and loopback audio devices, capture cards, USB and removable drives, and
//!   the number of active display outputs (a mirrored display counts).
//!
//! Collection only: no process is touched, nothing is blocked, no packet is read, and nothing
//! here decides anything. The server turns these facts into review findings. Windows collects
//! everything with native APIs (no PowerShell, WMI, `wmic` or any other subprocess, so no window
//! ever flashes). macOS and Linux report app names and categories; their signature status is
//! `unknown` (see the spec).

use serde::Serialize;
use serde_json::{json, Map, Value};
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};

/// The kinds of app the old app's block list named (proctor_thread.py `blocklist`,
/// advanced_monitor.py `BLACKLIST_PROCESSES` and the script engines).
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Category {
    Browser,
    Chat,
    Remote,
    Recorder,
    Script,
}

impl Category {
    pub fn as_str(self) -> &'static str {
        match self {
            Category::Browser => "browser",
            Category::Chat => "chat",
            Category::Remote => "remote",
            Category::Recorder => "recorder",
            Category::Script => "script",
        }
    }
}

/// Image names (lower case, without `.exe`) and their category. A trailing `*` matches a prefix.
/// Matched against the running image's file name and its version resource's original file name,
/// so renaming `chrome.exe` does not hide it.
pub const BLOCKLIST: &[(&str, Category)] = &[
    // Browsers. The exam's own engine (msedgewebview2) is never one (NOT_BLOCKED).
    ("chrome", Category::Browser),
    ("google chrome", Category::Browser),
    ("chromium", Category::Browser),
    ("msedge", Category::Browser),
    ("microsoft edge", Category::Browser),
    ("firefox", Category::Browser),
    ("brave", Category::Browser),
    ("brave browser", Category::Browser),
    ("opera", Category::Browser),
    ("opera_gx", Category::Browser),
    ("vivaldi", Category::Browser),
    ("iexplore", Category::Browser),
    ("arc", Category::Browser),
    ("librewolf", Category::Browser),
    ("waterfox", Category::Browser),
    ("safari", Category::Browser),
    // Chat and meetings.
    ("discord", Category::Chat),
    ("telegram", Category::Chat),
    ("whatsapp", Category::Chat),
    ("zoom", Category::Chat),
    ("zoom.us", Category::Chat),
    ("skype", Category::Chat),
    ("teams", Category::Chat),
    ("ms-teams", Category::Chat),
    ("slack", Category::Chat),
    ("signal", Category::Chat),
    ("viber", Category::Chat),
    ("wechat", Category::Chat),
    ("line", Category::Chat),
    ("messenger", Category::Chat),
    ("element", Category::Chat),
    ("webex", Category::Chat),
    ("ciscocollabhost", Category::Chat),
    ("gotomeeting", Category::Chat),
    // Remote access (also reported as `remote_tools`).
    ("anydesk", Category::Remote),
    ("teamviewer*", Category::Remote),
    ("rustdesk", Category::Remote),
    ("parsec*", Category::Remote),
    ("remoting_host", Category::Remote),
    ("ultraviewer*", Category::Remote),
    ("splashtop*", Category::Remote),
    ("srserver", Category::Remote),
    ("winvnc*", Category::Remote),
    ("vncserver*", Category::Remote),
    ("vncviewer*", Category::Remote),
    ("tvnserver", Category::Remote),
    ("ammyy*", Category::Remote),
    ("supremo*", Category::Remote),
    ("mstsc", Category::Remote),
    ("msra", Category::Remote),
    ("quickassist", Category::Remote),
    // Recording and streaming.
    ("obs64", Category::Recorder),
    ("obs32", Category::Recorder),
    ("obs", Category::Recorder),
    ("streamlabs obs", Category::Recorder),
    ("xsplit*", Category::Recorder),
    ("bandicam*", Category::Recorder),
    ("camtasia*", Category::Recorder),
    ("camrec*", Category::Recorder),
    ("fraps", Category::Recorder),
    ("sharex", Category::Recorder),
    ("loom", Category::Recorder),
    ("snagit*", Category::Recorder),
    ("screenrec", Category::Recorder),
    ("vlc", Category::Recorder),
    // Script engines (advanced_monitor.py).
    ("cmd", Category::Script),
    ("powershell", Category::Script),
    ("powershell_ise", Category::Script),
    ("pwsh", Category::Script),
    ("wscript", Category::Script),
    ("cscript", Category::Script),
    ("mshta", Category::Script),
    ("autohotkey*", Category::Script),
    ("autoit3*", Category::Script),
    ("osascript", Category::Script),
];

/// Never on the block list, whatever the matching says.
pub const NOT_BLOCKED: &[&str] = &["msedgewebview2", "phone-proctor-exam", "phone-proctor"];

/// Publishers the old app trusted (advanced_monitor.py TRUSTED_SIGNERS) plus the chip makers'
/// legal names. A signer counts as trusted when its name starts with one of these.
pub const TRUSTED_SIGNERS: &[&str] = &[
    "microsoft", "google", "mozilla", "brave", "opera", "nvidia", "intel", "amd", "advanced micro devices", "apple", "realtek", "qualcomm",
];

/// Remote-desktop ports (advanced_monitor.py SUSPICIOUS_PORTS 3389/5900, plus TeamViewer and AnyDesk).
pub const REMOTE_PORTS: &[(u16, &str)] = &[(3389, "rdp"), (5900, "vnc"), (5901, "vnc"), (5938, "teamviewer"), (6568, "anydesk"), (7070, "anydesk")];

/// Audio device names that mean a virtual cable or a loopback ("stereo mix") input
/// (hardware_monitor.py blacklist_audio, without the generic "headset"/"wireless", which wired
/// headsets also use).
pub const VIRTUAL_AUDIO: &[&str] = &[
    "vb-audio", "voicemeeter", "cable input", "cable output", "virtual cable", "virtual audio", "virtual mic", "blackhole", "soundflower", "loopback",
];
pub const LOOPBACK_AUDIO: &[&str] = &["stereo mix", "what u hear", "wave out mix", "what you hear"];
pub const BLUETOOTH_AUDIO: &[&str] = &["bluetooth", "hands-free", "handsfree", "airpods", "galaxy buds", " a2dp", "bt audio"];
/// Capture cards and HDMI grabbers (hardware_monitor.py blacklist_video, without the virtual
/// cameras, which `virtual_cameras` reports).
pub const CAPTURE_NAMES: &[&str] = &["elgato", "avermedia", "blackmagic", "magewell", "cam link", "game capture", "hdmi capture", "video capture", "capture card", "usb video", "usb3 video", "decklink"];

pub const MAX_LIST: usize = 20;
pub const MAX_DEVICES: usize = 10;
pub const MAX_NAME: usize = 60;
pub const MAX_SIGNER: usize = 80;

/// The hint fields this module fills (integrity::FIELDS).
pub const FIELDS: [&str; 8] =
    ["display_targets", "untrusted_processes", "blocked_apps", "script_engines", "remote_connections", "audio_devices", "capture_devices", "usb_storage"];

fn bounded(value: &str, max: usize) -> String {
    value.chars().filter(|c| !c.is_control()).take(max).collect()
}

/// The image name in lower case without directory or `.exe`.
pub fn stem(name: &str) -> String {
    let base = name.rsplit(['\\', '/']).next().unwrap_or(name).trim().to_lowercase();
    base.strip_suffix(".exe").map(str::to_owned).unwrap_or(base)
}

fn matches(pattern: &str, stem: &str) -> bool {
    match pattern.strip_suffix('*') {
        Some(prefix) => stem.starts_with(prefix),
        None => stem == pattern,
    }
}

/// The block-list category of an image name (or of its original file name).
pub fn classify(name: &str, original: Option<&str>) -> Option<Category> {
    let candidates: Vec<String> = std::iter::once(stem(name)).chain(original.map(stem)).filter(|s| !s.is_empty()).collect();
    if candidates.iter().any(|s| NOT_BLOCKED.contains(&s.as_str())) {
        return None;
    }
    for candidate in &candidates {
        if let Some((_, category)) = BLOCKLIST.iter().find(|(pattern, _)| matches(pattern, candidate)) {
            return Some(*category);
        }
    }
    None
}

pub fn trusted_signer(signer: &str) -> bool {
    let lower = signer.trim().to_lowercase();
    TRUSTED_SIGNERS.iter().any(|vendor| lower.starts_with(vendor))
}

/// The state of an image's signature.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum SignatureStatus {
    /// A valid signature (embedded or by a Windows catalog) chaining to a trusted root.
    Valid,
    /// No signature at all.
    Unsigned,
    /// A signature that does not verify (altered file, untrusted root, revoked or distrusted).
    Invalid,
    /// Not checked: no access to the image, not a file, or a platform without the check.
    Unknown,
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct Signature {
    pub status: SignatureStatus,
    pub signer: Option<String>,
    /// Signed by a Windows catalog rather than in the file itself.
    pub catalog: bool,
}

impl Signature {
    pub const UNKNOWN: Signature = Signature { status: SignatureStatus::Unknown, signer: None, catalog: false };
}

/// One running process.
#[derive(Debug, Clone, PartialEq)]
pub struct Proc {
    pub pid: u32,
    pub ppid: u32,
    pub name: String,
    /// Process creation time (100 ns ticks or any monotonic unit), to tell a parent from a reused pid.
    pub created: Option<u64>,
    pub path: Option<String>,
    pub original_name: Option<String>,
    pub signature: Signature,
    pub has_window: bool,
}

/// One established TCP connection (addresses are never kept).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Conn {
    pub pid: u32,
    pub local_port: u16,
    pub remote_port: u16,
    pub loopback: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Device {
    pub name: String,
    /// PnP enumerator (BTHENUM, USB, ROOT, SWD…) when known.
    pub enumerator: String,
}

/// Everything one audit cycle collected. Each probe can fail on its own; a failed probe reports
/// `unknown`, never a guessed clean value.
#[derive(Debug, Clone)]
pub struct Facts {
    pub me: u32,
    pub processes: Result<Vec<Proc>, String>,
    pub connections: Result<Vec<Conn>, String>,
    pub audio: Result<Vec<Device>, String>,
    pub capture: Result<Vec<Device>, String>,
    pub storage: Result<Vec<Device>, String>,
    pub display_targets: Result<u32, String>,
}

/// This app's own processes (itself and everything it started, e.g. WebView2 helpers) and the
/// chain of processes that started it (a terminal during development). A parent pid whose process
/// started after its child is a reused pid, not the parent.
pub fn lineage(processes: &[Proc], me: u32) -> (HashSet<u32>, HashSet<u32>) {
    let by_pid: HashMap<u32, &Proc> = processes.iter().map(|p| (p.pid, p)).collect();
    let parent_of = |p: &Proc| -> Option<u32> {
        let parent = by_pid.get(&p.ppid)?;
        if parent.pid == p.pid || parent.pid == 0 {
            return None;
        }
        match (parent.created, p.created) {
            (Some(pc), Some(cc)) if pc > cc => None,
            _ => Some(parent.pid),
        }
    };
    let mut own: HashSet<u32> = [me].into_iter().collect();
    loop {
        let before = own.len();
        for p in processes {
            if !own.contains(&p.pid) && parent_of(p).is_some_and(|parent| own.contains(&parent)) {
                own.insert(p.pid);
            }
        }
        if own.len() == before {
            break;
        }
    }
    let mut ancestors = HashSet::new();
    let mut cursor = by_pid.get(&me).copied();
    while let Some(p) = cursor {
        let Some(parent) = parent_of(p) else { break };
        if !ancestors.insert(parent) || own.contains(&parent) {
            break;
        }
        cursor = by_pid.get(&parent).copied();
    }
    (own, ancestors)
}

/// A blocked app as the candidate-facing "close other apps" screen needs it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct BlockedApp {
    /// Image file name as the OS reports it (e.g. `chrome.exe`).
    pub name: String,
    pub pid: u32,
    pub category: Category,
    /// Shows a visible, uncloaked, unowned top-level window (the candidate can see it).
    pub has_window: bool,
}

/// Blocked apps among `processes`, one row per process, never this app or the processes that
/// started it. Sorted by name, then pid.
pub fn blocked_from(processes: &[Proc], me: u32) -> Vec<BlockedApp> {
    let (own, ancestors) = lineage(processes, me);
    let mut out: Vec<BlockedApp> = processes
        .iter()
        .filter(|p| !own.contains(&p.pid) && !ancestors.contains(&p.pid))
        .filter_map(|p| {
            let category = classify(&p.name, p.original_name.as_deref())?;
            Some(BlockedApp { name: bounded(&p.name, MAX_NAME), pid: p.pid, category, has_window: p.has_window })
        })
        .collect();
    out.sort_by(|a, b| (a.name.to_lowercase(), a.pid).cmp(&(b.name.to_lowercase(), b.pid)));
    out
}

fn untrusted_rank(sig: &Signature) -> Option<(u8, &'static str)> {
    match sig.status {
        SignatureStatus::Unsigned => Some((0, "unsigned")),
        SignatureStatus::Invalid => Some((1, "invalid")),
        SignatureStatus::Valid if !sig.signer.as_deref().is_some_and(trusted_signer) => Some((2, "untrusted_signer")),
        _ => None,
    }
}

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

            // Untrusted images: one row per (name, status, signer).
            let mut untrusted: BTreeSet<(u8, String, &'static str, String)> = BTreeSet::new();
            let mut summary: BTreeMap<&'static str, u64> = BTreeMap::new();
            for p in processes.iter().filter(|p| !own.contains(&p.pid) && p.pid != 0) {
                *summary.entry("total").or_default() += 1;
                let key = match untrusted_rank(&p.signature) {
                    None if p.signature.status == SignatureStatus::Valid => "trusted",
                    None => "unverified",
                    Some((_, status)) => status,
                };
                *summary.entry(key).or_default() += 1;
                if let Some((rank, status)) = untrusted_rank(&p.signature) {
                    untrusted.insert((rank, bounded(&p.name, MAX_NAME), status, p.signature.signer.as_deref().map(|s| bounded(s, MAX_SIGNER)).unwrap_or_default()));
                }
            }
            let untrusted: Vec<Value> = untrusted
                .into_iter()
                .take(MAX_LIST)
                .map(|(_, name, status, signer)| {
                    let mut row = json!({"name": name, "status": status});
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

/// The audio kind of a device, if it is a forbidden one: `bluetooth`, `virtual` or `loopback`.
pub fn audio_kind(device: &Device) -> Option<&'static str> {
    let name = device.name.to_lowercase();
    let enumerator = device.enumerator.to_uppercase();
    if LOOPBACK_AUDIO.iter().any(|m| name.contains(m)) {
        Some("loopback")
    } else if VIRTUAL_AUDIO.iter().any(|m| name.contains(m)) {
        Some("virtual")
    } else if enumerator.starts_with("BTH") || BLUETOOTH_AUDIO.iter().any(|m| name.contains(m)) {
        Some("bluetooth")
    } else {
        None
    }
}

/// Forbidden audio devices: `{name, kind}`, distinct, sorted, bounded.
pub fn classify_audio(list: &[Device]) -> Vec<Value> {
    let rows: BTreeSet<(String, &'static str)> = list.iter().filter_map(|d| Some((bounded(&d.name, MAX_NAME), audio_kind(d)?))).collect();
    rows.into_iter().take(MAX_DEVICES).map(|(name, kind)| json!({"name": name, "kind": kind})).collect()
}

/// Capture cards among the camera and media devices (virtual cameras are reported elsewhere).
pub fn capture_cards(list: &[Device]) -> Vec<String> {
    let names: BTreeSet<String> = list
        .iter()
        .filter(|d| {
            let lower = d.name.to_lowercase();
            CAPTURE_NAMES.iter().any(|m| lower.contains(m))
        })
        .map(|d| bounded(&d.name, MAX_NAME))
        .collect();
    names.into_iter().take(MAX_DEVICES).collect()
}

/// The CN of a certificate subject (`CN=Microsoft Corporation, O=…` → `Microsoft Corporation`).
pub fn subject_cn(subject: &str) -> String {
    let mut rest = subject.trim();
    while !rest.is_empty() {
        let (part, tail) = split_rdn(rest);
        if let Some(value) = part.trim().strip_prefix("CN=").or_else(|| part.trim().strip_prefix("cn=")) {
            return value.trim().trim_matches('"').to_owned();
        }
        rest = tail;
    }
    subject.trim().to_owned()
}

fn split_rdn(text: &str) -> (&str, &str) {
    let mut quoted = false;
    for (i, c) in text.char_indices() {
        match c {
            '"' => quoted = !quoted,
            ',' if !quoted => return (&text[..i], &text[i + 1..]),
            _ => {}
        }
    }
    (text, "")
}

/// The PnP enumerator of an audio endpoint's parent device id (`{1}.BTHENUM\{…}` → `BTHENUM`).
pub fn endpoint_enumerator(parent: &str) -> String {
    let id = parent.split_once("}.").map_or(parent, |(_, id)| id);
    id.split('\\').next().unwrap_or_default().to_uppercase()
}

/// Run every probe once (blocking; the gateway samples hints off its loop).
pub fn collect() -> Facts {
    Facts {
        me: std::process::id(),
        processes: os::processes(true),
        connections: os::connections(),
        audio: os::audio_devices(),
        capture: os::capture_devices(),
        storage: os::storage_devices(),
        display_targets: os::display_targets(),
    }
}

/// Blocked apps running now, for the candidate's "close other apps" screen. Cheap: no signature
/// checks (the version resource's original name is read and cached per file). See the spec for
/// the contract.
pub fn blocked_apps() -> Result<Vec<BlockedApp>, String> {
    let processes = os::processes(false)?;
    Ok(blocked_from(&processes, std::process::id()))
}

// ---------------------------------------------------------------- per-file cache

/// What the audit learned about one image file, cached per (path, size, modified time) so a
/// signature is verified once per file version, not every cycle.
#[derive(Debug, Clone)]
struct FileFacts {
    signature: Option<Signature>,
    original_name: Option<String>,
}

const CACHE_MAX: usize = 4096;

fn cache() -> &'static std::sync::Mutex<HashMap<(String, u64, u64), FileFacts>> {
    static CACHE: std::sync::OnceLock<std::sync::Mutex<HashMap<(String, u64, u64), FileFacts>>> = std::sync::OnceLock::new();
    CACHE.get_or_init(Default::default)
}

fn file_key(path: &str) -> Option<(String, u64, u64)> {
    let meta = std::fs::metadata(path).ok()?;
    let modified = meta.modified().ok().and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()).map(|d| d.as_nanos() as u64).unwrap_or(0);
    Some((path.to_lowercase(), meta.len(), modified))
}

/// The cached facts of `path`, computing what is missing (`verify`: also the signature).
fn file_facts(path: &str, verify: bool) -> FileFacts {
    let Some(key) = file_key(path) else { return FileFacts { signature: Some(Signature::UNKNOWN), original_name: None } };
    if let Some(found) = cache().lock().unwrap().get(&key) {
        if !verify || found.signature.is_some() {
            return found.clone();
        }
    }
    let original_name = os::original_name(path);
    let signature = verify.then(|| os::verify_signature(path));
    let facts = FileFacts { signature, original_name };
    let mut guard = cache().lock().unwrap();
    if guard.len() >= CACHE_MAX {
        guard.clear();
    }
    guard.insert(key, facts.clone());
    facts
}

/// The signature of one file (cached). Public for the example binary and tests.
pub fn signature_of(path: &str) -> Signature {
    file_facts(path, true).signature.unwrap_or(Signature::UNKNOWN)
}

// ---------------------------------------------------------------- Windows

#[cfg(windows)]
mod os {
    use super::*;
    use std::ffi::OsString;
    use std::os::windows::ffi::{OsStrExt, OsStringExt};
    use std::os::windows::io::AsRawHandle;
    use windows_sys::core::GUID;
    use windows_sys::Win32::Devices::DeviceAndDriverInstallation::{
        SetupDiDestroyDeviceInfoList, SetupDiEnumDeviceInfo, SetupDiGetClassDevsW, SetupDiGetDeviceRegistryPropertyW, CM_DEVCAP_REMOVABLE, DIGCF_ALLCLASSES,
        DIGCF_PRESENT, SPDRP_CAPABILITIES, SPDRP_DEVICEDESC, SPDRP_ENUMERATOR_NAME, SPDRP_FRIENDLYNAME, SP_DEVINFO_DATA,
    };
    use windows_sys::Win32::Devices::Display::{GetDisplayConfigBufferSizes, QueryDisplayConfig, DISPLAYCONFIG_MODE_INFO, DISPLAYCONFIG_PATH_INFO, QDC_ONLY_ACTIVE_PATHS};
    use windows_sys::Win32::Foundation::{CloseHandle, BOOL, FILETIME, HANDLE, HWND, INVALID_HANDLE_VALUE, LPARAM};
    use windows_sys::Win32::Graphics::Dwm::{DwmGetWindowAttribute, DWMWA_CLOAKED};
    use windows_sys::Win32::NetworkManagement::IpHelper::{GetExtendedTcpTable, MIB_TCP6ROW_OWNER_PID, MIB_TCPROW_OWNER_PID, TCP_TABLE_OWNER_PID_ALL};
    use windows_sys::Win32::Security::Cryptography::Catalog::{
        CryptCATAdminAcquireContext2, CryptCATAdminCalcHashFromFileHandle2, CryptCATAdminEnumCatalogFromHash, CryptCATAdminReleaseCatalogContext,
        CryptCATAdminReleaseContext, CryptCATCatalogInfoFromContext, CATALOG_INFO,
    };
    use windows_sys::Win32::Security::Cryptography::{CertGetNameStringW, CERT_NAME_SIMPLE_DISPLAY_TYPE};
    use windows_sys::Win32::Security::WinTrust::{
        WTHelperGetProvSignerFromChain, WTHelperProvDataFromStateData, WinVerifyTrust, DRIVER_ACTION_VERIFY, WINTRUST_ACTION_GENERIC_VERIFY_V2,
        WINTRUST_CATALOG_INFO, WINTRUST_DATA, WINTRUST_FILE_INFO, WTD_CACHE_ONLY_URL_RETRIEVAL, WTD_CHOICE_CATALOG, WTD_CHOICE_FILE, WTD_REVOCATION_CHECK_NONE,
        WTD_REVOKE_NONE, WTD_STATEACTION_CLOSE, WTD_STATEACTION_VERIFY, WTD_UICONTEXT_EXECUTE, WTD_UI_NONE,
    };
    use windows_sys::Win32::Storage::FileSystem::{GetFileVersionInfoSizeW, GetFileVersionInfoW, VerQueryValueW};
    use windows_sys::Win32::Storage::Packaging::Appx::{GetPackageId, PACKAGE_ID};
    use windows_sys::Win32::System::Registry::{RegCloseKey, RegEnumKeyExW, RegGetValueW, RegOpenKeyExW, HKEY, HKEY_LOCAL_MACHINE, KEY_READ, RRF_RT_REG_DWORD, RRF_RT_REG_SZ};
    use windows_sys::Win32::System::SystemInformation::GetSystemWindowsDirectoryW;
    use windows_sys::Win32::System::Diagnostics::ToolHelp::{CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W, TH32CS_SNAPPROCESS};
    use windows_sys::Win32::System::Threading::{GetProcessTimes, OpenProcess, QueryFullProcessImageNameW, PROCESS_QUERY_LIMITED_INFORMATION};
    use windows_sys::Win32::UI::WindowsAndMessaging::{EnumWindows, GetWindow, GetWindowLongW, GetWindowThreadProcessId, IsWindowVisible, GWL_EXSTYLE, GW_OWNER, WS_EX_TOOLWINDOW};

    fn wide(s: &str) -> Vec<u16> {
        std::ffi::OsStr::new(s).encode_wide().chain(Some(0)).collect()
    }

    fn from_wide(buf: &[u16]) -> String {
        let len = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
        OsString::from_wide(&buf[..len]).to_string_lossy().into_owned()
    }

    const TRUST_E_NOSIGNATURE: i32 = 0x800B0100u32 as i32;
    const TRUST_E_SUBJECT_FORM_UNKNOWN: i32 = 0x800B0003u32 as i32;
    const TRUST_E_PROVIDER_UNKNOWN: i32 = 0x800B0001u32 as i32;
    const CRYPT_E_FILE_ERROR: i32 = 0x80092003u32 as i32;

    /// WinVerifyTrust's result for one file: Ok(status) or Err(no signature found).
    fn map_status(code: i32) -> Result<SignatureStatus, ()> {
        match code {
            0 => Ok(SignatureStatus::Valid),
            TRUST_E_NOSIGNATURE | TRUST_E_SUBJECT_FORM_UNKNOWN | TRUST_E_PROVIDER_UNKNOWN => Err(()),
            // The file could not be read (locked, gone, no access): not checked, not unsigned.
            CRYPT_E_FILE_ERROR => Ok(SignatureStatus::Unknown),
            c if (c as u32) & 0xFFFF_0000 == 0x8007_0000 => Ok(SignatureStatus::Unknown),
            _ => Ok(SignatureStatus::Invalid),
        }
    }

    unsafe fn signer_name(state: HANDLE) -> Option<String> {
        let prov = WTHelperProvDataFromStateData(state);
        if prov.is_null() {
            return None;
        }
        let signer = WTHelperGetProvSignerFromChain(prov, 0, 0, 0);
        if signer.is_null() || (*signer).csCertChain == 0 || (*signer).pasCertChain.is_null() {
            return None;
        }
        let cert = (*(*signer).pasCertChain).pCert;
        if cert.is_null() {
            return None;
        }
        let mut buf = vec![0u16; 256];
        let n = CertGetNameStringW(cert, CERT_NAME_SIMPLE_DISPLAY_TYPE, 0, std::ptr::null(), buf.as_mut_ptr(), buf.len() as u32);
        (n > 1).then(|| from_wide(&buf)).filter(|s| !s.is_empty())
    }

    /// One WinVerifyTrust call (no UI, no network: revocation is not checked and only cached URLs
    /// are used, so a locked network or an offline laptop gives the same answer quickly).
    unsafe fn verify(data: &mut WINTRUST_DATA) -> (i32, Option<String>) {
        data.cbStruct = std::mem::size_of::<WINTRUST_DATA>() as u32;
        data.dwUIChoice = WTD_UI_NONE;
        data.fdwRevocationChecks = WTD_REVOKE_NONE;
        data.dwStateAction = WTD_STATEACTION_VERIFY;
        data.dwProvFlags = WTD_CACHE_ONLY_URL_RETRIEVAL | WTD_REVOCATION_CHECK_NONE;
        data.dwUIContext = WTD_UICONTEXT_EXECUTE;
        let mut action = WINTRUST_ACTION_GENERIC_VERIFY_V2;
        let code = WinVerifyTrust(INVALID_HANDLE_VALUE as HWND, &mut action, data as *mut WINTRUST_DATA as *mut core::ffi::c_void);
        let signer = signer_name(data.hWVTStateData);
        data.dwStateAction = WTD_STATEACTION_CLOSE;
        WinVerifyTrust(INVALID_HANDLE_VALUE as HWND, &mut action, data as *mut WINTRUST_DATA as *mut core::ffi::c_void);
        (code, signer)
    }

    /// The Windows catalog that lists this file's hash, verified (inbox binaries carry no
    /// embedded signature). SHA-256 catalogs first, then SHA-1.
    unsafe fn verify_catalog(path: &[u16], file: &mut std::fs::File) -> Option<(i32, Option<String>)> {
        use std::io::{Seek, SeekFrom};
        for algorithm in [Some(wide("SHA256")), None] {
            let mut admin: isize = 0;
            let alg_ptr = algorithm.as_ref().map_or(std::ptr::null(), |a| a.as_ptr());
            if CryptCATAdminAcquireContext2(&mut admin, &DRIVER_ACTION_VERIFY, alg_ptr, std::ptr::null(), 0) == 0 {
                continue;
            }
            let handle = file.as_raw_handle() as HANDLE;
            let _ = file.seek(SeekFrom::Start(0));
            let mut size = 0u32;
            CryptCATAdminCalcHashFromFileHandle2(admin, handle, &mut size, std::ptr::null_mut(), 0);
            let mut hash = vec![0u8; size.max(1) as usize];
            let _ = file.seek(SeekFrom::Start(0));
            let hashed = size > 0 && CryptCATAdminCalcHashFromFileHandle2(admin, handle, &mut size, hash.as_mut_ptr(), 0) != 0;
            let mut result = None;
            if hashed {
                let catalog = CryptCATAdminEnumCatalogFromHash(admin, hash.as_ptr(), size, 0, std::ptr::null_mut());
                if catalog != 0 {
                    let mut info: CATALOG_INFO = std::mem::zeroed();
                    info.cbStruct = std::mem::size_of::<CATALOG_INFO>() as u32;
                    if CryptCATCatalogInfoFromContext(catalog, &mut info, 0) != 0 {
                        let tag = wide(&hash[..size as usize].iter().map(|b| format!("{b:02X}")).collect::<String>());
                        let mut cat: WINTRUST_CATALOG_INFO = std::mem::zeroed();
                        cat.cbStruct = std::mem::size_of::<WINTRUST_CATALOG_INFO>() as u32;
                        cat.pcwszCatalogFilePath = info.wszCatalogFile.as_ptr();
                        cat.pcwszMemberTag = tag.as_ptr();
                        cat.pcwszMemberFilePath = path.as_ptr();
                        cat.hMemberFile = handle;
                        cat.pbCalculatedFileHash = hash.as_mut_ptr();
                        cat.cbCalculatedFileHash = size;
                        cat.hCatAdmin = admin;
                        let mut data: WINTRUST_DATA = std::mem::zeroed();
                        data.dwUnionChoice = WTD_CHOICE_CATALOG;
                        data.Anonymous.pCatalog = &mut cat;
                        let _ = file.seek(SeekFrom::Start(0));
                        result = Some(verify(&mut data));
                    }
                    CryptCATAdminReleaseCatalogContext(admin, catalog, 0);
                }
            }
            CryptCATAdminReleaseContext(admin, 0);
            if result.is_some() {
                return result;
            }
        }
        None
    }

    pub fn verify_signature(path: &str) -> Signature {
        let Ok(mut file) = std::fs::File::open(path) else { return Signature::UNKNOWN };
        let path_w = wide(path);
        unsafe {
            let mut info = WINTRUST_FILE_INFO {
                cbStruct: std::mem::size_of::<WINTRUST_FILE_INFO>() as u32,
                pcwszFilePath: path_w.as_ptr(),
                hFile: file.as_raw_handle() as HANDLE,
                pgKnownSubject: std::ptr::null_mut(),
            };
            let mut data: WINTRUST_DATA = std::mem::zeroed();
            data.dwUnionChoice = WTD_CHOICE_FILE;
            data.Anonymous.pFile = &mut info;
            let (code, signer) = verify(&mut data);
            match map_status(code) {
                Ok(status) => Signature { status, signer: signer.filter(|_| status != SignatureStatus::Unknown), catalog: false },
                Err(()) => match verify_catalog(&path_w, &mut file) {
                    Some((code, signer)) => {
                        let status = map_status(code).unwrap_or(SignatureStatus::Unsigned);
                        Signature { status, signer, catalog: true }
                    }
                    None => Signature { status: SignatureStatus::Unsigned, signer: None, catalog: false },
                },
            }
        }
    }

    /// The version resource's OriginalFilename (survives renaming the file).
    pub fn original_name(path: &str) -> Option<String> {
        let path_w = wide(path);
        unsafe {
            let size = GetFileVersionInfoSizeW(path_w.as_ptr(), std::ptr::null_mut());
            if size == 0 || size > 4 << 20 {
                return None;
            }
            let mut block = vec![0u8; size as usize];
            if GetFileVersionInfoW(path_w.as_ptr(), 0, size, block.as_mut_ptr().cast()) == 0 {
                return None;
            }
            let mut ptr: *mut core::ffi::c_void = std::ptr::null_mut();
            let mut len = 0u32;
            let mut langs: Vec<(u16, u16)> = Vec::new();
            if VerQueryValueW(block.as_ptr().cast(), wide(r"\VarFileInfo\Translation").as_ptr(), &mut ptr, &mut len) != 0 && !ptr.is_null() {
                let pairs = std::slice::from_raw_parts(ptr as *const u16, (len / 2) as usize);
                langs.extend(pairs.chunks_exact(2).map(|c| (c[0], c[1])));
            }
            langs.extend([(0x0409, 0x04B0), (0x0409, 0x04E4), (0x0000, 0x04B0)]);
            for (lang, cp) in langs {
                let query = wide(&format!(r"\StringFileInfo\{lang:04x}{cp:04x}\OriginalFilename"));
                if VerQueryValueW(block.as_ptr().cast(), query.as_ptr(), &mut ptr, &mut len) != 0 && !ptr.is_null() && len > 0 {
                    let text = from_wide(std::slice::from_raw_parts(ptr as *const u16, len as usize));
                    let text = text.trim().to_owned();
                    if !text.is_empty() {
                        return Some(text);
                    }
                }
            }
            None
        }
    }

    struct Image {
        path: String,
        created: Option<u64>,
        /// The publisher (certificate subject CN) of the MSIX/AppX package the process runs from.
        package_publisher: Option<String>,
    }

    /// The publisher of the package a process belongs to, if it has a package identity.
    unsafe fn package_publisher(handle: HANDLE) -> Option<String> {
        let mut size = 0u32;
        if GetPackageId(handle, &mut size, std::ptr::null_mut()) != 122 || size == 0 || size > 1 << 16 {
            return None;
        }
        let mut buf = vec![0u64; (size as usize).div_ceil(8)];
        if GetPackageId(handle, &mut size, buf.as_mut_ptr().cast()) != 0 {
            return None;
        }
        let id = &*(buf.as_ptr() as *const PACKAGE_ID);
        if id.publisher.is_null() {
            return None;
        }
        let len = (0..1024).take_while(|&i| *id.publisher.add(i) != 0).count();
        let subject = from_wide(std::slice::from_raw_parts(id.publisher, len));
        Some(subject_cn(&subject))
    }

    fn image_path(pid: u32) -> Option<Image> {
        unsafe {
            let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
            if handle.is_null() {
                return None;
            }
            let mut buf = vec![0u16; 32768];
            let mut size = buf.len() as u32;
            let path = (QueryFullProcessImageNameW(handle, 0, buf.as_mut_ptr(), &mut size) != 0).then(|| from_wide(&buf[..size as usize]));
            let (mut created_at, mut exited, mut kernel, mut user): (FILETIME, FILETIME, FILETIME, FILETIME) = std::mem::zeroed();
            let created = (GetProcessTimes(handle, &mut created_at, &mut exited, &mut kernel, &mut user) != 0)
                .then(|| ((created_at.dwHighDateTime as u64) << 32) | created_at.dwLowDateTime as u64);
            let package_publisher = package_publisher(handle);
            CloseHandle(handle);
            path.map(|path| Image { path, created, package_publisher })
        }
    }

    /// Where Windows installs signed MSIX/AppX packages; only the system can write there.
    fn package_roots() -> &'static Vec<String> {
        static ROOTS: std::sync::OnceLock<Vec<String>> = std::sync::OnceLock::new();
        ROOTS.get_or_init(|| {
            let mut roots = Vec::new();
            // From the registry and the system, never from this process's environment (which the
            // person starting the app controls).
            if let Some(dir) = reg_string(HKEY_LOCAL_MACHINE, r"SOFTWARE\Microsoft\Windows\CurrentVersion", "ProgramFilesDir") {
                roots.push(format!(r"{}\windowsapps\", dir.trim_end_matches('\\').to_lowercase()));
            }
            let mut buf = vec![0u16; 260];
            let n = unsafe { GetSystemWindowsDirectoryW(buf.as_mut_ptr(), buf.len() as u32) } as usize;
            if n > 0 && n < buf.len() {
                let windows = from_wide(&buf[..n]).trim_end_matches('\\').to_lowercase();
                roots.push(format!(r"{windows}\systemapps\"));
            }
            roots
        })
    }

    /// A packaged app's image carries no Authenticode signature of its own: the package is signed
    /// and verified when it is installed into a folder only the system can write. Such an image
    /// counts as signed by the package publisher; a package registered from any other folder
    /// (developer mode) does not.
    fn packaged_signature(image: &Image) -> Option<Signature> {
        let publisher = image.package_publisher.as_ref()?;
        let lower = image.path.to_lowercase();
        package_roots().iter().any(|root| lower.starts_with(root)).then(|| Signature {
            status: SignatureStatus::Valid,
            signer: Some(publisher.clone()),
            catalog: false,
        })
    }

    fn reg_string(root: HKEY, path: &str, value: &str) -> Option<String> {
        let mut buf = vec![0u16; 1024];
        let mut size = (buf.len() * 2) as u32;
        let status = unsafe { RegGetValueW(root, wide(path).as_ptr(), wide(value).as_ptr(), RRF_RT_REG_SZ, std::ptr::null_mut(), buf.as_mut_ptr().cast(), &mut size) };
        (status == 0).then(|| from_wide(&buf)).filter(|s| !s.is_empty())
    }

    fn reg_dword(root: HKEY, path: &str, value: &str) -> Option<u32> {
        let mut data = 0u32;
        let mut size = 4u32;
        let status = unsafe { RegGetValueW(root, wide(path).as_ptr(), wide(value).as_ptr(), RRF_RT_REG_DWORD, std::ptr::null_mut(), (&mut data as *mut u32).cast(), &mut size) };
        (status == 0).then_some(data)
    }

    fn subkeys(root: HKEY, path: &str) -> Option<Vec<String>> {
        let mut out = Vec::new();
        unsafe {
            let mut key: HKEY = std::ptr::null_mut();
            if RegOpenKeyExW(root, wide(path).as_ptr(), 0, KEY_READ, &mut key) != 0 {
                return None;
            }
            for index in 0..1024u32 {
                let mut name = vec![0u16; 256];
                let mut len = name.len() as u32;
                if RegEnumKeyExW(key, index, name.as_mut_ptr(), &mut len, std::ptr::null(), std::ptr::null_mut(), std::ptr::null_mut(), std::ptr::null_mut()) != 0 {
                    break;
                }
                out.push(from_wide(&name));
            }
            RegCloseKey(key);
        }
        Some(out)
    }

    unsafe extern "system" fn visit(hwnd: HWND, data: LPARAM) -> BOOL {
        let pids = &mut *(data as *mut HashSet<u32>);
        if IsWindowVisible(hwnd) == 0 || !GetWindow(hwnd, GW_OWNER).is_null() || (GetWindowLongW(hwnd, GWL_EXSTYLE) as u32) & WS_EX_TOOLWINDOW != 0 {
            return 1;
        }
        // Cloaked by its app (a suspended Store app's frame) is no window; cloaked by the shell is
        // a window on another virtual desktop, which the candidate can still switch to.
        const DWM_CLOAKED_APP: u32 = 1;
        let mut cloaked = 0u32;
        if DwmGetWindowAttribute(hwnd, DWMWA_CLOAKED as u32, (&mut cloaked as *mut u32).cast(), 4) == 0 && cloaked & DWM_CLOAKED_APP != 0 {
            return 1;
        }
        let mut pid = 0u32;
        if GetWindowThreadProcessId(hwnd, &mut pid) != 0 {
            pids.insert(pid);
        }
        1
    }

    fn windowed_pids() -> HashSet<u32> {
        let mut pids: HashSet<u32> = HashSet::new();
        unsafe {
            EnumWindows(Some(visit), &mut pids as *mut HashSet<u32> as LPARAM);
        }
        pids
    }

    pub fn processes(verify: bool) -> Result<Vec<Proc>, String> {
        let mut table = Vec::new();
        unsafe {
            let snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
            if snapshot == INVALID_HANDLE_VALUE || snapshot.is_null() {
                return Err("process snapshot failed".into());
            }
            let mut entry: PROCESSENTRY32W = std::mem::zeroed();
            entry.dwSize = std::mem::size_of::<PROCESSENTRY32W>() as u32;
            if Process32FirstW(snapshot, &mut entry) != 0 {
                loop {
                    table.push((entry.th32ProcessID, entry.th32ParentProcessID, from_wide(&entry.szExeFile)));
                    if Process32NextW(snapshot, &mut entry) == 0 {
                        break;
                    }
                }
            }
            CloseHandle(snapshot);
        }
        if table.is_empty() {
            return Err("process enumeration failed".into());
        }
        let windows = windowed_pids();
        Ok(table
            .into_iter()
            .map(|(pid, ppid, name)| {
                let image = image_path(pid);
                let facts = image.as_ref().map(|i| file_facts(&i.path, verify));
                let mut signature = match (&facts, pid) {
                    (_, 0 | 4) => Signature::UNKNOWN,
                    (Some(f), _) => f.signature.clone().unwrap_or(Signature::UNKNOWN),
                    (None, _) => Signature::UNKNOWN,
                };
                if signature.status == SignatureStatus::Unsigned {
                    if let Some(packaged) = image.as_ref().and_then(packaged_signature) {
                        signature = packaged;
                    }
                }
                Proc {
                    pid,
                    ppid,
                    name,
                    created: image.as_ref().and_then(|i| i.created),
                    original_name: facts.and_then(|f| f.original_name),
                    path: image.map(|i| i.path),
                    signature,
                    has_window: windows.contains(&pid),
                }
            })
            .collect())
    }

    pub fn connections() -> Result<Vec<Conn>, String> {
        const AF_INET: u32 = 2;
        const AF_INET6: u32 = 23;
        const ESTABLISHED: u32 = 5;
        let port = |raw: u32| u16::from_be((raw & 0xFFFF) as u16);
        let mut out = Vec::new();
        for family in [AF_INET, AF_INET6] {
            let mut size = 0u32;
            unsafe {
                GetExtendedTcpTable(std::ptr::null_mut(), &mut size, 0, family, TCP_TABLE_OWNER_PID_ALL, 0);
            }
            let mut ok = false;
            let mut buf: Vec<u64> = Vec::new();
            for _ in 0..3 {
                size += 4096;
                buf = vec![0u64; (size as usize).div_ceil(8)];
                let status = unsafe { GetExtendedTcpTable(buf.as_mut_ptr().cast(), &mut size, 0, family, TCP_TABLE_OWNER_PID_ALL, 0) };
                if status == 0 {
                    ok = true;
                    break;
                }
                if status != 122 {
                    break;
                }
            }
            if !ok {
                return Err(format!("TCP table unavailable (family {family})"));
            }
            unsafe {
                let count = *(buf.as_ptr() as *const u32) as usize;
                if family == AF_INET {
                    let rows = std::slice::from_raw_parts((buf.as_ptr() as *const u8).add(4) as *const MIB_TCPROW_OWNER_PID, count);
                    for r in rows.iter().filter(|r| r.dwState == ESTABLISHED) {
                        let remote = u32::from_be(r.dwRemoteAddr);
                        out.push(Conn { pid: r.dwOwningPid, local_port: port(r.dwLocalPort), remote_port: port(r.dwRemotePort), loopback: remote >> 24 == 127 });
                    }
                } else {
                    let rows = std::slice::from_raw_parts((buf.as_ptr() as *const u8).add(4) as *const MIB_TCP6ROW_OWNER_PID, count);
                    for r in rows.iter().filter(|r| r.dwState == ESTABLISHED) {
                        let addr = std::net::Ipv6Addr::from(r.ucRemoteAddr);
                        let loopback = addr.is_loopback() || addr.to_ipv4_mapped().is_some_and(|v4| v4.is_loopback());
                        out.push(Conn { pid: r.dwOwningPid, local_port: port(r.dwLocalPort), remote_port: port(r.dwRemotePort), loopback });
                    }
                }
            }
        }
        Ok(out)
    }

    fn guid(text: &str) -> GUID {
        let hex: String = text.chars().filter(|c| c.is_ascii_hexdigit()).collect();
        GUID::from_u128(u128::from_str_radix(&hex, 16).unwrap_or(0))
    }

    unsafe fn property(set: isize, info: &SP_DEVINFO_DATA, prop: u32) -> Option<Vec<u8>> {
        let mut buf = vec![0u8; 1024];
        let mut needed = 0u32;
        if SetupDiGetDeviceRegistryPropertyW(set, info, prop, std::ptr::null_mut(), buf.as_mut_ptr(), buf.len() as u32, &mut needed) == 0 {
            return None;
        }
        buf.truncate(needed as usize);
        Some(buf)
    }

    unsafe fn text_property(set: isize, info: &SP_DEVINFO_DATA, prop: u32) -> Option<String> {
        let raw = property(set, info, prop)?;
        let wide: Vec<u16> = raw.chunks_exact(2).map(|c| u16::from_le_bytes([c[0], c[1]])).collect();
        Some(from_wide(&wide)).filter(|s| !s.is_empty())
    }

    /// Present devices of a setup class (or of an enumerator across all classes), with a filter on
    /// their capabilities.
    fn devices(class: Option<&str>, enumerator: Option<&str>, keep: impl Fn(u32) -> bool) -> Result<Vec<Device>, String> {
        let class_guid = class.map(guid);
        let enumerator_w = enumerator.map(wide);
        let mut flags = DIGCF_PRESENT;
        if class.is_none() {
            flags |= DIGCF_ALLCLASSES;
        }
        unsafe {
            let set = SetupDiGetClassDevsW(
                class_guid.as_ref().map_or(std::ptr::null(), |g| g as *const GUID),
                enumerator_w.as_ref().map_or(std::ptr::null(), |e| e.as_ptr()),
                std::ptr::null_mut(),
                flags,
            );
            if set == -1 || set == 0 {
                return Err("device list unavailable".into());
            }
            let mut out = Vec::new();
            for index in 0..1024u32 {
                let mut info: SP_DEVINFO_DATA = std::mem::zeroed();
                info.cbSize = std::mem::size_of::<SP_DEVINFO_DATA>() as u32;
                if SetupDiEnumDeviceInfo(set, index, &mut info) == 0 {
                    break;
                }
                let caps = property(set, &info, SPDRP_CAPABILITIES).filter(|b| b.len() >= 4).map(|b| u32::from_le_bytes([b[0], b[1], b[2], b[3]])).unwrap_or(0);
                if !keep(caps) {
                    continue;
                }
                let name = text_property(set, &info, SPDRP_FRIENDLYNAME).or_else(|| text_property(set, &info, SPDRP_DEVICEDESC)).unwrap_or_default();
                let enumerator = text_property(set, &info, SPDRP_ENUMERATOR_NAME).unwrap_or_default();
                if !name.is_empty() {
                    out.push(Device { name, enumerator });
                }
            }
            SetupDiDestroyDeviceInfoList(set);
            Ok(out)
        }
    }

    const MEDIA: &str = "4d36e96c-e325-11ce-bfc1-08002be10318";
    const CAMERA: &str = "ca3e7ab9-b4c3-4ae6-8251-579ef933890f";
    const IMAGE: &str = "6bdd1fc6-810f-11d0-bec7-08002be10318";
    const DISK_DRIVE: &str = "4d36e967-e325-11ce-bfc1-08002be10318";

    /// Active audio endpoints (playback and recording), from the store the Windows audio service
    /// (MMDevice) keeps in the registry: only endpoints in use now (DEVICE_STATE_ACTIVE), so a
    /// Bluetooth headset that is paired but not connected, or a disabled Stereo Mix, is not
    /// reported. The enumerator comes from the endpoint's parent device (BTHENUM and BTHHFENUM
    /// are Bluetooth).
    pub fn audio_devices() -> Result<Vec<Device>, String> {
        const ROOT: &str = r"SOFTWARE\Microsoft\Windows\CurrentVersion\MMDevices\Audio";
        const DESCRIPTION: &str = "{a45c254e-df1c-4efd-8020-67d146a850e0},2";
        const ADAPTER: &str = "{b3f8fa53-0004-438e-9003-51a46e139bfc},6";
        const PARENT: &str = "{b3f8fa53-0004-438e-9003-51a46e139bfc},2";
        const DEVICE_STATE_ACTIVE: u32 = 1;
        let mut out = Vec::new();
        let mut readable = false;
        for flow in ["Render", "Capture"] {
            let base = format!(r"{ROOT}\{flow}");
            let Some(endpoints) = subkeys(HKEY_LOCAL_MACHINE, &base) else { continue };
            readable = true;
            for endpoint in endpoints {
                let key = format!(r"{base}\{endpoint}");
                if reg_dword(HKEY_LOCAL_MACHINE, &key, "DeviceState").map(|s| s & 0xF) != Some(DEVICE_STATE_ACTIVE) {
                    continue;
                }
                let props = format!(r"{key}\Properties");
                let description = reg_string(HKEY_LOCAL_MACHINE, &props, DESCRIPTION).unwrap_or_default();
                let adapter = reg_string(HKEY_LOCAL_MACHINE, &props, ADAPTER).unwrap_or_default();
                let name = match (description.is_empty(), adapter.is_empty()) {
                    (false, false) => format!("{description} ({adapter})"),
                    (false, true) => description,
                    (true, _) => adapter,
                };
                let parent = reg_string(HKEY_LOCAL_MACHINE, &props, PARENT).unwrap_or_default();
                if !name.is_empty() {
                    out.push(Device { name, enumerator: endpoint_enumerator(&parent) });
                }
            }
        }
        if readable { Ok(out) } else { Err("audio endpoint store unavailable".into()) }
    }

    pub fn capture_devices() -> Result<Vec<Device>, String> {
        let mut out = devices(Some(CAMERA), None, |_| true)?;
        out.extend(devices(Some(IMAGE), None, |_| true).unwrap_or_default());
        out.extend(devices(Some(MEDIA), None, |_| true).unwrap_or_default());
        Ok(out)
    }

    /// USB mass storage (the USBSTOR enumerator, as hardware_monitor.py) and any other removable
    /// disk drive (USB-attached SCSI, card readers with a card).
    pub fn storage_devices() -> Result<Vec<Device>, String> {
        let mut out = devices(None, Some("USBSTOR"), |_| true)?;
        out.extend(devices(Some(DISK_DRIVE), None, |caps| caps & CM_DEVCAP_REMOVABLE != 0).unwrap_or_default());
        let mut seen = HashSet::new();
        out.retain(|d| seen.insert(d.name.clone()));
        Ok(out)
    }

    /// Active display outputs. A display mirrored to a second screen is one monitor to the
    /// desktop (GetSystemMetrics) but two active paths here.
    pub fn display_targets() -> Result<u32, String> {
        unsafe {
            let (mut paths, mut modes) = (0u32, 0u32);
            if GetDisplayConfigBufferSizes(QDC_ONLY_ACTIVE_PATHS, &mut paths, &mut modes) != 0 {
                return Err("display configuration unavailable".into());
            }
            let mut path_info: Vec<DISPLAYCONFIG_PATH_INFO> = vec![std::mem::zeroed(); paths as usize];
            let mut mode_info: Vec<DISPLAYCONFIG_MODE_INFO> = vec![std::mem::zeroed(); modes as usize];
            if QueryDisplayConfig(QDC_ONLY_ACTIVE_PATHS, &mut paths, path_info.as_mut_ptr(), &mut modes, mode_info.as_mut_ptr(), std::ptr::null_mut()) != 0 {
                return Err("display configuration unavailable".into());
            }
            Ok(paths)
        }
    }
}

// ---------------------------------------------------------------- macOS and Linux

#[cfg(not(windows))]
mod os {
    use super::*;

    /// Signature checks are Windows-only for now: macOS code signing (SecStaticCode) is not
    /// wired up yet, Linux has no system-wide signing. Reported as `unknown`, never `unsigned`.
    pub fn verify_signature(_path: &str) -> Signature {
        Signature::UNKNOWN
    }

    pub fn original_name(_path: &str) -> Option<String> {
        None
    }

    pub fn processes(_verify: bool) -> Result<Vec<Proc>, String> {
        #[cfg(target_os = "linux")]
        {
            let mut out = Vec::new();
            for entry in std::fs::read_dir("/proc").map_err(|e| e.to_string())?.flatten() {
                let Some(pid) = entry.file_name().to_str().and_then(|s| s.parse::<u32>().ok()) else { continue };
                let Ok(stat) = std::fs::read_to_string(entry.path().join("stat")) else { continue };
                // pid (comm) state ppid … starttime(22)
                let Some(close) = stat.rfind(')') else { continue };
                let name = stat[stat.find('(').map_or(0, |i| i + 1)..close].to_owned();
                let rest: Vec<&str> = stat[close + 1..].split_whitespace().collect();
                let ppid = rest.get(1).and_then(|s| s.parse().ok()).unwrap_or(0);
                let created = rest.get(19).and_then(|s| s.parse().ok());
                let path = std::fs::read_link(entry.path().join("exe")).ok().map(|p| p.to_string_lossy().into_owned());
                out.push(Proc { pid, ppid, name, created, path, original_name: None, signature: Signature::UNKNOWN, has_window: false });
            }
            if out.is_empty() { Err("process enumeration failed".into()) } else { Ok(out) }
        }
        #[cfg(not(target_os = "linux"))]
        {
            let output = std::process::Command::new("/bin/ps").args(["-axo", "pid=,ppid=,comm="]).output().map_err(|e| e.to_string())?;
            let mut out = Vec::new();
            for line in String::from_utf8_lossy(&output.stdout).lines() {
                let mut parts = line.split_whitespace();
                let (Some(pid), Some(ppid)) = (parts.next().and_then(|s| s.parse().ok()), parts.next().and_then(|s| s.parse().ok())) else { continue };
                let path: String = parts.collect::<Vec<_>>().join(" ");
                let name = path.rsplit('/').next().unwrap_or(&path).to_owned();
                out.push(Proc { pid, ppid, name, created: None, path: Some(path), original_name: None, signature: Signature::UNKNOWN, has_window: false });
            }
            if out.is_empty() { Err("process enumeration failed".into()) } else { Ok(out) }
        }
    }

    pub fn connections() -> Result<Vec<Conn>, String> {
        #[cfg(target_os = "linux")]
        {
            // Not attributed to a process (that needs every process's open files): pid 0.
            let mut out = Vec::new();
            for (file, v6) in [("/proc/net/tcp", false), ("/proc/net/tcp6", true)] {
                let Ok(text) = std::fs::read_to_string(file) else { continue };
                for line in text.lines().skip(1) {
                    let cols: Vec<&str> = line.split_whitespace().collect();
                    if cols.len() < 4 || cols[3] != "01" {
                        continue;
                    }
                    let port = |s: &str| s.rsplit(':').next().and_then(|p| u16::from_str_radix(p, 16).ok()).unwrap_or(0);
                    let remote = cols[2].split(':').next().unwrap_or("");
                    let loopback = if v6 { remote == "00000000000000000000000001000000" || remote.ends_with("0100007F") } else { remote.ends_with("7F") };
                    out.push(Conn { pid: 0, local_port: port(cols[1]), remote_port: port(cols[2]), loopback });
                }
            }
            Ok(out)
        }
        #[cfg(not(target_os = "linux"))]
        {
            Err("not observable on this platform".into())
        }
    }

    pub fn audio_devices() -> Result<Vec<Device>, String> {
        #[cfg(target_os = "linux")]
        {
            let text = std::fs::read_to_string("/proc/asound/cards").map_err(|e| e.to_string())?;
            Ok(text.lines().filter_map(|l| l.split_once(" - ").map(|(_, n)| Device { name: n.trim().to_owned(), enumerator: String::new() })).collect())
        }
        #[cfg(not(target_os = "linux"))]
        {
            Err("not observable on this platform".into())
        }
    }

    pub fn capture_devices() -> Result<Vec<Device>, String> {
        #[cfg(target_os = "linux")]
        {
            let mut out = Vec::new();
            if let Ok(dir) = std::fs::read_dir("/sys/class/video4linux") {
                for entry in dir.flatten() {
                    if let Ok(name) = std::fs::read_to_string(entry.path().join("name")) {
                        out.push(Device { name: name.trim().to_owned(), enumerator: String::new() });
                    }
                }
            }
            Ok(out)
        }
        #[cfg(not(target_os = "linux"))]
        {
            Err("not observable on this platform".into())
        }
    }

    pub fn storage_devices() -> Result<Vec<Device>, String> {
        #[cfg(target_os = "linux")]
        {
            let mut out = Vec::new();
            for entry in std::fs::read_dir("/sys/block").map_err(|e| e.to_string())?.flatten() {
                let removable = std::fs::read_to_string(entry.path().join("removable")).map(|s| s.trim() == "1").unwrap_or(false);
                let usb = std::fs::canonicalize(entry.path()).map(|p| p.to_string_lossy().contains("/usb")).unwrap_or(false);
                if removable || usb {
                    let model = std::fs::read_to_string(entry.path().join("device/model")).map(|s| s.trim().to_owned()).unwrap_or_default();
                    out.push(Device { name: if model.is_empty() { entry.file_name().to_string_lossy().into_owned() } else { model }, enumerator: "usb".into() });
                }
            }
            Ok(out)
        }
        #[cfg(not(target_os = "linux"))]
        {
            Err("not observable on this platform".into())
        }
    }

    pub fn display_targets() -> Result<u32, String> {
        Err("not observable on this platform".into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn p(pid: u32, ppid: u32, name: &str) -> Proc {
        Proc { pid, ppid, name: name.into(), created: Some(pid as u64), path: None, original_name: None, signature: Signature::UNKNOWN, has_window: false }
    }
    fn signed(mut proc: Proc, status: SignatureStatus, signer: Option<&str>) -> Proc {
        proc.signature = Signature { status, signer: signer.map(str::to_owned), catalog: false };
        proc
    }

    #[test]
    fn classification_is_data_driven_and_sees_through_renames() {
        assert_eq!(classify("chrome.exe", None), Some(Category::Browser));
        assert_eq!(classify("C:\\Apps\\Discord.EXE", None), Some(Category::Chat));
        assert_eq!(classify("TeamViewer_Service.exe", None), Some(Category::Remote));
        assert_eq!(classify("obs64.exe", None), Some(Category::Recorder));
        assert_eq!(classify("AutoHotkeyU64.exe", None), Some(Category::Script));
        assert_eq!(classify("notes.exe", Some("chrome.exe")), Some(Category::Browser), "renamed browser");
        assert_eq!(classify("msedgewebview2.exe", None), None, "the exam's own engine");
        assert_eq!(classify("msedge.exe", Some("msedgewebview2.exe")), None);
        assert_eq!(classify("chromedriver.exe", None), None, "exact names unless a prefix is declared");
        assert_eq!(classify("explorer.exe", None), None);
        for (pattern, _) in BLOCKLIST {
            assert_eq!(pattern.to_lowercase(), *pattern, "{pattern} is lower case");
            assert!(!pattern.ends_with(".exe"), "{pattern} is a stem");
        }
    }

    #[test]
    fn trusted_signers_match_from_the_start_only() {
        assert!(trusted_signer("Microsoft Windows"));
        assert!(trusted_signer("Google LLC"));
        assert!(trusted_signer("Advanced Micro Devices, Inc."));
        assert!(!trusted_signer("Not Microsoft Ltd"));
        assert!(!trusted_signer("Zoom Video Communications, Inc."));
    }

    #[test]
    fn lineage_finds_children_and_starters_and_ignores_reused_pids() {
        // 1 explorer → 10 terminal → 20 cmd → 30 exam app → 40 webview; 50 is a reused pid whose
        // "parent" 30 started after it; 60 is an unrelated cmd.
        let mut procs = vec![p(1, 0, "explorer.exe"), p(10, 1, "WindowsTerminal.exe"), p(20, 10, "cmd.exe"), p(30, 20, "phone-proctor-exam.exe"), p(40, 30, "msedgewebview2.exe"), p(60, 1, "cmd.exe")];
        let mut reused = p(50, 30, "cmd.exe");
        reused.created = Some(5);
        procs.push(reused);
        let (own, ancestors) = lineage(&procs, 30);
        assert_eq!(own, [30, 40].into_iter().collect());
        assert_eq!(ancestors, [20, 10, 1].into_iter().collect());
        let blocked = blocked_from(&procs, 30);
        assert_eq!(blocked.iter().map(|b| b.pid).collect::<Vec<_>>(), vec![50, 60], "the starting cmd is not reported, the others are");
    }

    #[test]
    fn blocked_apps_contract() {
        let mut chrome = p(7, 1, "chrome.exe");
        chrome.has_window = true;
        let procs = vec![p(1, 0, "explorer.exe"), chrome, p(8, 7, "chrome.exe"), p(9, 1, "Discord.exe"), p(30, 1, "phone-proctor-exam.exe")];
        let apps = blocked_from(&procs, 30);
        assert_eq!(
            apps,
            vec![
                BlockedApp { name: "chrome.exe".into(), pid: 7, category: Category::Browser, has_window: true },
                BlockedApp { name: "chrome.exe".into(), pid: 8, category: Category::Browser, has_window: false },
                BlockedApp { name: "Discord.exe".into(), pid: 9, category: Category::Chat, has_window: false },
            ]
        );
        assert_eq!(serde_json::to_value(&apps[0]).unwrap(), json!({"name": "chrome.exe", "pid": 7, "category": "browser", "has_window": true}));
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
            signed(p(5, 1, "helper.exe"), SignatureStatus::Unsigned, None),
            signed(p(6, 1, "helper.exe"), SignatureStatus::Unsigned, None),
            signed(p(7, 1, "patched.exe"), SignatureStatus::Invalid, Some("Contoso")),
            signed(p(8, 1, "zoom.exe"), SignatureStatus::Valid, Some("Zoom Video Communications, Inc.")),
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
                {"name": "helper.exe", "status": "unsigned"},
                {"name": "patched.exe", "status": "invalid", "signer": "Contoso"},
                {"name": "zoom.exe", "status": "untrusted_signer", "signer": "Zoom Video Communications, Inc."},
            ]),
            "unsigned first, one row per image, never this app"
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
    fn devices_are_classified_and_bounded() {
        let d = |name: &str, en: &str| Device { name: name.into(), enumerator: en.into() };
        let audio = vec![
            d("Realtek(R) Audio", "HDAUDIO"),
            d("Stereo Mix (Realtek(R) Audio)", "SWD"),
            d("CABLE Output (VB-Audio Virtual Cable)", "ROOT"),
            d("Headset (WH-1000XM4 Hands-Free AG Audio)", "SWD"),
            d("WH-1000XM4", "BTHENUM"),
            d("USB Headset", "USB"),
        ];
        assert_eq!(
            json!(classify_audio(&audio)),
            json!([
                {"name": "CABLE Output (VB-Audio Virtual Cable)", "kind": "virtual"},
                {"name": "Headset (WH-1000XM4 Hands-Free AG Audio)", "kind": "bluetooth"},
                {"name": "Stereo Mix (Realtek(R) Audio)", "kind": "loopback"},
                {"name": "WH-1000XM4", "kind": "bluetooth"},
            ]),
            "a wired USB headset is fine"
        );
        let cams = vec![d("Integrated Camera", "USB"), d("Elgato HD60 S+", "USB"), d("Cam Link 4K", "USB")];
        assert_eq!(capture_cards(&cams), vec!["Cam Link 4K", "Elgato HD60 S+"]);
        let many: Vec<Device> = (0..40).map(|i| d(&format!("VB-Audio {i}"), "ROOT")).collect();
        assert_eq!(classify_audio(&many).len(), MAX_DEVICES);
    }

    #[test]
    fn package_publishers_and_endpoint_parents_are_parsed() {
        assert_eq!(subject_cn("CN=Microsoft Corporation, O=Microsoft Corporation, L=Redmond, S=Washington, C=US"), "Microsoft Corporation");
        assert_eq!(subject_cn("O=\"Contoso, Ltd\", CN=\"Contoso, Ltd\""), "Contoso, Ltd");
        assert_eq!(subject_cn("CN=24803D75-212C-471A-BC57-9EF86AB91435"), "24803D75-212C-471A-BC57-9EF86AB91435");
        assert_eq!(subject_cn("Plain name"), "Plain name");
        assert_eq!(endpoint_enumerator(r"{1}.BTHHFENUM\BTHHFPAUDIO\8&83D2ADD&1&97"), "BTHHFENUM");
        assert_eq!(endpoint_enumerator(r"{1}.INTELAUDIO\FUNC_01&VEN_10EC"), "INTELAUDIO");
        assert_eq!(endpoint_enumerator(r"ROOT\MEDIA\0000"), "ROOT");
        let bt = Device { name: "Headphones (Some Speaker)".into(), enumerator: endpoint_enumerator(r"{1}.BTHENUM\{0000110B}") };
        assert_eq!(audio_kind(&bt), Some("bluetooth"), "Bluetooth by its parent device, whatever its name");
    }

    #[test]
    fn worst_case_hints_fit_the_event_limit() {
        // Every list at its bound with the longest names: the INTEGRITY_HINT payload stays far
        // below the server's 16 KiB event limit.
        let long = "x".repeat(500);
        let mut procs = Vec::new();
        for i in 0..200u32 {
            let name = format!("{i}{long}.exe");
            procs.push(signed(p(100 + i, 1, &name), SignatureStatus::Invalid, Some(&long)));
            procs.push(signed(p(1000 + i, 1, &format!("chrome{i}")), SignatureStatus::Valid, Some("Google LLC")));
        }
        for (i, name) in ["chrome", "discord", "obs64", "cmd", "powershell", "pwsh", "wscript", "cscript", "mshta", "zoom", "slack", "teams", "msedge", "firefox", "opera", "brave", "vivaldi", "skype", "telegram", "whatsapp", "signal", "viber"].iter().enumerate() {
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
