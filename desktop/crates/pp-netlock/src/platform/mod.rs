//! Per-OS backends. Each provides the same surface:
//! `PlatformFirewall`, `PlatformProbe`, `listen()` / `Listener::accept()`, `connector()`,
//! `allowed_apps()`, `exe_of()`, `cleanup()` (`--release`), `install()` / `uninstall()`, `supported()`.

use std::path::{Path, PathBuf};

pub mod parse;

#[cfg(windows)]
mod windows;
#[cfg(windows)]
pub use self::windows::*;

#[cfg(unix)]
mod unix;

#[cfg(target_os = "linux")]
mod linux;
#[cfg(target_os = "linux")]
pub use self::linux::*;

#[cfg(target_os = "macos")]
mod macos;
#[cfg(target_os = "macos")]
pub use self::macos::*;

/// The app beside the running service binary, plus absolute paths listed (one per line, `#`
/// comments) in an administrator-owned file.
pub fn allowed_apps_from(app_file_name: &str, extra_list: &Path) -> Vec<PathBuf> {
    let mut out = Vec::new();
    if let Some(dir) = std::env::current_exe().ok().and_then(|p| p.parent().map(Path::to_path_buf)) {
        out.push(dir.join(app_file_name));
    }
    out.extend(parse_allowed_list(&std::fs::read_to_string(extra_list).unwrap_or_default()));
    out
}

pub fn parse_allowed_list(text: &str) -> Vec<PathBuf> {
    text.lines().map(str::trim).filter(|l| !l.is_empty() && !l.starts_with('#')).map(PathBuf::from).filter(|p| p.is_absolute()).collect()
}

#[cfg(test)]
mod tests {
    #[test]
    fn allowed_list_takes_absolute_paths_only() {
        let abs = if cfg!(windows) { r"C:\PP\ctl.exe" } else { "/opt/pp/ctl" };
        let text = format!("# test hosts\n\n{abs}\nrelative/app\n");
        assert_eq!(super::parse_allowed_list(&text), vec![std::path::PathBuf::from(abs)]);
    }
}
