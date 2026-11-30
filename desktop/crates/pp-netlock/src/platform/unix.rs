//! Shared by Linux and macOS: the Unix socket, peer credentials, interfaces, running tools.

use std::ffi::CStr;
use std::io::Write;
use std::net::Ipv4Addr;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use tokio::net::{UnixListener, UnixStream};

use crate::client::Connector;
use crate::ipc::{Peer, SOCKET_PATH};
use crate::server::Stream;

/// Run a tool by absolute path (never through PATH), optionally feeding stdin. (status ok, stdout, stderr)
pub fn run(program: &str, args: &[&str], stdin: Option<&str>) -> (bool, String, String) {
    let mut cmd = Command::new(program);
    cmd.args(args).stdout(Stdio::piped()).stderr(Stdio::piped()).stdin(if stdin.is_some() { Stdio::piped() } else { Stdio::null() });
    cmd.env_clear().env("PATH", "/usr/sbin:/usr/bin:/sbin:/bin").env("LC_ALL", "C");
    let Ok(mut child) = cmd.spawn() else { return (false, String::new(), format!("{program} not found")) };
    if let (Some(input), Some(mut pipe)) = (stdin, child.stdin.take()) {
        let _ = pipe.write_all(input.as_bytes());
    }
    match child.wait_with_output() {
        Ok(out) => (out.status.success(), String::from_utf8_lossy(&out.stdout).into_owned(), String::from_utf8_lossy(&out.stderr).into_owned()),
        Err(e) => (false, String::new(), e.to_string()),
    }
}

/// The first of `candidates` that exists.
#[cfg_attr(target_os = "macos", allow(dead_code))]
pub fn find_tool(candidates: &[&'static str]) -> Option<&'static str> {
    candidates.iter().copied().find(|p| Path::new(p).exists())
}

pub fn read(path: &str) -> String {
    std::fs::read_to_string(path).unwrap_or_default()
}

/// Up, non-loopback interfaces, with their IPv4 address and prefix when they have one.
pub fn interfaces() -> Vec<(String, Option<(Ipv4Addr, u8)>)> {
    let mut out: Vec<(String, Option<(Ipv4Addr, u8)>)> = Vec::new();
    unsafe {
        let mut head: *mut libc::ifaddrs = std::ptr::null_mut();
        if libc::getifaddrs(&mut head) != 0 {
            return out;
        }
        let mut cur = head;
        while !cur.is_null() {
            let ifa = &*cur;
            cur = ifa.ifa_next;
            let flags = ifa.ifa_flags as libc::c_int;
            if flags & libc::IFF_UP == 0 || flags & libc::IFF_LOOPBACK != 0 || ifa.ifa_name.is_null() {
                continue;
            }
            let name = CStr::from_ptr(ifa.ifa_name).to_string_lossy().into_owned();
            let mut v4 = None;
            if !ifa.ifa_addr.is_null() && (*ifa.ifa_addr).sa_family as libc::c_int == libc::AF_INET && !ifa.ifa_netmask.is_null() {
                let addr = &*(ifa.ifa_addr as *const libc::sockaddr_in);
                let mask = &*(ifa.ifa_netmask as *const libc::sockaddr_in);
                v4 = Some((Ipv4Addr::from(u32::from_be(addr.sin_addr.s_addr)), u32::from_be(mask.sin_addr.s_addr).count_ones() as u8));
            }
            match out.iter_mut().find(|(n, _)| *n == name) {
                Some(entry) => {
                    if entry.1.is_none() {
                        entry.1 = v4;
                    }
                }
                None => out.push((name, v4)),
            }
        }
        libc::freeifaddrs(head);
    }
    out
}

// ---------------------------------------------------------------------------------- transport

pub struct Listener(UnixListener);

/// Bind the service socket: a root-owned directory, a fresh socket any local user may connect to.
/// Who is served is decided per connection from the kernel's peer credentials.
pub fn listen() -> std::io::Result<Listener> {
    let path = Path::new(SOCKET_PATH);
    let dir = path.parent().expect("socket directory");
    std::fs::create_dir_all(dir)?;
    std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o755))?;
    let _ = std::fs::remove_file(path);
    let listener = UnixListener::bind(path)?;
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o666))?;
    Ok(Listener(listener))
}

impl Listener {
    pub async fn accept(&self) -> std::io::Result<(Box<dyn Stream>, Peer)> {
        let (stream, _) = self.0.accept().await?;
        let pid = stream.peer_cred().ok().and_then(|c| c.pid()).unwrap_or(0).max(0) as u32;
        let exe = if pid > 0 { super::exe_of(pid) } else { None };
        Ok((Box::new(stream), Peer { pid, exe, signed: None }))
    }
}

/// The app's connector: the service must be root (anyone else could have bound a look-alike).
pub fn connector() -> Connector {
    std::sync::Arc::new(|| {
        Box::pin(async {
            let stream = UnixStream::connect(SOCKET_PATH).await.map_err(|_| "service_missing".to_string())?;
            match stream.peer_cred() {
                Ok(cred) if cred.uid() == 0 => Ok(Box::new(stream) as Box<dyn Stream>),
                _ => Err("service_untrusted".to_string()),
            }
        })
    })
}

/// The programs allowed to use the service: the exam app installed beside the service binary,
/// plus any listed in the root-owned `/etc/phone-proctor/netlock-allowed-apps`.
pub fn allowed_apps() -> Vec<PathBuf> {
    super::allowed_apps_from("phone-proctor-exam", Path::new("/etc/phone-proctor/netlock-allowed-apps"))
}
