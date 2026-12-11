//! "Close other apps" before a locked exam (lockdown-spec, "Close other apps").
//!
//! When the exam policy has the lock on, the candidate closes every other app before the exam
//! window opens; until none is left the desktop does not report itself ready, so the server keeps
//! EXAM_START refused. Like the original app's "Unallowed Application Detected" screen
//! (assets/dashboard.html, screen/proctor_thread.py on master), the list updates live and the
//! exam goes on by itself once it is empty.
//!
//! An app is:
//! - a window the candidate could switch to (what Alt+Tab would show), on any virtual desktop;
//! - or one of the remote-access, chat and recording tools the original app blocked by name
//!   ([`BACKGROUND_TOOLS`]) still running in the candidate's session without a window (in the
//!   notification area).
//!
//! The candidate is never trapped: "I can't close them" ([`Gate::waive`]) lets the exam go on with
//! the apps left open, and the server shows staff which ones (LOCKDOWN `other_apps`, server
//! signals.ts). Window titles never leave the laptop, only app names.
//!
//! - [`is_other_app`], [`Gate`]: pure, tested on every OS.
//! - [`other_apps`] / [`close_apps`]: Windows. Closing only *asks* each window to close
//!   (`WM_CLOSE`, as its close button does): no process is ever killed, and an app may ask to save
//!   first. Never call these on the WebView thread: they make cross-process calls.
//! - macOS and Linux: a documented no-op that finds nothing, so the desktop reports ready as before
//!   (the kiosk presentation options on macOS and the X11 grab on Linux keep other apps out of
//!   reach during the exam anyway).

use std::collections::{BTreeMap, BTreeSet};

use serde::Serialize;
use serde_json::{json, Value};

/// One other app, as the candidate sees it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct OpenApp {
    /// The window (HWND), for closing exactly this one; the process id for a background tool.
    pub id: u64,
    pub title: String,
    /// The app's name from its executable ("notepad", "File Explorer"); empty when it says nothing
    /// more than the title (a Store app's frame host).
    pub app: String,
    /// A tool running without a window (closed from its icon near the clock, not by us).
    pub background: bool,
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

/// Remote-access, chat and recording tools that must not run in the background during a locked
/// exam: the original app's blocklist (screen/proctor_thread.py, network/advanced_monitor.py on
/// master) less the browsers, whose background processes (startup boost) are not the candidate's
/// doing; a browser with a window is listed like any other app.
pub const BACKGROUND_TOOLS: [&str; 11] = [
    "discord.exe",
    "teamviewer.exe",
    "anydesk.exe",
    "rustdesk.exe",
    "zoom.exe",
    "skype.exe",
    "whatsapp.exe",
    "telegram.exe",
    "obs64.exe",
    "obs32.exe",
    "obs.exe",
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

/// Whether a process without a listed window is a background tool the candidate must quit.
pub fn is_background_tool(process: &str) -> bool {
    let process = process.to_ascii_lowercase();
    BACKGROUND_TOOLS.contains(&process.as_str())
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

/// What the server is told about an app: its name, never its window title (a title can name a
/// document, a chat partner or a web page). A Store app's frame host says nothing more.
pub fn report_name(app: &OpenApp) -> String {
    if app.app.is_empty() {
        "Windows app".into()
    } else {
        app.app.chars().take(60).collect()
    }
}

/// "I can't close them" applies to the app, not one window of it (a new window of the same app
/// does not stop the exam again); a Store app is known by its title only.
fn waiver_key(app: &OpenApp) -> String {
    if app.app.is_empty() {
        format!("title:{}", app.title)
    } else {
        app.app.to_lowercase()
    }
}

/// At most this many app names per event.
const MAX_NAMES: usize = 20;

/// The close-apps gate of one exam session: which apps still hold the exam back, the ones the
/// candidate said they cannot close, and the LOCKDOWN `other_apps` event for the server.
#[derive(Debug, Default)]
pub struct Gate {
    /// "I can't close them": waiver key -> name reported.
    waived: BTreeMap<String, String>,
    /// Names of the apps that held the exam back since the last report.
    seen: BTreeSet<String>,
    /// Apps held the exam back since the last report.
    blocked: bool,
    reported: bool,
}

impl Gate {
    /// The apps the candidate still has to close: every other app they have not said they cannot.
    pub fn blocking(&mut self, apps: Vec<OpenApp>) -> Vec<OpenApp> {
        let list: Vec<OpenApp> = apps.into_iter().filter(|a| !self.waived.contains_key(&waiver_key(a))).collect();
        if !list.is_empty() {
            self.blocked = true;
            self.seen.extend(list.iter().map(report_name));
        }
        list
    }

    /// "I can't close them": these apps no longer hold the exam back. Staff are told which.
    pub fn waive(&mut self, apps: &[OpenApp]) {
        for app in apps {
            self.waived.insert(waiver_key(app), report_name(app));
        }
    }

    pub fn waived(&self) -> Vec<String> {
        self.waived.values().cloned().collect::<BTreeSet<_>>().into_iter().collect()
    }

    /// The gate let the exam go on: the event for the server (`event_type` LOCKDOWN, journaled by
    /// the app), the first time and again after every time apps held the exam back.
    /// `outcome`: `none` (nothing was open), `closed` (the candidate closed them all), or
    /// `left_open` (some are still open: the candidate said they cannot close them).
    pub fn passed(&mut self, now_epoch_s: f64) -> Option<Value> {
        if self.reported && !self.blocked {
            return None;
        }
        let left_open = self.waived();
        let outcome = if !left_open.is_empty() {
            "left_open"
        } else if self.blocked {
            "closed"
        } else {
            "none"
        };
        let apps: Vec<String> = self.seen.iter().take(MAX_NAMES).cloned().collect();
        let event = json!({
            "event_type": "LOCKDOWN", "capability": "workspace", "action": "other_apps", "outcome": outcome,
            "apps": apps, "left_open": left_open.into_iter().take(MAX_NAMES).collect::<Vec<_>>(), "observed_at": now_epoch_s,
        });
        self.reported = true;
        self.blocked = false;
        self.seen.clear();
        Some(event)
    }
}

/// The candidate's other open apps (Windows; empty elsewhere).
pub fn other_apps() -> Vec<OpenApp> {
    #[cfg(windows)]
    {
        let (windows, background) = win::scan();
        let mut apps: Vec<OpenApp> = windows
            .into_iter()
            .filter(|(_, facts)| is_other_app(facts))
            .map(|(id, facts)| OpenApp { id, app: app_name(&facts.process), title: facts.title, background: false })
            .collect();
        // A tool with a listed window is closed with it; only the windowless ones are added.
        for (pid, process) in background {
            let name = app_name(&process);
            if !apps.iter().any(|a| a.app.eq_ignore_ascii_case(&name)) {
                apps.push(OpenApp { id: pid as u64, title: name.clone(), app: name, background: true });
            }
        }
        apps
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
    /// Background tools: the candidate quits them from their icon.
    pub yourself: u32,
}

/// Ask exactly these listed apps' windows to close, like their close buttons, each only if it is
/// still another app's window. Kills nothing; background tools are left to the candidate.
pub fn close_apps(apps: &[OpenApp]) -> Closed {
    #[cfg_attr(not(windows), allow(unused_mut))]
    let mut closed = Closed { yourself: apps.iter().filter(|a| a.background).count() as u32, ..Closed::default() };
    #[cfg(windows)]
    {
        let wanted: std::collections::HashSet<u64> = apps.iter().filter(|a| !a.background).map(|a| a.id).collect();
        for (id, facts) in win::scan().0 {
            if !wanted.contains(&id) || !is_other_app(&facts) {
                continue;
            }
            if win::ask_to_close(id) {
                closed.asked += 1;
            } else {
                closed.refused += 1;
            }
        }
    }
    closed
}

#[cfg(windows)]
mod win {
    use std::collections::{HashMap, HashSet};

    use windows::core::BOOL;
    use windows::Win32::Foundation::{CloseHandle, HWND, LPARAM, WPARAM};
    use windows::Win32::Graphics::Dwm::{DwmGetWindowAttribute, DWMWA_CLOAKED};
    use windows::Win32::System::Diagnostics::ToolHelp::{CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W, TH32CS_SNAPPROCESS};
    use windows::Win32::System::RemoteDesktop::ProcessIdToSessionId;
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

    fn session_of(pid: u32) -> Option<u32> {
        let mut session = 0u32;
        unsafe { ProcessIdToSessionId(pid, &mut session) }.ok().map(|_| session)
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

    /// Every top-level window with what the filter needs to know, and the background tools
    /// running in this session: (pid, executable name).
    pub(super) fn scan() -> (Vec<(u64, WindowFacts)>, Vec<(u32, String)>) {
        let all = processes();
        let own = own_processes(&all, std::process::id());
        let mut handles: Vec<HWND> = Vec::new();
        unsafe {
            let _ = EnumWindows(Some(collect), LPARAM(&mut handles as *mut _ as isize));
        }
        let windows: Vec<(u64, WindowFacts)> = handles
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
            .collect();
        // Background tools: in the candidate's own session (a remote-access service in session 0
        // is not the candidate's to quit), one entry per tool.
        let mine = session_of(std::process::id());
        let mut seen = HashSet::new();
        let mut background: Vec<(u32, String)> = all
            .iter()
            .filter(|(pid, (_, name))| super::is_background_tool(name) && !own.contains(pid) && mine.is_some() && session_of(**pid) == mine)
            .map(|(&pid, (_, name))| (pid, name.clone()))
            .collect();
        background.sort();
        background.retain(|(_, name)| seen.insert(name.to_ascii_lowercase()));
        (windows, background)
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

    fn open(id: u64, title: &str, name: &str) -> OpenApp {
        OpenApp { id, title: title.into(), app: name.into(), background: false }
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
    fn background_tools_are_the_original_blocklist_without_browsers() {
        for tool in ["Discord.exe", "TeamViewer.exe", "AnyDesk.exe", "zoom.exe", "Telegram.exe", "obs64.exe"] {
            assert!(is_background_tool(tool), "{tool}");
        }
        for other in ["msedge.exe", "chrome.exe", "notepad.exe", "explorer.exe", ""] {
            assert!(!is_background_tool(other), "{other}");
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
    fn the_server_gets_app_names_never_titles() {
        assert_eq!(report_name(&open(1, "secret.docx - Word", "WINWORD")), "WINWORD");
        assert_eq!(report_name(&open(2, "Mail - someone@example.com", "")), "Windows app");
    }

    #[test]
    fn nothing_open_passes_at_once_and_is_reported_once() {
        let mut gate = Gate::default();
        assert!(gate.blocking(vec![]).is_empty());
        let event = gate.passed(100.0).unwrap();
        assert_eq!(event["action"], "other_apps");
        assert_eq!(event["event_type"], "LOCKDOWN");
        assert_eq!(event["outcome"], "none");
        assert_eq!(event["apps"], json!([]));
        assert!(gate.passed(101.0).is_none(), "reported once");
    }

    #[test]
    fn apps_closed_by_the_candidate_are_reported_by_name() {
        let mut gate = Gate::default();
        let listed = gate.blocking(vec![open(1, "Untitled - Notepad", "notepad"), open(2, "Downloads", "File Explorer")]);
        assert_eq!(listed.len(), 2);
        assert_eq!(gate.blocking(vec![open(1, "Untitled - Notepad", "notepad")]).len(), 1, "the list updates live");
        assert!(gate.blocking(vec![]).is_empty());
        let event = gate.passed(100.0).unwrap();
        assert_eq!(event["outcome"], "closed");
        assert_eq!(event["apps"], json!(["File Explorer", "notepad"]));
        assert_eq!(event["left_open"], json!([]));
        assert!(!event.to_string().contains("Untitled"), "no titles");
        assert!(gate.passed(101.0).is_none());
        // An app opened again while the exam window waited: reported again once it is closed.
        assert_eq!(gate.blocking(vec![open(3, "Calculator", "")]).len(), 1);
        assert!(gate.blocking(vec![]).is_empty());
        assert_eq!(gate.passed(102.0).unwrap()["apps"], json!(["Windows app"]));
    }

    #[test]
    fn i_cant_close_them_lets_the_exam_go_on_and_tells_staff() {
        let mut gate = Gate::default();
        let listed = gate.blocking(vec![open(1, "Admin tool", "tool"), open(2, "Untitled - Notepad", "notepad")]);
        gate.waive(&listed);
        assert!(gate.blocking(vec![open(1, "Admin tool", "tool"), open(5, "Another tool window", "tool")]).is_empty(), "the app, not one window, is waived");
        assert_eq!(gate.blocking(vec![open(9, "Paint", "mspaint")]).len(), 1, "a new app still holds the exam back");
        assert!(gate.blocking(vec![open(1, "Admin tool", "tool")]).is_empty());
        let event = gate.passed(100.0).unwrap();
        assert_eq!(event["outcome"], "left_open");
        assert_eq!(event["left_open"], json!(["notepad", "tool"]));
        assert_eq!(event["apps"], json!(["mspaint", "notepad", "tool"]));
        assert_eq!(gate.waived(), vec!["notepad".to_owned(), "tool".to_owned()]);
    }

    #[test]
    fn closing_leaves_background_tools_to_the_candidate() {
        let tool = OpenApp { id: 4242, title: "Discord".into(), app: "Discord".into(), background: true };
        assert_eq!(close_apps(&[tool]), Closed { asked: 0, refused: 0, yourself: 1 });
        assert_eq!(close_apps(&[]), Closed::default());
    }

    #[test]
    fn nothing_is_found_where_it_is_not_implemented() {
        if cfg!(not(windows)) {
            assert!(other_apps().is_empty());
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
