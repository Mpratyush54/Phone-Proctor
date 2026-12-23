//! Real-OS test harness for pp-lockdown (a test tool, never shipped): opens a full-screen window
//! with a text field, drives the [`Controller`] from a worker thread exactly like the app's 250 ms
//! GUI heartbeat, and prints every LOCKDOWN event as one JSON line on stdout.
//!
//!   lockdown_probe [--seconds N] [--hang-at S --hang-for D] [--crash-at S] [--assistive narrator,magnifier]
//!
//! - `--hang-at/--hang-for`: the heartbeat stops for D seconds (a hung GUI): the backend must
//!   release by itself (`released` / `not_responding`) and engage again afterwards.
//! - `--crash-at`: the process aborts while locked: the keyboard must be free afterwards.
//! - At the end it prints the text typed into the field (`{"probe":"text"}`), so a test can show
//!   that ordinary typing still reaches the exam while locked.

use std::io::Write;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use pp_lockdown::{Controller, Inputs, Policy, Release};
use serde_json::{json, Value};

struct Args {
    seconds: f64,
    hang_at: Option<f64>,
    hang_for: f64,
    crash_at: Option<f64>,
    assistive: Vec<String>,
    /// Register raw keyboard input in this process, as Tauri's windowing layer (tao) does in the app.
    raw_keyboard: bool,
}

fn args() -> Args {
    let all: Vec<String> = std::env::args().skip(1).collect();
    let get = |name: &str| all.iter().position(|a| a == name).and_then(|i| all.get(i + 1)).cloned();
    Args {
        seconds: get("--seconds").and_then(|v| v.parse().ok()).unwrap_or(60.0),
        hang_at: get("--hang-at").and_then(|v| v.parse().ok()),
        hang_for: get("--hang-for").and_then(|v| v.parse().ok()).unwrap_or(6.0),
        crash_at: get("--crash-at").and_then(|v| v.parse().ok()),
        assistive: get("--assistive").map(|v| v.split(',').map(str::to_owned).collect()).unwrap_or_default(),
        raw_keyboard: all.iter().any(|a| a == "--register-raw-keyboard"),
    }
}

fn say(value: Value) {
    let mut out = std::io::stdout().lock();
    let _ = writeln!(out, "{value}");
    let _ = out.flush();
}

fn epoch() -> f64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs_f64()).unwrap_or(0.0)
}

/// The app's heartbeat, on its own thread. Calls `quit` when done.
fn heartbeat(handle: u64, args: Args, done: Arc<AtomicBool>, quit: impl Fn() + Send + 'static) {
    std::thread::spawn(move || {
        let mut controller = Controller::new(pp_lockdown::platform_backend());
        let inputs = Inputs {
            policy: Some(Policy { enabled: true, assistive: args.assistive.clone(), screen_streamed: true }),
            desired_state: "IN_EXAM".into(),
            connected: true,
            window_exists: true,
            window_visible: true,
            ..Inputs::default()
        };
        let started = Instant::now();
        say(json!({"probe": "ready", "handle": handle, "pid": std::process::id()}));
        let mut hung_reported = false;
        loop {
            std::thread::sleep(Duration::from_millis(250));
            let t = started.elapsed().as_secs_f64();
            if args.crash_at.is_some_and(|at| t >= at) {
                say(json!({"probe": "crash", "t": t}));
                std::process::abort();
            }
            if t >= args.seconds {
                break;
            }
            if let Some(at) = args.hang_at {
                if t >= at && t < at + args.hang_for {
                    if !hung_reported {
                        hung_reported = true;
                        say(json!({"probe": "hang", "t": t}));
                    }
                    continue;
                }
            }
            for event in controller.tick(&inputs, Some(handle), t, epoch()) {
                say(json!({"t": (t * 100.0).round() / 100.0, "event": event}));
            }
        }
        for event in controller.release_all(Release::AppExit, epoch()) {
            say(json!({"event": event}));
        }
        done.store(true, Ordering::SeqCst);
        quit();
    });
}

#[cfg(windows)]
fn main() {
    use windows::core::{w, PCWSTR};
    use windows::Win32::Foundation::{HINSTANCE, HWND, LPARAM, LRESULT, WPARAM};
    use windows::Win32::Graphics::Gdi::{GetStockObject, HBRUSH, WHITE_BRUSH};
    use windows::Win32::System::LibraryLoader::GetModuleHandleW;
    use windows::Win32::UI::WindowsAndMessaging::*;

    static EDIT: std::sync::atomic::AtomicIsize = std::sync::atomic::AtomicIsize::new(0);
    unsafe extern "system" fn proc(window: HWND, msg: u32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
        if msg == WM_DESTROY {
            PostQuitMessage(0);
            return LRESULT(0);
        }
        if msg == WM_SETFOCUS {
            // Like a real app: the text field gets the keyboard whenever the window is activated.
            let edit = EDIT.load(Ordering::SeqCst);
            if edit != 0 {
                let _ = windows::Win32::UI::Input::KeyboardAndMouse::SetFocus(Some(HWND(edit as *mut _)));
                return LRESULT(0);
            }
        }
        DefWindowProcW(window, msg, wparam, lparam)
    }

    let args = args();
    unsafe {
        let module = GetModuleHandleW(PCWSTR::null()).ok().map(|m| HINSTANCE(m.0));
        let class = WNDCLASSW {
            lpfnWndProc: Some(proc),
            hInstance: module.unwrap_or_default(),
            lpszClassName: w!("PpLockdownProbe"),
            hbrBackground: HBRUSH(GetStockObject(WHITE_BRUSH).0),
            ..Default::default()
        };
        RegisterClassW(&class);
        let (width, height) = (GetSystemMetrics(SM_CXSCREEN), GetSystemMetrics(SM_CYSCREEN));
        let window = CreateWindowExW(WS_EX_APPWINDOW, w!("PpLockdownProbe"), w!("Lockdown Probe"), WS_POPUP | WS_VISIBLE, 0, 0, width, height, None, None, module, None)
            .expect("window");
        let edit = CreateWindowExW(
            WS_EX_CLIENTEDGE,
            w!("EDIT"),
            w!(""),
            WS_CHILD | WS_VISIBLE | WINDOW_STYLE(0x0004 /* ES_MULTILINE */),
            width / 4,
            height / 4,
            width / 2,
            height / 4,
            Some(window),
            None,
            module,
            None,
        )
        .expect("edit");
        EDIT.store(edit.0 as isize, Ordering::SeqCst);
        if args.raw_keyboard {
            use windows::Win32::UI::Input::{RegisterRawInputDevices, RAWINPUTDEVICE, RIDEV_INPUTSINK};
            let device = RAWINPUTDEVICE { usUsagePage: 0x01, usUsage: 0x06, dwFlags: RIDEV_INPUTSINK, hwndTarget: window };
            let ok = RegisterRawInputDevices(&[device], std::mem::size_of::<RAWINPUTDEVICE>() as u32).is_ok();
            say(json!({"probe": "raw_keyboard_registered", "ok": ok}));
        }
        let _ = windows::Win32::UI::Input::KeyboardAndMouse::SetFocus(Some(edit));
        let _ = SetForegroundWindow(window);
        let done = Arc::new(AtomicBool::new(false));
        let main_thread = windows::Win32::System::Threading::GetCurrentThreadId();
        let hwnd_value = window.0 as isize as u64;
        heartbeat(hwnd_value, args, done, move || {
            let _ = PostThreadMessageW(main_thread, WM_QUIT, WPARAM(0), LPARAM(0));
        });
        let mut msg = MSG::default();
        while GetMessageW(&mut msg, None, 0, 0).as_bool() {
            let _ = TranslateMessage(&msg);
            DispatchMessageW(&msg);
        }
        let mut text = [0u16; 512];
        let len = GetWindowTextW(edit, &mut text) as usize;
        say(json!({"probe": "text", "value": String::from_utf16_lossy(&text[..len])}));
        say(json!({"probe": "done"}));
    }
}

#[cfg(target_os = "linux")]
fn main() {
    use gtk::prelude::*;

    let args = args();
    gtk::init().expect("gtk");
    let window = gtk::Window::new(gtk::WindowType::Toplevel);
    window.set_title("Lockdown Probe");
    let text = gtk::TextView::new();
    window.add(&text);
    window.fullscreen();
    window.show_all();
    text.grab_focus();
    let handle = pp_lockdown::linux::gtk_window_handle(&window);
    let done = Arc::new(AtomicBool::new(false));
    heartbeat(handle, args, done, || {
        glib::MainContext::default().invoke(gtk::main_quit);
    });
    gtk::main();
    let buffer = text.buffer().expect("buffer");
    let value = buffer.text(&buffer.start_iter(), &buffer.end_iter(), false).map(|s| s.to_string()).unwrap_or_default();
    say(json!({"probe": "text", "value": value}));
    say(json!({"probe": "done"}));
}

#[cfg(not(any(windows, target_os = "linux")))]
fn main() {
    // macOS: the backend needs an NSWindow from a running NSApplication; exercised through the app.
    let _ = (args(), heartbeat as fn(u64, Args, Arc<AtomicBool>, fn()));
    say(json!({"probe": "unsupported"}));
}
