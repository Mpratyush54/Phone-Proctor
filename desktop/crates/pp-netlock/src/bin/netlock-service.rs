//! Phone-Proctor Network Lock service.
//!
//!   netlock-service --service     run under the Windows Service Control Manager (installed this way)
//!   netlock-service --run         run in the foreground (systemd, launchd; debugging)
//!   netlock-service --release     remove every lock rule, even when the service is not running
//!   netlock-service --install     register and start the service (installer, as administrator/root)
//!   netlock-service --uninstall   stop and remove the service, then --release
//!
//! A GUI-subsystem binary on Windows: it never opens a console window.

#![cfg_attr(windows, windows_subsystem = "windows")]

use std::io::Write;
use std::sync::{Arc, Mutex};

use pp_netlock::ipc::AuthPolicy;
use pp_netlock::platform;
use pp_netlock::resolve::SystemResolver;
use pp_netlock::server::Shared;
use pp_netlock::service::Core;

struct Logger(Mutex<Option<std::fs::File>>);

impl log::Log for Logger {
    fn enabled(&self, m: &log::Metadata) -> bool {
        m.level() <= log::Level::Info
    }
    fn log(&self, r: &log::Record) {
        if !self.enabled(r.metadata()) {
            return;
        }
        let secs = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
        let line = format!("{secs} {} {}\n", r.level(), r.args());
        match self.0.lock().unwrap().as_mut() {
            Some(f) => {
                let _ = f.write_all(line.as_bytes());
            }
            None => eprint!("{line}"),
        }
    }
    fn flush(&self) {}
}

fn init_log() {
    let file = if cfg!(windows) {
        let dir = std::path::PathBuf::from(std::env::var("ProgramData").unwrap_or_else(|_| r"C:\ProgramData".into())).join("Phone-Proctor");
        let _ = std::fs::create_dir_all(&dir);
        std::fs::OpenOptions::new().create(true).append(true).open(dir.join("netlock-service.log")).ok()
    } else {
        None // stderr: journald / launchd
    };
    let _ = log::set_logger(Box::leak(Box::new(Logger(Mutex::new(file)))));
    log::set_max_level(log::LevelFilter::Info);
}

fn require_signed() -> bool {
    #[cfg(windows)]
    {
        platform::require_signed()
    }
    #[cfg(not(windows))]
    {
        false
    }
}

/// Serve until `stop` resolves with a reason; the lock is lifted before returning.
async fn serve(stop: impl std::future::Future<Output = String>) -> Result<(), String> {
    platform::supported()?;
    // At every start (and so at every boot) clean up before accepting anyone.
    if let Err(e) = platform::cleanup() {
        log::warn!("start-up cleanup: {e}");
    }
    let policy = AuthPolicy { allowed: platform::allowed_apps(), require_signed: require_signed() };
    log::info!("serving {:?} (signature required: {})", policy.allowed, policy.require_signed);
    let core = Core::new(platform::PlatformFirewall::new(), policy);
    let shared = Shared::new(core, Arc::new(platform::PlatformProbe), Arc::new(SystemResolver));
    let ticker = tokio::spawn(shared.clone().ticker());
    #[allow(unused_mut)]
    let mut listener = platform::listen().map_err(|e| format!("listen: {e}"))?;
    tokio::pin!(stop);
    loop {
        tokio::select! {
            accepted = listener.accept() => match accepted {
                Ok((stream, peer)) => {
                    log::info!("connection from pid {} ({:?})", peer.pid, peer.exe);
                    tokio::spawn(shared.clone().serve(stream, peer));
                }
                Err(e) => {
                    log::warn!("accept: {e}");
                    tokio::time::sleep(std::time::Duration::from_millis(200)).await;
                }
            },
            reason = &mut stop => {
                log::info!("stopping: {reason}");
                shared.shutdown(&reason);
                ticker.abort();
                // Give the owner a moment to read the release event.
                tokio::time::sleep(std::time::Duration::from_millis(300)).await;
                return Ok(());
            }
        }
    }
}

fn runtime() -> tokio::runtime::Runtime {
    tokio::runtime::Builder::new_multi_thread().worker_threads(2).enable_all().build().expect("tokio runtime")
}

#[cfg(unix)]
async fn os_stop() -> String {
    use tokio::signal::unix::{signal, SignalKind};
    let mut term = signal(SignalKind::terminate()).expect("SIGTERM");
    let mut int = signal(SignalKind::interrupt()).expect("SIGINT");
    tokio::select! {
        _ = term.recv() => "service_stopping".into(),
        _ = int.recv() => "service_stopping".into(),
    }
}

#[cfg(windows)]
async fn os_stop() -> String {
    let _ = tokio::signal::ctrl_c().await;
    "service_stopping".into()
}

#[cfg(windows)]
mod scm {
    use std::time::Duration;
    use windows_service::service::{ServiceControl, ServiceControlAccept, ServiceExitCode, ServiceState, ServiceStatus, ServiceType};
    use windows_service::service_control_handler::{self, ServiceControlHandlerResult};

    windows_service::define_windows_service!(ffi_main, service_main);

    pub fn start() -> Result<(), String> {
        windows_service::service_dispatcher::start(pp_netlock::platform::SERVICE_NAME, ffi_main).map_err(|e| e.to_string())
    }

    fn service_main(_args: Vec<std::ffi::OsString>) {
        let (tx, rx) = tokio::sync::oneshot::channel::<String>();
        let tx = std::sync::Mutex::new(Some(tx));
        let handler = move |control| -> ServiceControlHandlerResult {
            let reason = match control {
                ServiceControl::Stop => "service_stopping",
                ServiceControl::Preshutdown | ServiceControl::Shutdown => "shutdown",
                ServiceControl::Interrogate => return ServiceControlHandlerResult::NoError,
                _ => return ServiceControlHandlerResult::NotImplemented,
            };
            if let Some(tx) = tx.lock().unwrap().take() {
                let _ = tx.send(reason.into());
            }
            ServiceControlHandlerResult::NoError
        };
        let Ok(status) = service_control_handler::register(pp_netlock::platform::SERVICE_NAME, handler) else { return };
        let set = |state, accept, code| {
            let _ = status.set_service_status(ServiceStatus {
                service_type: ServiceType::OWN_PROCESS,
                current_state: state,
                controls_accepted: accept,
                exit_code: ServiceExitCode::Win32(code),
                checkpoint: 0,
                wait_hint: Duration::from_secs(10),
                process_id: None,
            });
        };
        set(ServiceState::Running, ServiceControlAccept::STOP | ServiceControlAccept::PRESHUTDOWN, 0);
        let result = super::runtime().block_on(super::serve(async move { rx.await.unwrap_or_else(|_| "service_stopping".into()) }));
        if let Err(e) = &result {
            log::error!("service failed: {e}");
        }
        set(ServiceState::Stopped, ServiceControlAccept::empty(), if result.is_ok() { 0 } else { 1 });
    }
}

fn main() {
    init_log();
    let arg = std::env::args().nth(1).unwrap_or_default();
    let exe = std::env::current_exe().expect("own path");
    let result: Result<(), String> = match arg.as_str() {
        "--release" => platform::cleanup(),
        "--install" => platform::install(&exe),
        "--uninstall" => platform::uninstall(),
        "--run" => runtime().block_on(serve(os_stop())),
        #[cfg(windows)]
        "--service" => scm::start(),
        _ => Err("usage: netlock-service --service | --run | --release | --install | --uninstall".into()),
    };
    if let Err(e) = result {
        log::error!("{arg}: {e}");
        std::process::exit(1);
    }
}
