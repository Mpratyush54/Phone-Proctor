//! Test driver for the network lock on test machines (never shipped).
//!
//!   netlock-ctl hold  --origin URL [--gateway URL] [--media URL] [--seconds N]
//!       The real client: engage, heartbeat for N s (default 60), release. NETWORK_LOCK payloads
//!       are printed as JSON lines.
//!   netlock-ctl hang  --origin URL [--seconds N]     engage, then never heartbeat (a hung app)
//!   netlock-ctl crash --origin URL [--after N]       engage, then exit abruptly after N s
//!   netlock-ctl raw-hello                            connect without checking the server and
//!                                                    say hello (what any other program sees)
//!   netlock-ctl wfp-bypass [--seconds N]             Windows: add a hard-permit filter in a new
//!                                                    max-weight sublayer (an admin's bypass attempt)

use std::io::Write;
use std::sync::Arc;
use std::time::{Duration, Instant};

use pp_netlock::client::{self, Sink};
use pp_netlock::endpoints::AllowSpec;
use pp_netlock::ipc::{encode, Request, PROTOCOL_VERSION};

fn arg(name: &str) -> Option<String> {
    let args: Vec<String> = std::env::args().collect();
    args.iter().position(|a| a == name).and_then(|i| args.get(i + 1).cloned())
}

fn now() -> f64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_secs_f64()
}

fn say(line: &str) {
    println!("{:.1} {line}", now());
    let _ = std::io::stdout().flush();
}

fn allow() -> AllowSpec {
    AllowSpec {
        origins: arg("--origin").into_iter().collect(),
        gateway: arg("--gateway"),
        media: arg("--media"),
        ..Default::default()
    }
}

async fn raw_stream() -> Result<Box<dyn pp_netlock::server::Stream>, String> {
    #[cfg(windows)]
    {
        let c = tokio::net::windows::named_pipe::ClientOptions::new().open(pp_netlock::ipc::PIPE_NAME).map_err(|e| e.to_string())?;
        Ok(Box::new(c))
    }
    #[cfg(unix)]
    {
        let c = tokio::net::UnixStream::connect(pp_netlock::ipc::SOCKET_PATH).await.map_err(|e| e.to_string())?;
        Ok(Box::new(c))
    }
}

async fn raw_call(stream: &mut (impl tokio::io::AsyncBufRead + tokio::io::AsyncWrite + Unpin), req: &Request) -> String {
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt};
    let _ = stream.write_all(encode(req).as_bytes()).await;
    let _ = stream.flush().await;
    let mut line = String::new();
    let _ = tokio::time::timeout(Duration::from_secs(20), stream.read_line(&mut line)).await;
    line.trim().to_string()
}

#[tokio::main(flavor = "multi_thread", worker_threads = 2)]
async fn main() {
    let mode = std::env::args().nth(1).unwrap_or_default();
    let seconds: u64 = arg("--seconds").and_then(|s| s.parse().ok()).unwrap_or(60);
    match mode.as_str() {
        "hold" => {
            let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<serde_json::Value>();
            let sink = Sink {
                report: Arc::new(move |v| {
                    say(&format!("NETWORK_LOCK {v}"));
                    let _ = tx.send(v);
                }),
                now: Arc::new(now),
            };
            let handle = client::spawn(pp_netlock::platform::connector(), sink);
            handle.engage("ctl-session", allow());
            let deadline = Instant::now() + Duration::from_secs(seconds);
            let mut engaged_at = None;
            while Instant::now() < deadline {
                if let Ok(Some(v)) = tokio::time::timeout(Duration::from_secs(1), rx.recv()).await {
                    if v["state"] == "engaged" && engaged_at.is_none() {
                        engaged_at = Some(Instant::now());
                        say("ENGAGED");
                    }
                }
            }
            if let Some(status) = handle.network_status().await {
                say(&format!("NETWORK_FACTS {status}"));
            }
            handle.release("end");
            let until = Instant::now() + Duration::from_secs(10);
            while Instant::now() < until {
                if let Ok(Some(v)) = tokio::time::timeout(Duration::from_secs(1), rx.recv()).await {
                    if v["state"] == "released" {
                        say("RELEASED");
                        break;
                    }
                }
            }
            handle.stop();
            tokio::time::sleep(Duration::from_millis(300)).await;
        }
        "hang" | "crash" => {
            let stream = match raw_stream().await {
                Ok(s) => s,
                Err(e) => return say(&format!("CONNECT_FAILED {e}")),
            };
            let (r, mut w) = tokio::io::split(stream);
            let mut r = tokio::io::BufReader::new(r);
            let mut both = tokio::io::join(&mut r, &mut w);
            say(&format!("HELLO {}", raw_call(&mut both, &Request::Hello { v: PROTOCOL_VERSION, app_pid: std::process::id() }).await));
            say(&format!("ENGAGE {}", raw_call(&mut both, &Request::Engage { session_id: "ctl".into(), allow: allow() }).await));
            if mode == "crash" {
                let after: u64 = arg("--after").and_then(|s| s.parse().ok()).unwrap_or(5);
                tokio::time::sleep(Duration::from_secs(after)).await;
                say("CRASHING");
                std::process::exit(9);
            }
            // No heartbeats: the service should lift the lock and say why.
            let mut line = String::new();
            use tokio::io::AsyncBufReadExt;
            match tokio::time::timeout(Duration::from_secs(seconds), both.read_line(&mut line)).await {
                Ok(_) => say(&format!("EVENT {}", line.trim())),
                Err(_) => say("NO_EVENT"),
            }
        }
        "raw-hello" => {
            let stream = match raw_stream().await {
                Ok(s) => s,
                Err(e) => return say(&format!("CONNECT_FAILED {e}")),
            };
            let (r, mut w) = tokio::io::split(stream);
            let mut r = tokio::io::BufReader::new(r);
            let mut both = tokio::io::join(&mut r, &mut w);
            say(&format!("HELLO {}", raw_call(&mut both, &Request::Hello { v: PROTOCOL_VERSION, app_pid: std::process::id() }).await));
            say(&format!("RELEASE {}", raw_call(&mut both, &Request::Release { reason: "end".into() }).await));
            say(&format!("ENGAGE {}", raw_call(&mut both, &Request::Engage { session_id: "x".into(), allow: AllowSpec { origins: vec!["https://example.com".into()], ..Default::default() } }).await));
        }
        #[cfg(windows)]
        "wfp-bypass" => wfp_bypass(seconds),
        _ => eprintln!("usage: netlock-ctl hold|hang|crash|raw-hello|wfp-bypass ..."),
    }
}

/// An administrator's attempt to punch through the lock: a hard permit (action right cleared) for
/// all outbound IPv4 in a new sublayer of maximum weight, in a dynamic session held for N s.
#[cfg(windows)]
fn wfp_bypass(seconds: u64) {
    use std::ptr::{null, null_mut};
    use windows_sys::core::GUID;
    use windows_sys::Win32::NetworkManagement::WindowsFilteringPlatform::*;
    unsafe {
        let mut session: FWPM_SESSION0 = std::mem::zeroed();
        session.flags = FWPM_SESSION_FLAG_DYNAMIC;
        let mut engine = null_mut();
        let rc = FwpmEngineOpen0(null(), windows_sys::Win32::System::Rpc::RPC_C_AUTHN_WINNT, null(), &session, &mut engine);
        say(&format!("BYPASS engine 0x{rc:08x}"));
        let name: Vec<u16> = "bypass".encode_utf16().chain([0]).collect();
        let key = GUID::from_u128(0x0bad0bad_0000_4000_8000_000000000001);
        let mut sub: FWPM_SUBLAYER0 = std::mem::zeroed();
        sub.subLayerKey = key;
        sub.displayData.name = name.as_ptr() as *mut u16;
        sub.weight = 0xFFFF;
        say(&format!("BYPASS sublayer 0x{:08x}", FwpmSubLayerAdd0(engine, &sub, null_mut())));
        for layer in [FWPM_LAYER_ALE_AUTH_CONNECT_V4, FWPM_LAYER_ALE_AUTH_CONNECT_V6] {
            let mut f: FWPM_FILTER0 = std::mem::zeroed();
            f.displayData.name = name.as_ptr() as *mut u16;
            f.layerKey = layer;
            f.subLayerKey = key;
            f.flags = FWPM_FILTER_FLAG_CLEAR_ACTION_RIGHT;
            f.weight.r#type = FWP_UINT8;
            f.weight.Anonymous.uint8 = 15;
            f.action.r#type = FWP_ACTION_PERMIT;
            let mut id = 0u64;
            say(&format!("BYPASS filter 0x{:08x} id {id}", FwpmFilterAdd0(engine, &f, null_mut(), &mut id)));
        }
        std::thread::sleep(Duration::from_secs(seconds));
        FwpmEngineClose0(engine);
        say("BYPASS closed");
    }
}
