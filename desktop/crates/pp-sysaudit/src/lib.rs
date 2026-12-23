//! What is running on the candidate's computer, and what is plugged into it: the facts the old
//! Python app collected (master: network/advanced_monitor.py, screen/proctor_thread.py,
//! screen/hardware_monitor.py, screen/monitor_check.py), collected natively.
//!
//! A small crate on its own so that every part of the desktop app that needs these facts shares
//! one implementation: pp-core reports them as integrity hints (pp-core `audit`), pp-netlock
//! checks the app's own signature with [`verify_signature`], and the lockdown's pre-exam screens
//! can list running apps with [`processes`] and [`blocked_apps`].
//!
//! - [`processes`]: every running process with its image path, the path's [`Location`] category,
//!   its window state, and (when asked) its code signature, cached per file version.
//! - [`verify_signature`] / [`signature_of`]: Authenticode on Windows (an embedded signature, or a
//!   Windows catalog for inbox binaries; no UI, no network fetch), `codesign` on macOS, nothing on
//!   Linux (reported as [`SignatureStatus::Unknown`], never as unsigned).
//! - [`classify`] and [`BLOCKLIST`]: browsers, chat and meeting apps, AI assistants, remote access
//!   and keyboard/mouse sharing, recorders, script engines and virtual-machine guest tools.
//! - [`collect`]: one full audit (processes with signatures, TCP connections, audio, capture and
//!   storage devices, active display outputs).
//!
//! Collection only: no process is touched, nothing is blocked, no packet is read, and nothing
//! here decides anything; the server turns these facts into review findings. Windows collects
//! everything with native APIs (no PowerShell, WMI, `wmic` or any other subprocess, so no window
//! ever flashes).

use serde::Serialize;
use serde_json::{json, Value};
use std::collections::{BTreeSet, HashMap, HashSet};

#[cfg(windows)]
#[path = "windows.rs"]
mod os;
#[cfg(not(windows))]
#[path = "other.rs"]
mod os;

/// The kinds of app the old app's block list named (proctor_thread.py `blocklist`,
/// advanced_monitor.py `BLACKLIST_PROCESSES` and the script engines), plus AI assistants (the old
/// app looked for them in DNS queries) and virtual-machine guest tools.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Category {
    Browser,
    Chat,
    Ai,
    Remote,
    Recorder,
    Script,
    Vm,
}

impl Category {
    pub fn as_str(self) -> &'static str {
        match self {
            Category::Browser => "browser",
            Category::Chat => "chat",
            Category::Ai => "ai",
            Category::Remote => "remote",
            Category::Recorder => "recorder",
            Category::Script => "script",
            Category::Vm => "vm",
        }
    }
}

/// Image names (lower case, without `.exe`) and their category. A trailing `*` matches a prefix.
/// Matched against the running image's file name first, then its version resource's original file
/// name, so renaming `chrome.exe` does not hide it.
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
    // AI assistants (desktop apps, overlays and local models: the network lock cannot stop a model
    // that runs on the laptop itself).
    ("chatgpt", Category::Ai),
    ("claude", Category::Ai),
    ("perplexity", Category::Ai),
    ("copilot", Category::Ai),
    ("m365copilot", Category::Ai),
    ("cluely", Category::Ai),
    ("interviewcoder", Category::Ai),
    ("interview coder", Category::Ai),
    ("ollama*", Category::Ai),
    ("lm studio", Category::Ai),
    ("lmstudio", Category::Ai),
    ("gpt4all", Category::Ai),
    ("jan", Category::Ai),
    ("msty", Category::Ai),
    // Remote access and keyboard/mouse sharing (also reported as `remote_tools`).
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
    ("barrier*", Category::Remote),
    ("input-leap*", Category::Remote),
    ("synergy*", Category::Remote),
    ("deskflow*", Category::Remote),
    ("mousewithoutborders*", Category::Remote),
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
    ("screenpresso", Category::Recorder),
    ("apowerrec", Category::Recorder),
    ("action_x64", Category::Recorder),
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
    // Virtual-machine guest tools: they run inside a virtual machine, not on the computer hosting one.
    ("vmtoolsd", Category::Vm),
    ("vmwaretray", Category::Vm),
    ("vmwareuser", Category::Vm),
    ("vm3dservice", Category::Vm),
    ("vboxservice", Category::Vm),
    ("vboxtray", Category::Vm),
    ("vboxclient", Category::Vm),
    ("qemu-ga", Category::Vm),
    ("prl_tools*", Category::Vm),
    ("prl_cc", Category::Vm),
    ("xenservice", Category::Vm),
    ("vmsrvc", Category::Vm),
    ("vmusrvc", Category::Vm),
];

/// Never on the block list, whatever the matching says.
pub const NOT_BLOCKED: &[&str] = &["msedgewebview2", "phone-proctor-exam", "phone-proctor"];

/// Shells that may have started this app (a terminal in development). Only these are left out when
/// they are this app's ancestors; a script host or any other app that started it is still reported.
pub const STARTER_SHELLS: &[&str] = &["cmd", "powershell", "pwsh", "bash", "sh", "zsh"];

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
/// cameras, which pp-core's `virtual_cameras` hint reports).
pub const CAPTURE_NAMES: &[&str] = &["elgato", "avermedia", "blackmagic", "magewell", "cam link", "game capture", "hdmi capture", "video capture", "capture card", "usb video", "usb3 video", "decklink"];

pub const MAX_LIST: usize = 20;
pub const MAX_DEVICES: usize = 10;
pub const MAX_NAME: usize = 60;
pub const MAX_SIGNER: usize = 80;

/// A short string without control characters.
pub fn bounded(value: &str, max: usize) -> String {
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

/// The block-list category of an image name (or, when the name itself is not listed, of its
/// original file name).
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
    /// No signature at all (on macOS also an ad-hoc signature, which names nobody).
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

    /// How the audit reports an app that is not signed by a trusted publisher, with a sort rank
    /// (worst first): `unsigned`, `invalid` or `untrusted_signer`. None: trusted, or not checked.
    pub fn untrusted(&self) -> Option<(u8, &'static str)> {
        match self.status {
            SignatureStatus::Unsigned => Some((0, "unsigned")),
            SignatureStatus::Invalid => Some((1, "invalid")),
            SignatureStatus::Valid if !self.signer.as_deref().is_some_and(trusted_signer) => Some((2, "untrusted_signer")),
            _ => None,
        }
    }
}

/// Where an image lives, as a category (the path itself is never reported: it can contain the
/// candidate's user name or a project's name).
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum Location {
    /// The operating system's own folders (C:\Windows, /usr, /System…).
    System,
    /// Installed for every user (Program Files, /Applications, /opt…).
    ProgramFiles,
    /// A Store (MSIX/AppX) package folder, which only the system can write.
    Packaged,
    /// The temporary folder: a typical place for something downloaded and run once.
    Temp,
    /// The user's own folders (Downloads, Desktop, AppData, home…).
    UserProfile,
    /// A USB stick, memory card or other removable drive.
    Removable,
    /// A network share.
    Network,
    /// Anywhere else (another fixed drive, a folder at the root of a drive).
    Other,
    /// No path known.
    #[default]
    Unknown,
}

impl Location {
    pub fn as_str(self) -> &'static str {
        match self {
            Location::System => "system",
            Location::ProgramFiles => "program_files",
            Location::Packaged => "packaged",
            Location::Temp => "temp",
            Location::UserProfile => "user_profile",
            Location::Removable => "removable",
            Location::Network => "network",
            Location::Other => "other",
            Location::Unknown => "unknown",
        }
    }
}

/// The folders [`location_of`] compares a path with: lower case, each ending in a separator.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Roots {
    pub system: Vec<String>,
    pub program_files: Vec<String>,
    pub packaged: Vec<String>,
    pub temp: Vec<String>,
    /// Matched anywhere in the path (a per-user temporary folder: `\appdata\local\temp\`).
    pub temp_markers: Vec<String>,
    pub users: Vec<String>,
    pub removable: Vec<String>,
    pub network: Vec<String>,
}

/// The category of an image path. The more specific folder wins: a package folder inside Program
/// Files is `packaged`, a temporary folder inside the profile is `temp`.
pub fn location_of(path: &str, roots: &Roots) -> Location {
    let lower = path.trim().to_lowercase();
    if lower.is_empty() {
        return Location::Unknown;
    }
    let under = |list: &[String]| list.iter().any(|root| !root.is_empty() && lower.starts_with(root.as_str()));
    if lower.starts_with(r"\\") || under(&roots.network) {
        Location::Network
    } else if under(&roots.removable) {
        Location::Removable
    } else if under(&roots.temp) || roots.temp_markers.iter().any(|m| !m.is_empty() && lower.contains(m.as_str())) {
        Location::Temp
    } else if under(&roots.packaged) {
        Location::Packaged
    } else if under(&roots.system) {
        Location::System
    } else if under(&roots.program_files) {
        Location::ProgramFiles
    } else if under(&roots.users) {
        Location::UserProfile
    } else {
        Location::Other
    }
}

/// This machine's [`Roots`] (computed once).
pub fn roots() -> &'static Roots {
    static ROOTS: std::sync::OnceLock<Roots> = std::sync::OnceLock::new();
    ROOTS.get_or_init(os::roots)
}

/// One running process.
#[derive(Debug, Clone, PartialEq)]
pub struct Proc {
    pub pid: u32,
    pub ppid: u32,
    /// Image file name as the OS reports it (`chrome.exe`).
    pub name: String,
    /// Process creation time (100 ns ticks or any monotonic unit), to tell a parent from a reused pid.
    pub created: Option<u64>,
    pub path: Option<String>,
    /// The category of `path`.
    pub location: Location,
    pub original_name: Option<String>,
    pub signature: Signature,
    /// Shows a visible, unowned top-level window that is not a tool window and not cloaked by its
    /// app (a window on another virtual desktop counts).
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

/// Blocked apps among `processes`, one row per process, never this app or what it started, nor a
/// shell ([`STARTER_SHELLS`]) that started it. Sorted by name, then pid.
pub fn blocked_from(processes: &[Proc], me: u32) -> Vec<BlockedApp> {
    let (own, ancestors) = lineage(processes, me);
    let mut out: Vec<BlockedApp> = processes
        .iter()
        .filter(|p| !own.contains(&p.pid))
        .filter(|p| !(ancestors.contains(&p.pid) && STARTER_SHELLS.contains(&stem(&p.name).as_str())))
        .filter_map(|p| {
            let category = classify(&p.name, p.original_name.as_deref())?;
            Some(BlockedApp { name: bounded(&p.name, MAX_NAME), pid: p.pid, category, has_window: p.has_window })
        })
        .collect();
    out.sort_by(|a, b| (a.name.to_lowercase(), a.pid).cmp(&(b.name.to_lowercase(), b.pid)));
    out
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

/// A macOS signature from `codesign -dvv` output (stderr) and whether `codesign --verify` passed.
/// The signer is the first `Authority=` (Apple's own binaries: "Software Signing" → "Apple";
/// "Developer ID Application: Google LLC (EQHXZ8M8AV)" → "Google LLC"). An ad-hoc signature
/// (`Signature=adhoc`) names nobody and counts as unsigned.
pub fn parse_codesign(details: &str, verified: bool) -> Signature {
    if details.contains("code object is not signed at all") {
        return Signature { status: SignatureStatus::Unsigned, signer: None, catalog: false };
    }
    let authority = details.lines().find_map(|l| l.trim().strip_prefix("Authority=")).map(str::trim);
    let adhoc = details.lines().any(|l| l.trim() == "Signature=adhoc");
    if adhoc || (authority.is_none() && verified) {
        return Signature { status: SignatureStatus::Unsigned, signer: None, catalog: false };
    }
    let Some(authority) = authority else { return Signature::UNKNOWN };
    let signer = match authority {
        "Software Signing" | "Apple Mac OS Application Signing" | "Apple iPhone OS Application Signing" => "Apple".to_owned(),
        other => {
            let name = ["Developer ID Application:", "Apple Development:", "Apple Distribution:", "Mac Developer:", "3rd Party Mac Developer Application:"]
                .iter()
                .find_map(|prefix| other.strip_prefix(prefix))
                .unwrap_or(other)
                .trim();
            // Drop the trailing team id: "Google LLC (EQHXZ8M8AV)".
            match name.rfind(" (") {
                Some(i) if name.ends_with(')') => name[..i].to_owned(),
                _ => name.to_owned(),
            }
        }
    };
    Signature { status: if verified { SignatureStatus::Valid } else { SignatureStatus::Invalid }, signer: Some(signer), catalog: false }
}

/// Run every probe once (blocking: call it off any UI or async loop; the first run verifies every
/// image's signature and takes a few seconds, later runs reuse the per-file cache).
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

/// Every running process (blocking). `verify`: also check each image's signature (cached per file
/// version, so only the first call is slow); without it the signature is [`Signature::UNKNOWN`].
/// Windows: processes this app cannot open (services of other accounts) still have their image path
/// and signature. macOS and Linux: names, paths and parents; window state is not known there.
pub fn processes(verify: bool) -> Result<Vec<Proc>, String> {
    os::processes(verify)
}

/// Blocked apps running now, for the candidate's "close other apps" screen. Cheap: no signature
/// checks (the version resource's original name is read and cached per file).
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
    /// Windows only (the version resource); elsewhere always None.
    #[cfg_attr(not(windows), allow(dead_code))]
    original_name: Option<String>,
}

const CACHE_MAX: usize = 4096;

/// (lower-case path, size, modified time in ns).
type FileKey = (String, u64, u64);

fn cache() -> &'static std::sync::Mutex<HashMap<FileKey, FileFacts>> {
    static CACHE: std::sync::OnceLock<std::sync::Mutex<HashMap<FileKey, FileFacts>>> = std::sync::OnceLock::new();
    CACHE.get_or_init(Default::default)
}

fn file_key(path: &str) -> Option<FileKey> {
    let meta = std::fs::metadata(path).ok()?;
    let modified = meta.modified().ok().and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()).map(|d| d.as_nanos() as u64).unwrap_or(0);
    Some((path.to_lowercase(), meta.len(), modified))
}

/// The cached facts of `path`, computing what is missing (`verify`: also the signature).
fn file_facts(path: &str, verify: bool) -> FileFacts {
    let Some(key) = file_key(path) else { return FileFacts { signature: Some(Signature::UNKNOWN), original_name: None } };
    if let Some(found) = cache().lock().unwrap_or_else(|e| e.into_inner()).get(&key) {
        if !verify || found.signature.is_some() {
            return found.clone();
        }
    }
    let original_name = os::original_name(path);
    let signature = verify.then(|| os::verify_signature(path));
    let facts = FileFacts { signature, original_name };
    let mut guard = cache().lock().unwrap_or_else(|e| e.into_inner());
    if guard.len() >= CACHE_MAX {
        guard.clear();
    }
    guard.insert(key, facts.clone());
    facts
}

/// The signature of one file, cached per file version.
pub fn signature_of(path: &str) -> Signature {
    file_facts(path, true).signature.unwrap_or(Signature::UNKNOWN)
}

/// The signature of one file, checked now (no cache). Windows: WinVerifyTrust on the file, then
/// the Windows catalogs; no UI and no revocation fetch, so it answers quickly offline or behind
/// the network lock.
pub fn verify_signature(path: &std::path::Path) -> Signature {
    os::verify_signature(&path.to_string_lossy())
}

#[cfg(test)]
mod tests;
