//! Windows: the main window (sign-in and status screens) and the full-screen exam window. Both load
//! only the bundled frontend; navigation, new windows and downloads are refused natively, and on
//! Windows the WebView2 devtools, context menus, browser accelerator keys (print, find, reload,
//! zoom, devtools), autofill and swipe navigation are switched off on the webview itself.

use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::Duration;
use tauri::webview::NewWindowResponse;
use tauri::{AppHandle, Manager, Runtime, WebviewUrl, WebviewWindow, WebviewWindowBuilder};

use crate::controller::Controller;

/// Identical for every webview (they share one WebView2 environment). No remote debugging, no
/// extensions, no background network services.
pub const BROWSER_ARGS: &str = "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection,AutofillServerCommunication,msEdgeTranslate --disable-background-networking --disable-sync --no-first-run --disable-component-update";

/// Only the app's own bundled pages.
pub fn allowed_url(url: &tauri::Url) -> bool {
    match (url.scheme(), url.host_str()) {
        ("tauri", Some("localhost")) => true,
        ("http" | "https", Some("tauri.localhost")) => true,
        // `tauri dev` serves the frontend from the dev server; never in release builds.
        ("http", Some("localhost")) if cfg!(debug_assertions) => url.port() == Some(1420),
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::allowed_url;

    #[test]
    fn only_bundled_pages_are_navigable() {
        for ok in ["tauri://localhost/exam.html", "http://tauri.localhost/index.html", "https://tauri.localhost/exam.html"] {
            assert!(allowed_url(&ok.parse().unwrap()), "{ok}");
        }
        for bad in ["https://evil.example/", "http://127.0.0.1:18180/candidate", "file:///C:/Windows/win.ini", "http://tauri.localhost.evil.example/", "javascript:alert(1)", "data:text/html,hi"] {
            assert!(!allowed_url(&bad.parse().unwrap()), "{bad}");
        }
    }
}

fn harden<'a, R: Runtime, M: Manager<R>>(builder: WebviewWindowBuilder<'a, R, M>) -> WebviewWindowBuilder<'a, R, M> {
    builder
        .on_navigation(|url| {
            let ok = allowed_url(url);
            if !ok {
                log::warn!("navigation refused");
            }
            ok
        })
        .on_new_window(|_url, _features| NewWindowResponse::Deny)
        .on_download(|_webview, _event| false)
        .disable_drag_drop_handler()
        .zoom_hotkeys_enabled(false)
        .browser_extensions_enabled(false)
        .devtools(cfg!(debug_assertions))
        .additional_browser_args(&browser_args())
}

/// The WebDriver test build lets msedgedriver add its own arguments (remote debugging) to ours.
fn browser_args() -> String {
    let webdriver = crate::DEVELOPMENT_ALLOWED && std::env::var("PHONE_PROCTOR_WEBDRIVER").as_deref() == Ok("1");
    match std::env::var("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS") {
        Ok(extra) if webdriver => format!("{BROWSER_ARGS} {extra}"),
        _ => BROWSER_ARGS.to_owned(),
    }
}

#[cfg(windows)]
fn harden_webview2<R: Runtime>(window: &WebviewWindow<R>) {
    let _ = window.with_webview(|webview| unsafe {
        use webview2_com::Microsoft::Web::WebView2::Win32::{ICoreWebView2Settings3, ICoreWebView2Settings4, ICoreWebView2Settings5, ICoreWebView2Settings6};
        use windows::core::Interface;
        let Ok(core) = webview.controller().CoreWebView2() else { return };
        let Ok(settings) = core.Settings() else { return };
        let _ = settings.SetAreDevToolsEnabled(cfg!(debug_assertions));
        let _ = settings.SetAreDefaultContextMenusEnabled(false);
        let _ = settings.SetIsStatusBarEnabled(false);
        let _ = settings.SetIsZoomControlEnabled(false);
        let _ = settings.SetAreHostObjectsAllowed(false);
        let _ = settings.SetIsBuiltInErrorPageEnabled(false);
        if let Ok(s3) = settings.cast::<ICoreWebView2Settings3>() {
            let _ = s3.SetAreBrowserAcceleratorKeysEnabled(false);
        }
        if let Ok(s4) = settings.cast::<ICoreWebView2Settings4>() {
            let _ = s4.SetIsPasswordAutosaveEnabled(false);
            let _ = s4.SetIsGeneralAutofillEnabled(false);
        }
        if let Ok(s5) = settings.cast::<ICoreWebView2Settings5>() {
            let _ = s5.SetIsPinchZoomEnabled(false);
        }
        if let Ok(s6) = settings.cast::<ICoreWebView2Settings6>() {
            let _ = s6.SetIsSwipeNavigationEnabled(false);
        }
    });
}

#[cfg(not(windows))]
fn harden_webview2<R: Runtime>(_window: &WebviewWindow<R>) {}

pub fn open_main(app: &AppHandle) -> Result<WebviewWindow, String> {
    let window = harden(WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into())))
        .title("Phone-Proctor Exam")
        .inner_size(1000.0, 760.0)
        .min_inner_size(640.0, 560.0)
        .center()
        .build()
        .map_err(|e| e.to_string())?;
    harden_webview2(&window);
    Ok(window)
}

/// The exam window: full screen, frameless, focused; it cannot be closed while the exam runs.
pub fn open(app: &AppHandle) -> Result<(), String> {
    if let Some(existing) = app.get_webview_window("exam") {
        let _ = existing.set_fullscreen(true);
        let _ = existing.set_focus();
        return Ok(());
    }
    let window = harden(WebviewWindowBuilder::new(app, "exam", WebviewUrl::App("exam.html".into())))
        .title("Phone-Proctor Exam")
        .fullscreen(true)
        .decorations(false)
        .resizable(false)
        .focused(true)
        .skip_taskbar(false)
        .build()
        .map_err(|e| e.to_string())?;
    harden_webview2(&window);
    let _ = window.set_focus();
    Ok(())
}

/// Whether the foreground window belongs to this app (the exam window, or one of its own dialogs
/// such as an invigilator warning). The Qt app counted the app as present the same way
/// (application state Active); a warning dialog must not count as leaving the exam.
#[cfg(windows)]
fn app_in_foreground(exam_focused: bool) -> bool {
    use windows::Win32::UI::WindowsAndMessaging::{GetForegroundWindow, GetWindowThreadProcessId};
    if exam_focused {
        return true;
    }
    unsafe {
        let window = GetForegroundWindow();
        if window.0.is_null() {
            return false;
        }
        let mut pid = 0u32;
        GetWindowThreadProcessId(window, Some(&mut pid));
        pid == std::process::id()
    }
}

#[cfg(not(windows))]
fn app_in_foreground(exam_focused: bool) -> bool {
    exam_focused
}

/// The exam window's native handle for the lockdown backend: HWND, NSWindow* or GtkWindow*.
fn native_handle<R: Runtime>(window: &WebviewWindow<R>) -> Option<u64> {
    #[cfg(windows)]
    {
        window.hwnd().ok().map(|hwnd| hwnd.0 as isize as u64)
    }
    #[cfg(target_os = "macos")]
    {
        window.ns_window().ok().map(|ns| ns as u64)
    }
    #[cfg(target_os = "linux")]
    {
        window.gtk_window().ok().map(|gtk| pp_lockdown::linux::gtk_window_handle(&gtk))
    }
    #[cfg(not(any(windows, target_os = "macos", target_os = "linux")))]
    {
        let _ = window;
        None
    }
}

/// The GUI heartbeat (250 ms): workspace presence, monitor count, lockdown rules, clipboard.
pub fn start_monitor(app: AppHandle) {
    std::thread::Builder::new()
        .name("workspace".into())
        .spawn(move || {
            let mut clipboard: Option<arboard::Clipboard> = None;
            let mut tick: u64 = 0;
            let started = std::time::Instant::now();
            loop {
                std::thread::sleep(Duration::from_millis(250));
                tick += 1;
                let Some(controller) = app.try_state::<Arc<Controller>>().map(|s| s.inner().clone()) else { continue };
                let Some(session) = controller.session() else {
                    controller.workspace_ready.store(false, Ordering::Relaxed);
                    continue;
                };
                let monitors = app.available_monitors().map(|m| m.len() as u64).unwrap_or(1);
                session.platform.set_monitor_count(monitors);
                let exam = app.get_webview_window("exam");
                let (exists, visible, minimized, fullscreen, focused) = match &exam {
                    Some(w) => (true, w.is_visible().unwrap_or(false), w.is_minimized().unwrap_or(true), w.is_fullscreen().unwrap_or(false), w.is_focused().unwrap_or(false)),
                    None => (false, false, false, false, false),
                };
                // The main window in front is a leave; the exam window or one of its dialogs is not.
                let main_focused = app.get_webview_window("main").and_then(|w| w.is_focused().ok()).unwrap_or(false);
                let focused = focused || (!main_focused && exists && app_in_foreground(false));
                // Other apps still open before a locked exam: not ready (crate::apps).
                let present = exists && visible && !minimized && fullscreen && focused && session.apps_clear.load(Ordering::SeqCst);
                session.workspace.update(present);
                controller.workspace_ready.store(session.workspace.ready(), Ordering::Relaxed);
                let active = session.exam_active.load(Ordering::SeqCst);
                if let Some(w) = &exam {
                    // A frameless exam window that lost full screen is put back.
                    if exists && !fullscreen && !minimized && active {
                        let _ = w.set_fullscreen(true);
                    }
                }
                // Paste is blocked below the page too: while the exam runs and its window has the
                // focus, the clipboard is emptied so nothing copied elsewhere can be pasted in.
                if active && focused && tick % 4 == 0 {
                    let board = clipboard.get_or_insert_with(|| arboard::Clipboard::new().expect("clipboard"));
                    let _ = board.clear();
                }
                // Lockdown (pp-lockdown): rules, engage/release, and the backend's heartbeat.
                let view = session.agent_view();
                let (desired, ended) = {
                    let s = session.supervisor.lock().unwrap();
                    (s.desired.as_str().to_owned(), s.desired == pp_core::lifecycle::State::Ended)
                };
                let inputs = pp_lockdown::Inputs {
                    exiting: false,
                    ended,
                    policy: view.as_ref().and_then(|v| v.server.as_ref()).and_then(pp_lockdown::Policy::from_resumed),
                    desired_state: desired,
                    connected: view.as_ref().is_some_and(|v| v.connected),
                    disconnected_for_s: view.as_ref().and_then(|v| v.disconnected_since).map(|t| t.elapsed().as_secs_f64()).unwrap_or(f64::INFINITY),
                    window_exists: exists,
                    window_visible: visible,
                    window_minimized: minimized,
                    support_off: std::env::var("PHONE_PROCTOR_LOCKDOWN").map(|v| v == "off").unwrap_or(false),
                };
                let handle = exam.as_ref().and_then(native_handle);
                let events = session.lockdown.lock().unwrap_or_else(|e| e.into_inner()).tick(&inputs, handle, started.elapsed().as_secs_f64(), pp_core::clock::now_s());
                for event in events {
                    session.append("LOCKDOWN", event);
                }
            }
        })
        .expect("workspace thread");
}
