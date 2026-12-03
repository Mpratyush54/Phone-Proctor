//! Real-OS test helper for the lock (a test tool, never shipped), run as a separate process next to
//! `lockdown_probe` or the app:
//!
//!   desktop_tool switch right|left|new   Win+Ctrl+Right/Left/D, marked as the app's own input so the
//!                                        lock's hook lets it through: stands in for a touchpad swipe,
//!                                        which no test can make.
//!   desktop_tool describe <hwnd>         is the window on the current virtual desktop, and in front
//!   desktop_tool apps                    the other open apps the "Close other apps" screen lists
//!   desktop_tool close                   ask them to close (WM_CLOSE), as "Close them for me" does
//!
//! Every answer is one JSON line on stdout.

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    #[cfg(windows)]
    {
        windows_main(&args);
    }
    #[cfg(not(windows))]
    {
        let _ = args;
        println!("{}", serde_json::json!({"error": "Windows only"}));
    }
}

#[cfg(windows)]
fn windows_main(args: &[String]) {
    use serde_json::json;
    use windows::Win32::UI::Input::KeyboardAndMouse::{SendInput, INPUT, INPUT_0, INPUT_KEYBOARD, KEYBDINPUT, KEYBD_EVENT_FLAGS, KEYEVENTF_EXTENDEDKEY, KEYEVENTF_KEYUP, VIRTUAL_KEY};
    use windows::Win32::UI::WindowsAndMessaging::GetForegroundWindow;

    let chord = |keys: &[u16]| {
        let key = |vk: u16, up: bool| {
            let mut flags = if up { KEYEVENTF_KEYUP } else { KEYBD_EVENT_FLAGS(0) };
            if matches!(vk, 0x5B | 0x25 | 0x27) {
                flags |= KEYEVENTF_EXTENDEDKEY; // LWin and the arrows
            }
            INPUT { r#type: INPUT_KEYBOARD, Anonymous: INPUT_0 { ki: KEYBDINPUT { wVk: VIRTUAL_KEY(vk), wScan: 0, dwFlags: flags, time: 0, dwExtraInfo: pp_lockdown::keys::OWN_INPUT } } }
        };
        let inputs: Vec<INPUT> = keys.iter().map(|&k| key(k, false)).chain(keys.iter().rev().map(|&k| key(k, true))).collect();
        unsafe { SendInput(&inputs, std::mem::size_of::<INPUT>() as i32) as usize == inputs.len() }
    };
    let foreground = || unsafe { GetForegroundWindow().0 as isize as u64 };
    match args.first().map(String::as_str) {
        Some("switch") => {
            let keys: &[u16] = match args.get(1).map(String::as_str) {
                Some("left") => &[0x5B, 0x11, 0x25],
                Some("new") => &[0x5B, 0x11, 0x44],
                _ => &[0x5B, 0x11, 0x27],
            };
            let before = foreground();
            let sent = chord(keys);
            std::thread::sleep(std::time::Duration::from_millis(600));
            println!("{}", json!({"switch": args.get(1), "sent": sent, "foreground_before": before, "foreground_after": foreground()}));
        }
        Some("describe") => {
            let window: u64 = args.get(1).and_then(|v| v.parse().ok()).unwrap_or(0);
            println!("{}", json!({"window": window, "foreground": foreground(), "in_front": foreground() == window, "desktop": pp_lockdown::vdesktop::describe(window)}));
        }
        Some("apps") => {
            println!("{}", json!({"apps": pp_lockdown::apps::other_apps()}));
        }
        Some("close") => {
            println!("{}", json!({"closed": pp_lockdown::apps::close_other_apps()}));
        }
        _ => println!("{}", json!({"error": "usage: desktop_tool switch right|left|new | describe <hwnd> | apps | close"})),
    }
}
