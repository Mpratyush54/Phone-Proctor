//! Phone-Proctor Exam: the candidate desktop app (Tauri 2).
//!
//! Process boundary: one app process. Rust owns every secret and every network connection
//! (pinned TLS, no system proxy); the two webviews (main window, exam window) load only bundled
//! pages, have no network access (CSP connect-src ipc:) and reach Rust only through the commands
//! their capability lists. Phase 2 adds the privileged network-lock service as a second process
//! (named pipe, docs/desktop-app/network-lock-spec.md) and the lockdown backends (pp-lockdown).

mod apps;
mod commands;
mod controller;
mod exam_window;
mod media;
mod netlock;
mod platform;
mod terminal;

use std::path::PathBuf;
use std::sync::Arc;
use tauri::{Manager, RunEvent, WindowEvent};

use controller::Controller;
use pp_core::config::Deployment;
use pp_core::integrity;
use pp_core::keystore::{MemoryStore, OsKeystore, SecretStore, SERVICE};

pub const RELEASE: bool = !cfg!(debug_assertions);

// A release build without live media looks fine but can never start an exam (the server refuses
// EXAM_START without the laptop's video). Refuse to build one unless asked for by name.
#[cfg(all(not(debug_assertions), not(feature = "livekit"), not(feature = "no-media")))]
compile_error!(
    "release build without live video: enable the `livekit` feature (default), or pass `--features no-media` \
     to build a test binary that cannot start an exam. On Windows, libwebrtc needs MSVC 14.44+ (VS Build Tools 17.14)."
);

/// Development deployments (plaintext to loopback, synthetic camera, WebDriver) exist only in debug
/// builds and in the separately built `e2e` test binary. A shipped release build refuses them:
/// otherwise a candidate could set `development: true`, run a loopback proxy to the real server
/// and feed it a generated camera picture.
pub const DEVELOPMENT_ALLOWED: bool = !RELEASE || cfg!(feature = "e2e");

/// A generated camera picture instead of the webcam (cloud test machines have no webcam):
/// development deployments in development-capable builds with PHONE_PROCTOR_SYNTHETIC_CAMERA=1.
/// Reported to the server in APP_INTEGRITY.
pub fn synthetic_camera(deployment: &Deployment) -> bool {
    DEVELOPMENT_ALLOWED && deployment.development && std::env::var("PHONE_PROCTOR_SYNTHETIC_CAMERA").map(|v| v == "1").unwrap_or(false)
}

fn deployment_path(resources: Option<PathBuf>) -> Option<PathBuf> {
    let exe = std::env::current_exe().ok()?;
    let dir = exe.parent()?.to_path_buf();
    let mut candidates = vec![dir.join("desktop-deployment.json")];
    if let Some(resources) = resources {
        candidates.push(resources.join("desktop-deployment.json"));
    }
    if cfg!(target_os = "macos") {
        candidates.push(dir.join("../Resources/desktop-deployment.json"));
    }
    if cfg!(target_os = "linux") {
        candidates.push(PathBuf::from("/etc/phone-proctor/desktop-deployment.json"));
    }
    if !RELEASE {
        if let Ok(path) = std::env::var("PHONE_PROCTOR_DEPLOYMENT") {
            candidates.insert(0, PathBuf::from(path));
        }
    }
    candidates.into_iter().find(|p| p.is_file())
}

fn load_deployment(resources: Option<PathBuf>) -> Result<(Deployment, Option<String>), String> {
    let path = deployment_path(resources).ok_or_else(|| pp_core::config::ADDRESS_MISMATCH_TEXT.to_string())?;
    let bytes = std::fs::read(&path).map_err(|_| pp_core::config::ADDRESS_MISMATCH_TEXT.to_string())?;
    let deployment: Deployment = serde_json::from_slice(&bytes).map_err(|_| pp_core::config::ADDRESS_MISMATCH_TEXT.to_string())?;
    if deployment.development && !DEVELOPMENT_ALLOWED {
        return Err(pp_core::config::ADDRESS_MISMATCH_TEXT.to_string());
    }
    deployment.validate()?;
    Ok((deployment, Some(pp_core::canonical::sha256_hex(&bytes))))
}

#[cfg(windows)]
fn fatal_box(text: &str) {
    use windows::core::HSTRING;
    use windows::Win32::UI::WindowsAndMessaging::{MessageBoxW, MB_ICONERROR, MB_OK};
    unsafe {
        MessageBoxW(None, &HSTRING::from(text), &HSTRING::from("Phone-Proctor Exam"), MB_OK | MB_ICONERROR);
    }
}

#[cfg(not(windows))]
fn fatal_box(text: &str) {
    eprintln!("{text}");
}

pub const DEBUG_POLICY_TEXT: &str = "This computer's settings turn on browser debugging for apps, so the exam app can't start safely. Ask your invigilator or IT support to remove the WebView2 debugging policy.";

pub fn run() {
    // What the environment says before it is cleaned: reported to the server.
    let webview_debug = integrity::webview_debug(&|name| std::env::var(name).ok());
    if !webview_debug.policy.is_empty() {
        fatal_box(DEBUG_POLICY_TEXT);
        std::process::exit(2);
    }
    // WebDriver (tauri-driver + msedgedriver) attaches through WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS:
    // kept only in development-capable builds that ask for it. Shipped builds always clear them.
    let webdriver = DEVELOPMENT_ALLOWED && std::env::var("PHONE_PROCTOR_WEBDRIVER").as_deref() == Ok("1");
    if !webdriver {
        for name in integrity::WEBVIEW2_ENV {
            std::env::remove_var(name);
        }
    }
    // A panic leaves no Windows error report: keep a short note for support (no secrets in panics).
    std::panic::set_hook(Box::new(|info| {
        let path = std::env::temp_dir().join("phone-proctor-exam-panic.log");
        let _ = std::fs::write(path, format!("{} {info}\n", pp_core::clock::iso_now()));
    }));
    for name in ["WEBKIT_INSPECTOR_SERVER", "WEBKIT_INSPECTOR_HTTP_SERVER", "__WEBVIEW_DEVTOOLS"] {
        std::env::remove_var(name);
    }
    let exe_sha256 = std::env::current_exe().ok().and_then(|p| integrity::file_sha256(&p));

    let app = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
            // A second launch focuses this one and is reported.
            if let Some(controller) = app.try_state::<Arc<Controller>>() {
                if let Some(session) = controller.session() {
                    session.append("SECOND_INSTANCE", serde_json::json!({"capability": "workspace", "observed_at": pp_core::clock::now_s()}));
                }
            }
            let target = app.get_webview_window("exam").or_else(|| app.get_webview_window("main"));
            if let Some(window) = target {
                let _ = window.set_focus();
            }
        }))
        .plugin(tauri_plugin_dialog::init())
        .manage(terminal::Terminals::default())
        .setup(move |app| {
            let handle = app.handle().clone();
            let loaded = load_deployment(app.path().resource_dir().ok());
            exam_window::open_main(&handle).map_err(|e| Box::<dyn std::error::Error>::from(e))?;
            let controller = match loaded {
                Ok((deployment, deployment_sha256)) => {
                    let identity = match &deployment.cert_dir {
                        Some(dir) => Some(pp_core::tls::load_identity(std::path::Path::new(dir))),
                        None if deployment.require_client_certificate => Some(Err("An institution-issued desktop certificate must be installed first.".to_string())),
                        None => None,
                    };
                    let identity = match identity.transpose() {
                        Ok(identity) => identity,
                        Err(message) => return fail(&handle, message),
                    };
                    let tls = if deployment.api.starts_with("https") || deployment.gateway.starts_with("wss") {
                        match pp_core::tls::client_config(&deployment, identity.as_ref()) {
                            Ok(config) => Some(config),
                            Err(message) => return fail(&handle, message),
                        }
                    } else {
                        None
                    };
                    let store: Arc<dyn SecretStore> = if deployment.development && std::env::var("PHONE_PROCTOR_MEMORY_KEYSTORE").as_deref() == Ok("1") {
                        Arc::new(MemoryStore::default())
                    } else {
                        Arc::new(OsKeystore::new(SERVICE))
                    };
                    Controller::new(handle.clone(), deployment, tls, store, RELEASE, exe_sha256, deployment_sha256, webview_debug)
                }
                Err(message) => Err(message),
            };
            match controller {
                Ok(controller) => {
                    app.manage(Arc::new(controller));
                    exam_window::start_monitor(handle.clone());
                    apps::start_monitor(handle);
                    Ok(())
                }
                Err(message) => fail(&handle, message),
            }
        })
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                let app = window.app_handle().clone();
                let Some(controller) = app.try_state::<Arc<Controller>>().map(|c| c.inner().clone()) else { return };
                let Some(session) = controller.session() else { return };
                let ended = session.supervisor.lock().unwrap().desired == pp_core::lifecycle::State::Ended;
                if window.label() == "exam" && !ended {
                    // The exam window closes only with the app.
                    api.prevent_close();
                    return;
                }
                if window.label() == "main" && !ended {
                    api.prevent_close();
                    let screen = controller.state().screen;
                    std::thread::spawn(move || {
                        use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
                        // "Stay" is the first (default) button: Enter, Escape and closing the box all keep
                        // the app open. Only selecting "Exit the app" exits (exit_confirmed).
                        let answer = app
                            .dialog()
                            .message(exit_message(screen))
                            .title("Exit Phone-Proctor?")
                            .kind(MessageDialogKind::Warning)
                            .buttons(MessageDialogButtons::OkCancelCustom(STAY_LABEL.into(), EXIT_LABEL.into()))
                            .blocking_show_with_result();
                        if exit_confirmed(&answer) {
                            if let Some(session) = controller.session() {
                                session.append("APP_EXIT", serde_json::json!({"capability": "workspace", "reason": "candidate_closed", "screen": screen, "observed_at": pp_core::clock::now_s()}));
                            }
                            std::thread::sleep(std::time::Duration::from_millis(1500));
                            controller.close_session();
                            app.exit(0);
                        }
                    });
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            commands::get_state,
            commands::sign_in,
            commands::connect_token,
            commands::reconnect,
            commands::choose_exam,
            commands::back_to_sign_in,
            commands::submit_consent,
            commands::retry,
            commands::check_begin,
            commands::check_preview,
            commands::check_photo,
            commands::check_finish,
            commands::check_cancel,
            commands::check_microphone,
            commands::check_screen_code,
            commands::check_microphone_level,
            commands::close_other_apps,
            commands::cannot_close_apps,
            commands::candidate_call,
            commands::candidate_join,
            commands::candidate_sign_in_again,
            commands::exam_policy,
            commands::copy_receipt,
            commands::exam_context,
            terminal::terminal_open,
            terminal::terminal_send,
            terminal::terminal_close,
        ])
        .build(tauri::generate_context!())
        .expect("the app could not start");
    app.run(|app, event| {
        if let RunEvent::Exit = event {
            if let Some(controller) = app.try_state::<Arc<Controller>>() {
                controller.close_session();
            }
        }
    });
}

pub const STAY_LABEL: &str = "Stay in my exam";
pub const EXIT_LABEL: &str = "Exit the app";

/// The exit question. Before the exam starts it says plainly that a check that didn't work is no
/// reason to exit: an invigilator helps while the app stays open.
pub fn exit_message(screen: &str) -> &'static str {
    match screen {
        "checks" | "close_apps" | "pairing" | "waiting" => "You don't need to exit. If a check didn't work, an invigilator will help you while this app stays open. Exiting disconnects your exam and stops live sharing; you may need your invigilator to reconnect you.",
        _ => "Exiting disconnects your exam and stops live sharing. You may need your invigilator to reconnect.",
    }
}

/// Only the explicit "Exit the app" button exits; anything else (Stay, Escape, closing the box) stays.
pub fn exit_confirmed(answer: &tauri_plugin_dialog::MessageDialogResult) -> bool {
    matches!(answer, tauri_plugin_dialog::MessageDialogResult::Custom(label) if label == EXIT_LABEL)
}

fn fail(app: &tauri::AppHandle, message: String) -> Result<(), Box<dyn std::error::Error>> {
    fatal_box(&message);
    app.exit(1);
    Ok(())
}

#[cfg(test)]
mod exit_tests {
    use super::*;
    use tauri_plugin_dialog::MessageDialogResult;

    #[test]
    fn only_the_explicit_exit_button_exits() {
        assert!(exit_confirmed(&MessageDialogResult::Custom(EXIT_LABEL.into())));
        for stay in [MessageDialogResult::Custom(STAY_LABEL.into()), MessageDialogResult::Cancel, MessageDialogResult::Ok, MessageDialogResult::Yes, MessageDialogResult::No] {
            assert!(!exit_confirmed(&stay), "{stay:?} keeps the app open");
        }
    }

    #[test]
    fn before_the_exam_the_exit_question_says_an_invigilator_helps() {
        for screen in ["checks", "close_apps", "pairing", "waiting"] {
            assert!(exit_message(screen).starts_with("You don't need to exit."), "{screen}");
        }
        assert!(!exit_message("sign_in").contains("check"));
    }
}
