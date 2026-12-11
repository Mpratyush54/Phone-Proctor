//! Integrity observations (port of agent/integrity.py) plus the app's own self-checks.
//!
//! Cheap, untrusted hints: they never authorise or block an exam by themselves; the server decides.
//! A candidate controls this machine, so every value here can be faked by a determined attacker
//! with a kernel driver or a patched binary. They are reported anyway because most attempts are
//! not that sophisticated, and a missing or inconsistent stream is itself a signal on the server.

use serde_json::{json, Value};
use sha2::{Digest, Sha256};

/// Every hint field. The first six are the original hints (agent/integrity.py); the rest are the
/// running-app and device audit (crate::audit, docs/desktop-app/integrity-audit-spec.md).
pub const FIELDS: [&str; 14] = [
    "monitor_count",
    "remote_session",
    "remote_tools",
    "hypervisor",
    "virtual_cameras",
    "capture_excluded_windows",
    "display_targets",
    "untrusted_processes",
    "blocked_apps",
    "script_engines",
    "remote_connections",
    "audio_devices",
    "capture_devices",
    "usb_storage",
];
pub const UNKNOWN: &str = "unknown";
pub const MAX_ENTRIES: usize = 20;
pub const MAX_STRING: usize = 120;

pub const REMOTE_NAMES: [&str; 26] = [
    "anydesk", "teamviewer", "rustdesk", "parsec", "remoting_host", "ultraviewer", "splashtop", "srserver", "srmanager", "strwinclt", "winvnc", "vncserver",
    "vncviewer", "tvnserver", "tvnviewer", "tightvnc", "ultravnc", "realvnc", "ammyy", "aa_v3", "supremo", "getscreen", "zohoassist", "za_connect",
    "zaservice", "zohours",
];
pub const CAMERA_NAMES: [&str; 14] = [
    "obs virtual camera", "obs-camera", "manycam", "xsplit vcam", "snap camera", "e2esoft vcam", "nvidia broadcast", "logitech capture", "droidcam", "ivcam",
    "epoccam", "camo", "v4l2loopback", "dummy video device",
];
/// Image names of this app's own processes; another process using one impersonates the app.
pub const EXAM_APP_NAMES: [&str; 2] = ["phone-proctor-exam.exe", "phone-proctor-exam"];

pub fn bounded_text(value: &str) -> String {
    value.chars().take(MAX_STRING).collect()
}

fn bounded_names(names: impl IntoIterator<Item = String>) -> Vec<String> {
    let set: std::collections::BTreeSet<String> = names.into_iter().filter(|n| !n.is_empty()).map(|n| bounded_text(&n)).collect();
    set.into_iter().take(MAX_ENTRIES).collect()
}

pub fn match_remote_tools(names: &[String]) -> Vec<String> {
    bounded_names(names.iter().map(|n| n.to_lowercase()).filter(|n| {
        let stem = n.strip_suffix(".exe").unwrap_or(n);
        REMOTE_NAMES.iter().any(|tool| stem.starts_with(tool))
    }))
}

pub fn match_virtual_cameras(names: &[String]) -> Vec<String> {
    bounded_names(names.iter().filter(|n| {
        let lower = n.to_lowercase();
        CAMERA_NAMES.iter().any(|tool| lower.contains(tool))
    }).cloned())
}

pub fn hypervisor_hint(manufacturer: &str, product: &str) -> bool {
    let text = format!("{manufacturer} {product}").to_lowercase();
    ["vmware", "virtualbox", "innotek", "qemu", "kvm", "xen", "parallels", "amazon ec2", "google compute"].iter().any(|m| text.contains(m))
        || (text.contains("microsoft corporation") && text.contains("virtual machine"))
}

/// Every hint field. `monitor_count` comes from the GUI (it knows the displays); every probe
/// that fails reports "unknown" and the error, never a guessed clean value. The audit fields
/// (crate::audit) add `process_summary`: counts sent with each hint, not compared for changes.
pub fn snapshot(monitor_count: Option<u32>) -> Value {
    let mut out = serde_json::Map::new();
    let mut errors = Vec::new();
    let mut put = |field: &str, result: Result<Value, String>| match result {
        Ok(value) => {
            out.insert(field.into(), value);
        }
        Err(error) => {
            out.insert(field.into(), json!(UNKNOWN));
            errors.push(bounded_text(&format!("{field}: {error}")));
        }
    };
    put("monitor_count", os::monitor_count().or_else(|_| monitor_count.map(|c| json!(c)).ok_or_else(|| "unavailable".to_string())));
    put("remote_session", os::remote_session().map(Value::Bool));
    let processes = os::process_names();
    put("remote_tools", processes.clone().map(|names| json!(match_remote_tools(&names))));
    put("hypervisor", os::bios().map(|(m, p)| json!(hypervisor_hint(&m, &p))));
    put("virtual_cameras", os::camera_names().map(|names| json!(match_virtual_cameras(&names))));
    put("capture_excluded_windows", os::capture_excluded_windows());
    let (audit, audit_errors) = crate::audit::hint_fields(&crate::audit::collect());
    out.extend(audit);
    errors.extend(audit_errors);
    if !errors.is_empty() {
        out.insert("errors".into(), json!(errors));
    }
    Value::Object(out)
}

/// Blocked apps running now (browsers, chat and meeting apps, remote access, recorders, script
/// engines), one row per process, never this app or what started it. For the candidate's "close
/// other apps" screen; see crate::audit::blocked_apps and docs/desktop-app/integrity-audit-spec.md.
pub fn blocked_apps() -> Result<Vec<crate::audit::BlockedApp>, String> {
    crate::audit::blocked_apps()
}

pub fn unknown_snapshot(error: &str) -> Value {
    let mut out: serde_json::Map<String, Value> = FIELDS.iter().map(|f| (f.to_string(), json!(UNKNOWN))).collect();
    out.insert("errors".into(), json!([bounded_text(error)]));
    Value::Object(out)
}

// --- the app's own integrity --------------------------------------------------------------------

/// WebView2 settings that turn on debugging or swap the browser engine. The app clears the
/// environment variables for its own process before any webview starts, but policy keys in the
/// registry cannot be overridden: their presence refuses the exam.
pub const WEBVIEW2_ENV: [&str; 6] = [
    "WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS",
    "WEBVIEW2_BROWSER_EXECUTABLE_FOLDER",
    "WEBVIEW2_USER_DATA_FOLDER",
    "WEBVIEW2_RELEASE_CHANNEL_PREFERENCE",
    "WEBVIEW2_PIPE_FOR_SCRIPT_DEBUGGER",
    "WEBVIEW2_WAIT_FOR_SCRIPT_DEBUGGER",
];
const DANGEROUS_ARGS: [&str; 9] = [
    "remote-debugging", "auto-open-devtools", "devtools", "inspect", "remote-allow-origins", "disable-web-security", "load-extension", "user-data-dir", "js-flags",
];

pub fn dangerous_browser_args(args: &str) -> bool {
    let lower = args.to_lowercase();
    DANGEROUS_ARGS.iter().any(|flag| lower.contains(flag))
}

/// Webview debugging switches found in the environment or the OS policy store.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct WebviewDebug {
    /// Environment variables set for this process (cleared by the app before the webview starts).
    pub env: Vec<String>,
    /// Policy keys that cannot be overridden: the app refuses to start.
    pub policy: Vec<String>,
}

pub fn webview_debug(env: &dyn Fn(&str) -> Option<String>) -> WebviewDebug {
    let mut found = WebviewDebug::default();
    for name in WEBVIEW2_ENV {
        if env(name).is_some_and(|v| !v.trim().is_empty()) {
            found.env.push(name.into());
        }
    }
    for name in ["WEBKIT_INSPECTOR_SERVER", "WEBKIT_INSPECTOR_HTTP_SERVER", "WEBKIT_DISABLE_SANDBOX_THIS_IS_DANGEROUS", "__WEBVIEW_DEVTOOLS"] {
        if env(name).is_some() {
            found.env.push(name.into());
        }
    }
    found.policy = os::webview_policies();
    found
}

pub fn file_sha256(path: &std::path::Path) -> Option<String> {
    use std::io::Read;
    let mut file = std::fs::File::open(path).ok()?;
    let mut hasher = Sha256::new();
    let mut buffer = vec![0u8; 1 << 16];
    loop {
        let n = file.read(&mut buffer).ok()?;
        if n == 0 {
            break;
        }
        hasher.update(&buffer[..n]);
    }
    Some(hex::encode(hasher.finalize()))
}

pub fn debugger_present() -> Option<bool> {
    os::debugger_present()
}

/// The `APP_INTEGRITY` event: what the app knows about itself. The server compares `exe_sha256`
/// with the published release manifest; a patched binary can lie about it, which is why the
/// server never trusts it alone (Phase 2 adds signed attestation via the network-lock service).
pub fn app_integrity(exe_sha256: Option<String>, deployment_sha256: Option<String>, webview: &WebviewDebug, release: bool) -> Value {
    json!({
        "event_type": "APP_INTEGRITY",
        "capability": "workspace",
        "app_version": env!("CARGO_PKG_VERSION"),
        "build": if release { "release" } else { "debug" },
        "os": std::env::consts::OS,
        "arch": std::env::consts::ARCH,
        "exe_sha256": exe_sha256,
        "deployment_sha256": deployment_sha256,
        "debugger_present": debugger_present(),
        "webview_debug_env": webview.env,
        "webview_debug_policy": webview.policy,
        "clock_offset_ms": crate::clock::offset_ms(),
        "observed_at": crate::clock::now_s(),
    })
}

#[cfg(windows)]
mod os {
    use super::*;
    use std::ffi::OsString;
    use std::os::windows::ffi::{OsStrExt, OsStringExt};
    use windows_sys::Win32::Foundation::{CloseHandle, BOOL, HWND, INVALID_HANDLE_VALUE, LPARAM};
    use windows_sys::Win32::System::Diagnostics::Debug::{CheckRemoteDebuggerPresent, IsDebuggerPresent};
    use windows_sys::Win32::System::Diagnostics::ToolHelp::{CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W, TH32CS_SNAPPROCESS};
    use windows_sys::Win32::System::Registry::{RegCloseKey, RegEnumKeyExW, RegEnumValueW, RegGetValueW, RegOpenKeyExW, HKEY, HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE, KEY_READ, RRF_RT_REG_SZ};
    use windows_sys::Win32::System::Threading::{GetCurrentProcess, GetCurrentProcessId};
    use windows_sys::Win32::UI::WindowsAndMessaging::{EnumWindows, GetSystemMetrics, GetWindowDisplayAffinity, GetWindowThreadProcessId, IsWindowVisible, SM_CMONITORS, SM_REMOTESESSION};

    fn wide(s: &str) -> Vec<u16> {
        std::ffi::OsStr::new(s).encode_wide().chain(Some(0)).collect()
    }

    fn from_wide(buf: &[u16]) -> String {
        let len = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
        OsString::from_wide(&buf[..len]).to_string_lossy().into_owned()
    }

    pub fn monitor_count() -> Result<Value, String> {
        let count = unsafe { GetSystemMetrics(SM_CMONITORS) };
        if count >= 1 { Ok(json!(count)) } else { Err("no monitors".into()) }
    }

    pub fn remote_session() -> Result<bool, String> {
        Ok(unsafe { GetSystemMetrics(SM_REMOTESESSION) } != 0)
    }

    /// (pid, parent pid, image name) for every process.
    pub fn processes() -> Result<Vec<(u32, u32, String)>, String> {
        unsafe {
            let snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
            if snapshot == INVALID_HANDLE_VALUE || snapshot.is_null() {
                return Err("process snapshot failed".into());
            }
            let mut entry: PROCESSENTRY32W = std::mem::zeroed();
            entry.dwSize = std::mem::size_of::<PROCESSENTRY32W>() as u32;
            let mut out = Vec::new();
            if Process32FirstW(snapshot, &mut entry) != 0 {
                loop {
                    out.push((entry.th32ProcessID, entry.th32ParentProcessID, from_wide(&entry.szExeFile)));
                    if Process32NextW(snapshot, &mut entry) == 0 {
                        break;
                    }
                }
            }
            CloseHandle(snapshot);
            if out.is_empty() { Err("process enumeration failed".into()) } else { Ok(out) }
        }
    }

    pub fn process_names() -> Result<Vec<String>, String> {
        Ok(processes()?.into_iter().map(|(_, _, name)| name).collect())
    }

    fn reg_string(root: HKEY, path: &str, value: &str) -> Option<String> {
        let mut buf = vec![0u16; 1024];
        let mut size = (buf.len() * 2) as u32;
        let status = unsafe { RegGetValueW(root, wide(path).as_ptr(), wide(value).as_ptr(), RRF_RT_REG_SZ, std::ptr::null_mut(), buf.as_mut_ptr().cast(), &mut size) };
        (status == 0).then(|| from_wide(&buf))
    }

    fn subkeys(root: HKEY, path: &str) -> Vec<String> {
        let mut out = Vec::new();
        unsafe {
            let mut key: HKEY = std::ptr::null_mut();
            if RegOpenKeyExW(root, wide(path).as_ptr(), 0, KEY_READ, &mut key) != 0 {
                return out;
            }
            for index in 0..512u32 {
                let mut name = vec![0u16; 256];
                let mut len = name.len() as u32;
                let status = RegEnumKeyExW(key, index, name.as_mut_ptr(), &mut len, std::ptr::null(), std::ptr::null_mut(), std::ptr::null_mut(), std::ptr::null_mut());
                if status != 0 {
                    break;
                }
                out.push(from_wide(&name));
            }
            RegCloseKey(key);
        }
        out
    }

    fn value_names(root: HKEY, path: &str) -> Vec<String> {
        let mut out = Vec::new();
        unsafe {
            let mut key: HKEY = std::ptr::null_mut();
            if RegOpenKeyExW(root, wide(path).as_ptr(), 0, KEY_READ, &mut key) != 0 {
                return out;
            }
            for index in 0..256u32 {
                let mut name = vec![0u16; 512];
                let mut len = name.len() as u32;
                let status = RegEnumValueW(key, index, name.as_mut_ptr(), &mut len, std::ptr::null(), std::ptr::null_mut(), std::ptr::null_mut(), std::ptr::null_mut());
                if status != 0 {
                    break;
                }
                out.push(from_wide(&name));
            }
            RegCloseKey(key);
        }
        out
    }

    pub fn bios() -> Result<(String, String), String> {
        let path = r"HARDWARE\DESCRIPTION\System\BIOS";
        match (reg_string(HKEY_LOCAL_MACHINE, path, "SystemManufacturer"), reg_string(HKEY_LOCAL_MACHINE, path, "SystemProductName")) {
            (Some(m), Some(p)) => Ok((m, p)),
            _ => Err("BIOS strings unavailable".into()),
        }
    }

    pub fn camera_names() -> Result<Vec<String>, String> {
        let mut names = Vec::new();
        let mut roots: Vec<String> = ["{6bdd1fc6-810f-11d0-bec7-08002be10318}", "{ca3e7ab9-b4c3-4ae6-8251-579ef933890f}"]
            .iter()
            .map(|g| format!(r"SYSTEM\CurrentControlSet\Control\Class\{g}"))
            .collect();
        roots.push(r"SOFTWARE\Classes\CLSID\{860BB310-5D01-11D0-BD3B-00A0C911CE86}\Instance".into());
        roots.push(r"SOFTWARE\WOW6432Node\Classes\CLSID\{860BB310-5D01-11D0-BD3B-00A0C911CE86}\Instance".into());
        for root in roots {
            for sub in subkeys(HKEY_LOCAL_MACHINE, &root) {
                for value in ["FriendlyName", "DriverDesc"] {
                    if let Some(text) = reg_string(HKEY_LOCAL_MACHINE, &format!(r"{root}\{sub}"), value) {
                        names.push(text);
                    }
                }
            }
        }
        Ok(names)
    }

    /// This process and its descendants (WebView2 helpers), by parent chain.
    fn own_tree(table: &[(u32, u32, String)]) -> std::collections::HashSet<u32> {
        let me = unsafe { GetCurrentProcessId() };
        let mut own: std::collections::HashSet<u32> = [me].into_iter().collect();
        loop {
            let before = own.len();
            for (pid, parent, _) in table {
                if own.contains(parent) && *pid != *parent {
                    own.insert(*pid);
                }
            }
            if own.len() == before {
                return own;
            }
        }
    }

    struct Visit {
        own: std::collections::HashSet<u32>,
        names: std::collections::HashMap<u32, String>,
        found: Vec<Value>,
        errors: usize,
    }

    unsafe extern "system" fn visit(hwnd: HWND, data: LPARAM) -> BOOL {
        let state = &mut *(data as *mut Visit);
        if IsWindowVisible(hwnd) == 0 {
            return 1;
        }
        let mut pid = 0u32;
        if GetWindowThreadProcessId(hwnd, &mut pid) == 0 || state.own.contains(&pid) {
            return 1;
        }
        let mut affinity = 0u32;
        if GetWindowDisplayAffinity(hwnd, &mut affinity) == 0 {
            state.errors += 1;
            return 1;
        }
        if (affinity == 0x11 || affinity == 0x1) && state.found.len() < MAX_ENTRIES {
            let name = state.names.get(&pid).cloned().unwrap_or_else(|| UNKNOWN.into());
            let mut row = json!({"process": bounded_text(&name), "affinity": affinity});
            if EXAM_APP_NAMES.contains(&name.to_lowercase().as_str()) {
                row["impersonation"] = json!(true);
            }
            state.found.push(row);
        }
        1
    }

    pub fn capture_excluded_windows() -> Result<Value, String> {
        let table = processes()?;
        let mut state = Visit {
            own: own_tree(&table),
            names: table.iter().map(|(pid, _, name)| (*pid, name.clone())).collect(),
            found: Vec::new(),
            errors: 0,
        };
        let ok = unsafe { EnumWindows(Some(visit), &mut state as *mut Visit as LPARAM) };
        if ok == 0 || state.errors > 0 {
            return Err("window affinity enumeration unavailable".into());
        }
        state.found.sort_by_key(|row| (row["process"].as_str().unwrap_or_default().to_owned(), row["affinity"].as_u64()));
        Ok(Value::Array(state.found))
    }

    pub fn debugger_present() -> Option<bool> {
        unsafe {
            let mut remote: BOOL = 0;
            CheckRemoteDebuggerPresent(GetCurrentProcess(), &mut remote);
            Some(IsDebuggerPresent() != 0 || remote != 0)
        }
    }

    pub fn webview_policies() -> Vec<String> {
        let mut found = Vec::new();
        for (root, label) in [(HKEY_LOCAL_MACHINE, "HKLM"), (HKEY_CURRENT_USER, "HKCU")] {
            for policy in ["AdditionalBrowserArguments", "BrowserExecutableFolder", "UserDataFolder", "ReleaseChannelPreference"] {
                let path = format!(r"SOFTWARE\Policies\Microsoft\Edge\WebView2\{policy}");
                for name in value_names(root, &path) {
                    let lower = name.to_lowercase();
                    if lower == "*" || lower.contains("phone-proctor") {
                        let value = reg_string(root, &path, &name).unwrap_or_default();
                        if policy != "AdditionalBrowserArguments" || dangerous_browser_args(&value) {
                            found.push(format!(r"{label}\{path}\{name}"));
                        }
                    }
                }
            }
        }
        found
    }
}

#[cfg(not(windows))]
mod os {
    use super::*;

    pub fn monitor_count() -> Result<Value, String> {
        Err("from the GUI".into())
    }

    pub fn remote_session() -> Result<bool, String> {
        if cfg!(target_os = "linux") {
            Ok(std::env::var_os("SSH_CONNECTION").is_some() || std::env::var("XRDP_SESSION").is_ok())
        } else {
            Err("unavailable".into())
        }
    }

    pub fn process_names() -> Result<Vec<String>, String> {
        #[cfg(target_os = "linux")]
        {
            let mut names = Vec::new();
            for entry in std::fs::read_dir("/proc").map_err(|e| e.to_string())?.flatten() {
                if let Ok(comm) = std::fs::read_to_string(entry.path().join("comm")) {
                    names.push(comm.trim().to_owned());
                }
            }
            Ok(names)
        }
        #[cfg(not(target_os = "linux"))]
        {
            let output = std::process::Command::new("/bin/ps").args(["-axo", "comm="]).output().map_err(|e| e.to_string())?;
            Ok(String::from_utf8_lossy(&output.stdout).lines().map(|l| l.rsplit('/').next().unwrap_or(l).trim().to_owned()).collect())
        }
    }

    pub fn bios() -> Result<(String, String), String> {
        #[cfg(target_os = "linux")]
        {
            let read = |f: &str| std::fs::read_to_string(format!("/sys/class/dmi/id/{f}")).map(|s| s.trim().to_owned());
            Ok((read("sys_vendor").map_err(|e| e.to_string())?, read("product_name").unwrap_or_default()))
        }
        #[cfg(not(target_os = "linux"))]
        {
            let output = std::process::Command::new("/usr/sbin/sysctl").args(["-n", "kern.hv_vmm_present"]).output().map_err(|e| e.to_string())?;
            let vm = String::from_utf8_lossy(&output.stdout).trim() == "1";
            Ok((if vm { "virtual machine".into() } else { String::new() }, if vm { "qemu".into() } else { String::new() }))
        }
    }

    pub fn camera_names() -> Result<Vec<String>, String> {
        #[cfg(target_os = "linux")]
        {
            let mut names = Vec::new();
            if let Ok(dir) = std::fs::read_dir("/sys/class/video4linux") {
                for entry in dir.flatten() {
                    if let Ok(name) = std::fs::read_to_string(entry.path().join("name")) {
                        names.push(name.trim().to_owned());
                    }
                }
            }
            Ok(names)
        }
        #[cfg(not(target_os = "linux"))]
        {
            let mut names = Vec::new();
            for dir in ["/Library/CoreMediaIO/Plug-Ins/DAL", "/Library/SystemExtensions"] {
                if let Ok(entries) = std::fs::read_dir(dir) {
                    names.extend(entries.flatten().map(|e| e.file_name().to_string_lossy().into_owned()));
                }
            }
            Ok(names)
        }
    }

    pub fn capture_excluded_windows() -> Result<Value, String> {
        Err("not observable on this platform".into())
    }

    pub fn debugger_present() -> Option<bool> {
        #[cfg(target_os = "linux")]
        {
            let status = std::fs::read_to_string("/proc/self/status").ok()?;
            let tracer = status.lines().find_map(|l| l.strip_prefix("TracerPid:"))?.trim().parse::<u32>().ok()?;
            Some(tracer != 0)
        }
        #[cfg(not(target_os = "linux"))]
        {
            None
        }
    }

    pub fn webview_policies() -> Vec<String> {
        Vec::new()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn matching_is_bounded_and_case_insensitive() {
        let names: Vec<String> = ["AnyDesk.exe", "explorer.exe", "TeamViewer_Service.exe", "rustdesk"].iter().map(|s| s.to_string()).collect();
        assert_eq!(match_remote_tools(&names), vec!["anydesk.exe", "rustdesk", "teamviewer_service.exe"]);
        let cams: Vec<String> = ["Integrated Camera", "OBS Virtual Camera", "DroidCam Source 3"].iter().map(|s| s.to_string()).collect();
        assert_eq!(match_virtual_cameras(&cams), vec!["DroidCam Source 3", "OBS Virtual Camera"]);
        let many: Vec<String> = (0..50).map(|i| format!("anydesk{i}")).collect();
        assert_eq!(match_remote_tools(&many).len(), MAX_ENTRIES);
        assert_eq!(bounded_text(&"x".repeat(500)).len(), MAX_STRING);
    }

    #[test]
    fn hypervisor_markers() {
        assert!(hypervisor_hint("innotek GmbH", "VirtualBox"));
        assert!(hypervisor_hint("Microsoft Corporation", "Virtual Machine"));
        assert!(hypervisor_hint("Amazon EC2", "t3.large"));
        assert!(!hypervisor_hint("LENOVO", "20XW"));
        assert!(!hypervisor_hint("Microsoft Corporation", "Surface Laptop 5"));
    }

    #[test]
    fn snapshot_has_every_field() {
        let snap = snapshot(Some(1));
        for field in FIELDS {
            assert!(snap.get(field).is_some(), "{field}");
        }
        let unknown = unknown_snapshot("probe: boom");
        assert_eq!(unknown["hypervisor"], UNKNOWN);
    }

    #[test]
    fn webview_debug_switches_are_found() {
        let env = |name: &str| (name == "WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS").then(|| "--remote-debugging-port=9222".to_string());
        let found = webview_debug(&env);
        assert_eq!(found.env, vec!["WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS".to_string()]);
        assert!(dangerous_browser_args("--auto-open-devtools-for-tabs"));
        assert!(!dangerous_browser_args("--disable-features=msSmartScreenProtection"));
    }
}
