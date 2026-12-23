use crate::*;

/// macOS: `codesign` (the system's own verifier; a subprocess, which shows no window on macOS) for
/// an absolute path, cached per file version by the caller. Linux has no system-wide code signing:
/// reported as `unknown`, never as `unsigned`.
pub fn verify_signature(path: &str) -> Signature {
    #[cfg(target_os = "macos")]
    {
        if !path.starts_with('/') {
            return Signature::UNKNOWN;
        }
        let run = |args: &[&str]| std::process::Command::new("/usr/bin/codesign").args(args).arg(path).output().ok();
        let Some(details) = run(&["-dvv"]) else { return Signature::UNKNOWN };
        let verified = run(&["--verify", "--strict"]).is_some_and(|o| o.status.success());
        parse_codesign(&String::from_utf8_lossy(&details.stderr), verified)
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = path;
        Signature::UNKNOWN
    }
}

pub fn original_name(_path: &str) -> Option<String> {
    None
}

/// The folders a path is compared with ([`crate::location_of`]).
pub fn roots() -> Roots {
    let dirs = |list: &[&str]| list.iter().map(|d| d.to_string()).collect::<Vec<_>>();
    Roots {
        system: dirs(&["/system/", "/usr/bin/", "/usr/sbin/", "/usr/lib/", "/usr/libexec/", "/usr/share/", "/bin/", "/sbin/", "/lib/", "/lib64/"]),
        program_files: dirs(&["/applications/", "/opt/", "/usr/local/", "/snap/", "/var/lib/flatpak/", "/library/"]),
        packaged: Vec::new(),
        temp: dirs(&["/tmp/", "/var/tmp/", "/private/tmp/", "/private/var/folders/", "/var/folders/"]),
        temp_markers: Vec::new(),
        users: dirs(&["/home/", "/users/", "/root/"]),
        removable: dirs(&["/media/", "/run/media/", "/mnt/", "/volumes/"]),
        network: Vec::new(),
    }
}

fn with_location(mut p: Proc, roots: &Roots) -> Proc {
    p.location = p.path.as_deref().map_or(Location::Unknown, |path| location_of(path, roots));
    p
}

fn signed(mut p: Proc, verify: bool) -> Proc {
    if verify {
        if let Some(path) = p.path.as_deref() {
            p.signature = signature_of(path);
        }
    }
    p
}

pub fn processes(verify: bool) -> Result<Vec<Proc>, String> {
    let roots = crate::roots();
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
            let p = Proc { pid, ppid, name, created, path, location: Location::Unknown, original_name: None, signature: Signature::UNKNOWN, has_window: false };
            out.push(signed(with_location(p, roots), verify));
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
            let p = Proc { pid, ppid, name, created: None, path: Some(path), location: Location::Unknown, original_name: None, signature: Signature::UNKNOWN, has_window: false };
            out.push(signed(with_location(p, roots), verify));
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
