// Temporary debugging aid (not committed).
use windows_sys::Win32::Foundation::{BOOL, HWND, LPARAM};
use windows_sys::Win32::Graphics::Dwm::{DwmGetWindowAttribute, DWMWA_CLOAKED};
use windows_sys::Win32::UI::WindowsAndMessaging::*;

unsafe extern "system" fn visit(hwnd: HWND, data: LPARAM) -> BOOL {
    let out = &mut *(data as *mut Vec<(u32, u32, bool, bool, bool)>);
    let mut pid = 0u32;
    GetWindowThreadProcessId(hwnd, &mut pid);
    let mut cloaked = 0u32;
    DwmGetWindowAttribute(hwnd, DWMWA_CLOAKED as u32, (&mut cloaked as *mut u32).cast(), 4);
    let visible = IsWindowVisible(hwnd) != 0;
    let owned = !GetWindow(hwnd, GW_OWNER).is_null();
    let tool = (GetWindowLongW(hwnd, GWL_EXSTYLE) as u32) & WS_EX_TOOLWINDOW != 0;
    out.push((pid, cloaked, visible, owned, tool));
    1
}

fn main() {
    let facts = pp_core::audit::collect();
    let list = facts.processes.unwrap();
    let names: std::collections::HashMap<u32, String> = list.iter().map(|p| (p.pid, p.name.clone())).collect();
    let mut wins: Vec<(u32, u32, bool, bool, bool)> = Vec::new();
    unsafe { EnumWindows(Some(visit), &mut wins as *mut _ as LPARAM) };
    let mut summary = std::collections::BTreeMap::<String, Vec<String>>::new();
    for (pid, cloaked, visible, owned, tool) in wins {
        if !visible { continue; }
        summary.entry(names.get(&pid).cloned().unwrap_or_default()).or_default().push(format!("c{cloaked}{}{}", if owned {"o"} else {""}, if tool {"t"} else {""}));
    }
    println!("{summary:?}");
}
