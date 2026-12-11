//! Real-OS test helper for the lock (a test tool, never shipped), run as a separate process next to
//! `lockdown_probe` or the app:
//!
//!   desktop_tool switch right|left|new|remove
//!                                        Win+Ctrl+Right/Left/D/F4, marked as the app's own input so
//!                                        the lock's hook lets it through: stands in for a touchpad
//!                                        swipe, which no test can make. `remove` closes the current
//!                                        virtual desktop (its windows move to the one beside it).
//!   desktop_tool describe <hwnd>         is the window on the current virtual desktop, and in front
//!   desktop_tool front <pid>             is a window of process <pid> in front, on the current
//!                                        virtual desktop (the exam brought back)
//!   desktop_tool apps                    the other open apps the "Close other apps" screen lists
//!   desktop_tool close <text>            ask only the listed apps whose title contains <text> to
//!                                        close (WM_CLOSE), as "Close them for me" does; never all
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
    use windows::Win32::UI::WindowsAndMessaging::{GetForegroundWindow, GetWindowThreadProcessId};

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
                Some("remove") => &[0x5B, 0x11, 0x73],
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
        Some("bench") => {
            let window: u64 = args.get(1).and_then(|v| v.parse().ok()).unwrap_or_else(|| unsafe { GetForegroundWindow().0 as isize as u64 });
            println!("{}", json!({"window": window, "bench": pp_lockdown::vdesktop::bench(window)}));
        }
        Some("front") => {
            let pid: u32 = args.get(1).and_then(|v| v.parse().ok()).unwrap_or(0);
            let window = unsafe { GetForegroundWindow() };
            let mut owner = 0u32;
            unsafe { GetWindowThreadProcessId(window, Some(&mut owner)) };
            let id = window.0 as isize as u64;
            let on_current = !window.0.is_null() && pp_lockdown::vdesktop::describe(id).starts_with("on_current=Some(true)");
            println!("{}", json!({"foreground": id, "foreground_pid": owner, "ours": pid != 0 && owner == pid, "on_current_desktop": on_current, "desktop": pp_lockdown::vdesktop::describe(id)}));
        }
        Some("apps") => {
            println!("{}", json!({"apps": pp_lockdown::apps::other_apps()}));
        }
        Some("close") if args.get(1).is_some_and(|t| !t.is_empty()) => {
            let text = &args[1];
            let matching: Vec<_> = pp_lockdown::apps::other_apps().into_iter().filter(|a| !a.background && a.title.contains(text.as_str())).collect();
            println!("{}", json!({"matching": matching, "closed": pp_lockdown::apps::close_apps(&matching)}));
        }
        _ => println!("{}", json!({"error": "usage: desktop_tool switch right|left|new|remove | describe <hwnd> | front <pid> | apps | close <title text>"})),
    }
    pp_lockdown::vdesktop::leak_thread_manager();
}
