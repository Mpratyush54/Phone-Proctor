//! "Close other apps" before a locked exam (lockdown-spec, "Close other apps").
//!
//! When the exam policy has the lock on, the candidate closes every other app before the exam
//! window opens; until none is left the desktop does not report itself ready, so the server keeps
//! EXAM_START refused. An app is a window the candidate could switch to: what Alt+Tab would show.
//!
//! - [`is_other_app`]: the filter, pure and tested on every OS.
//! - [`other_apps`] / [`close_other_apps`]: Windows. Closing only *asks* each window to close
//!   (`WM_CLOSE`, as its close button does): no process is ever killed, and an app may ask to save
//!   first. Never call these on the WebView thread: they make cross-process calls.
//! - macOS and Linux: a documented no-op that finds nothing, so the desktop reports ready as before
//!   (the kiosk presentation options on macOS and the X11 grab on Linux keep other apps out of
//!   reach during the exam anyway).

use serde::Serialize;

/// One other app's window, as the candidate sees it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct OpenApp {
    /// The window (HWND), for closing exactly this one.
    pub id: u64,
    pub title: String,
    /// The app's name from its executable ("notepad", "File Explorer"); empty when it says nothing
    /// more than the title (a Store app's frame host).
    pub app: String,
}

/// What is known about one top-level window, for [`is_other_app`].
#[derive(Debug, Clone, Default)]
pub struct WindowFacts {
    pub visible: bool,
    /// Owned windows (dialogs, popups) go with their owner.
    pub has_owner: bool,
    pub tool_window: bool,
    /// WS_EX_APPWINDOW: on the taskbar even if a tool window.
    pub app_window: bool,
    pub no_activate: bool,
    /// DWM-cloaked: a suspended Store app's frame, shell UI, or a window on another virtual desktop.
    pub cloaked: bool,
    /// Explorer says the window is on another virtual desktop (only asked for cloaked windows).
    pub on_other_desktop: bool,
    pub title: String,
    pub class: String,
    /// Executable file name ("notepad.exe").
    pub process: String,
    /// The exam app's own: its process, a process it started (WebView2), or owned by its windows.
    pub own: bool,
}

/// The shell's own windows: the desktop, the taskbars, Start, flyouts, input UI, and the lock's
/// own helper windows.
const SHELL_CLASSES: [&str; 18] = [
    "Progman",
    "WorkerW",
    "Shell_TrayWnd",
    "Shell_SecondaryTrayWnd",
    "Windows.UI.Core.CoreWindow",
    "NotifyIconOverflowWindow",
    "TopLevelWindowForOverflowXamlIsland",
    "XamlExplorerHostIslandWindow",
    "Xaml_WindowedPopupClass",
    "ForegroundStaging",
    "MultitaskingViewFrame",
    "TaskListThumbnailWnd",
    "EdgeUiInputTopWndClass",
    "EdgeUiInputWndClass",
    "ApplicationManager_DesktopShellWindow",
    "Shell_InputSwitchTopLevelWindow",
    "PhoneProctorLockdownCover",
    "PhoneProctorDesktopProbe",
];

/// System processes whose windows are part of Windows itself, never an app to close.
const SYSTEM_PROCESSES: [&str; 15] = [
    "shellexperiencehost.exe",
    "startmenuexperiencehost.exe",
    "searchhost.exe",
    "searchapp.exe",
    "searchui.exe",
    "textinputhost.exe",
    "lockapp.exe",
    "shellhost.exe",
    "dwm.exe",
    "ctfmon.exe",
    "sihost.exe",
    "widgets.exe",
    "peopleexperiencehost.exe",
    "screenclippinghost.exe",
    "logonui.exe",
];

/// Whether the candidate has to close this window before a locked exam.
pub fn is_other_app(w: &WindowFacts) -> bool {
    if w.own || !w.visible || w.has_owner || w.title.trim().is_empty() {
        return false;
    }
    // Not on the taskbar or in Alt+Tab: helper and notification windows.
    if (w.tool_window || w.no_activate) && !w.app_window {
        return false;
    }
    // Cloaked windows are hidden, except the ones on another virtual desktop: a swipe away.
    if w.cloaked && !w.on_other_desktop {
        return false;
    }
    if SHELL_CLASSES.iter().any(|c| c.eq_ignore_ascii_case(&w.class)) {
        return false;
    }
    let process = w.process.to_ascii_lowercase();
    !SYSTEM_PROCESSES.contains(&process.as_str())
}

/// The name shown under the title: the executable without ".exe"; File Explorer by its name;
/// nothing for a Store app's frame host (its title already names the app).
pub fn app_name(process: &str) -> String {
    let lower = process.to_ascii_lowercase();
    let stem = lower.strip_suffix(".exe").unwrap_or(&lower);
    match stem {
        "explorer" => "File Explorer".into(),
        "applicationframehost" => String::new(),
        _ => process.strip_suffix(".exe").or_else(|| process.strip_suffix(".EXE")).unwrap_or(process).to_owned(),
    }
}

/// The candidate's other open apps (Windows; empty elsewhere).
pub fn other_apps() -> Vec<OpenApp> {
    #[cfg(windows)]
    {
        win::windows()
            .into_iter()
            .filter(|(_, facts)| is_other_app(facts))
            .map(|(id, facts)| OpenApp { id, app: app_name(&facts.process), title: facts.title })
            .collect()
    }
    #[cfg(not(windows))]
    {
        Vec::new()
    }
}

/// What "Close them for me" did.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize)]
pub struct Closed {
    /// Windows asked to close.
    pub asked: u32,
    /// Windows that refused the request (an app running as administrator).
    pub refused: u32,
}

/// Ask every other app's window to close, like its close button. Kills nothing.
pub fn close_other_apps() -> Closed {
    #[cfg(windows)]
    {
        let mut closed = Closed::default();
        for (id, facts) in win::windows() {
            if !is_other_app(&facts) {
                continue;
            }
            if win::ask_to_close(id) {
                closed.asked += 1;
            } else {
                closed.refused += 1;
            }
        }
        closed
    }
    #[cfg(not(windows))]
    {
        Closed::default()
    }
}

#[cfg(windows)]
mod win {
    use std::collections::{HashMap, HashSet};

    use windows::core::BOOL;
    use windows::Win32::Foundation::{CloseHandle, HWND, LPARAM, WPARAM};
    use windows::Win32::Graphics::Dwm::{DwmGetWindowAttribute, DWMWA_CLOAKED};
    use windows::Win32::System::Diagnostics::ToolHelp::{CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W, TH32CS_SNAPPROCESS};
    use windows::Win32::UI::WindowsAndMessaging::*;

    use super::WindowFacts;

    /// Every process: pid -> (parent pid, executable name).
    fn processes() -> HashMap<u32, (u32, String)> {
        let mut all = HashMap::new();
        unsafe {
            let Ok(snapshot) = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) else { return all };
            let mut entry = PROCESSENTRY32W { dwSize: std::mem::size_of::<PROCESSENTRY32W>() as u32, ..Default::default() };
            let mut ok = Process32FirstW(snapshot, &mut entry).is_ok();
            while ok {
                let len = entry.szExeFile.iter().position(|&c| c == 0).unwrap_or(entry.szExeFile.len());
                all.insert(entry.th32ProcessID, (entry.th32ParentProcessID, String::from_utf16_lossy(&entry.szExeFile[..len])));
                ok = Process32NextW(snapshot, &mut entry).is_ok();
            }
            let _ = CloseHandle(snapshot);
        }
        all
    }

    /// This process and every process it started, transitively (the WebView2 processes).
    pub(super) fn own_processes(all: &HashMap<u32, (u32, String)>, own: u32) -> HashSet<u32> {
        let mut set = HashSet::from([own]);
        loop {
            let before = set.len();
            for (&pid, &(parent, _)) in all {
                // A pid of 0 or a process that is its own parent never joins by itself.
                if pid != 0 && pid != parent && set.contains(&parent) {
                    set.insert(pid);
                }
            }
            if set.len() == before {
                return set;
            }
        }
    }

    unsafe extern "system" fn collect(window: HWND, data: LPARAM) -> BOOL {
        let list = &mut *(data.0 as *mut Vec<HWND>);
        list.push(window);
        BOOL(1)
    }

    fn text(window: HWND) -> String {
        let mut buffer = [0u16; 256];
        let len = unsafe { GetWindowTextW(window, &mut buffer) }.max(0) as usize;
        String::from_utf16_lossy(&buffer[..len])
    }

    fn class(window: HWND) -> String {
        let mut buffer = [0u16; 256];
        let len = unsafe { GetClassNameW(window, &mut buffer) }.max(0) as usize;
        String::from_utf16_lossy(&buffer[..len])
    }

    fn pid(window: HWND) -> u32 {
        let mut pid = 0u32;
        unsafe {
            GetWindowThreadProcessId(window, Some(&mut pid));
        }
        pid
    }

    /// Every top-level window with what the filter needs to know.
    pub(super) fn windows() -> Vec<(u64, WindowFacts)> {
        let all = processes();
        let own = own_processes(&all, std::process::id());
        let mut handles: Vec<HWND> = Vec::new();
        unsafe {
            let _ = EnumWindows(Some(collect), LPARAM(&mut handles as *mut _ as isize));
        }
        handles
            .into_iter()
            .map(|window| unsafe {
                let ex = WINDOW_EX_STYLE(GetWindowLongW(window, GWL_EXSTYLE) as u32);
                let mut cloaked = 0u32;
                let _ = DwmGetWindowAttribute(window, DWMWA_CLOAKED, &mut cloaked as *mut u32 as *mut _, std::mem::size_of::<u32>() as u32);
                let owner = GetWindow(window, GW_OWNER).unwrap_or_default();
                let root_owner = GetAncestor(window, GA_ROOTOWNER);
                let pid = pid(window);
                let visible = IsWindowVisible(window).as_bool();
                let facts = WindowFacts {
                    visible,
                    has_owner: !owner.0.is_null(),
                    tool_window: ex.contains(WS_EX_TOOLWINDOW),
                    app_window: ex.contains(WS_EX_APPWINDOW),
                    no_activate: ex.contains(WS_EX_NOACTIVATE),
                    cloaked: cloaked != 0,
                    // Only asked when it matters: a cross-process call into explorer.
                    on_other_desktop: visible && cloaked != 0 && crate::vdesktop::on_other_desktop(window.0 as isize as u64),
                    title: text(window),
                    class: class(window),
                    process: all.get(&pid).map(|(_, name)| name.clone()).unwrap_or_default(),
                    own: own.contains(&pid) || (!root_owner.0.is_null() && own.contains(&self::pid(root_owner))),
                };
                (window.0 as isize as u64, facts)
            })
            .collect()
    }

    /// Post WM_CLOSE (never waits on the app). The app may bring a save prompt forward.
    pub(super) fn ask_to_close(id: u64) -> bool {
        let window = HWND(id as isize as *mut core::ffi::c_void);
        unsafe {
            let _ = AllowSetForegroundWindow(pid(window));
            PostMessageW(Some(window), WM_CLOSE, WPARAM(0), LPARAM(0)).is_ok()
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn app(title: &str, process: &str) -> WindowFacts {
        WindowFacts { visible: true, title: title.into(), class: "Notepad".into(), process: process.into(), ..WindowFacts::default() }
    }

    #[test]
    fn an_ordinary_app_window_is_listed() {
        assert!(is_other_app(&app("Untitled - Notepad", "notepad.exe")));
        assert!(is_other_app(&WindowFacts { class: "CabinetWClass".into(), ..app("Documents", "explorer.exe") }), "a File Explorer window is an app");
        assert!(is_other_app(&WindowFacts { class: "ApplicationFrameWindow".into(), ..app("Settings", "ApplicationFrameHost.exe") }));
        assert!(is_other_app(&WindowFacts { tool_window: true, app_window: true, ..app("Chat", "chat.exe") }), "APPWINDOW puts a tool window on the taskbar");
    }

    #[test]
    fn the_exam_apps_own_windows_are_never_listed() {
        assert!(!is_other_app(&WindowFacts { own: true, ..app("Phone-Proctor Exam", "phone-proctor-exam.exe") }));
        assert!(!is_other_app(&WindowFacts { own: true, ..app("Select", "msedgewebview2.exe") }));
    }

    #[test]
    fn hidden_owned_untitled_and_helper_windows_are_not_apps() {
        assert!(!is_other_app(&WindowFacts { visible: false, ..app("Hidden", "notepad.exe") }));
        assert!(!is_other_app(&WindowFacts { has_owner: true, ..app("Save As", "notepad.exe") }), "a save prompt goes with its app");
        assert!(!is_other_app(&app("   ", "notepad.exe")));
        assert!(!is_other_app(&WindowFacts { tool_window: true, ..app("Tray helper", "helper.exe") }));
        assert!(!is_other_app(&WindowFacts { no_activate: true, ..app("Toast", "helper.exe") }));
    }

    #[test]
    fn cloaked_windows_count_only_on_another_virtual_desktop() {
        assert!(!is_other_app(&WindowFacts { cloaked: true, ..app("Calculator", "ApplicationFrameHost.exe") }), "a suspended Store app");
        assert!(is_other_app(&WindowFacts { cloaked: true, on_other_desktop: true, ..app("Untitled - Notepad", "notepad.exe") }), "a swipe away");
    }

    #[test]
    fn the_shell_and_system_windows_are_not_apps() {
        for class in ["Progman", "WorkerW", "Shell_TrayWnd", "Shell_SecondaryTrayWnd", "Windows.UI.Core.CoreWindow", "PhoneProctorLockdownCover", "progman"] {
            assert!(!is_other_app(&WindowFacts { class: class.into(), ..app("Program Manager", "explorer.exe") }), "{class}");
        }
        for process in ["ShellExperienceHost.exe", "StartMenuExperienceHost.exe", "SearchHost.exe", "TextInputHost.exe", "LockApp.exe", "dwm.exe"] {
            assert!(!is_other_app(&app("Windows Shell Experience Host", process)), "{process}");
        }
    }

    #[test]
    fn app_names_are_readable() {
        assert_eq!(app_name("notepad.exe"), "notepad");
        assert_eq!(app_name("Code.exe"), "Code");
        assert_eq!(app_name("explorer.exe"), "File Explorer");
        assert_eq!(app_name("ApplicationFrameHost.exe"), "");
        assert_eq!(app_name(""), "");
    }

    #[test]
    fn nothing_is_found_or_closed_where_it_is_not_implemented() {
        if cfg!(not(windows)) {
            assert!(other_apps().is_empty());
            assert_eq!(close_other_apps(), Closed::default());
        }
    }

    #[cfg(windows)]
    #[test]
    fn processes_started_by_the_app_are_its_own() {
        use std::collections::HashMap;
        let all: HashMap<u32, (u32, String)> = [
            (10, (1, "phone-proctor-exam.exe".to_owned())),
            (11, (10, "msedgewebview2.exe".to_owned())),
            (12, (11, "msedgewebview2.exe".to_owned())),
            (20, (1, "notepad.exe".to_owned())),
            (0, (0, "System Idle Process".to_owned())),
        ]
        .into_iter()
        .collect();
        let own = win::own_processes(&all, 10);
        assert_eq!(own, [10, 11, 12].into_iter().collect());
    }
}
