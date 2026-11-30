//! Which key events the lock swallows: pure logic, no OS calls, tested on every OS.
//!
//! - [`KeyFilter`]: Windows virtual-key codes, called from the low-level keyboard hook procedure
//!   (lockdown-spec section 3; the acceptance table is tests/test_lockdown_windows.py).
//! - [`classify_mac`]: macOS virtual key codes + CGEventFlags, called from the CGEventTap.
//! - [`classify_x11`]: X11 keysyms + modifier state, called from the GTK key handler on Linux.
//!
//! Every reason is a wire value the server knows (server/src/signals.ts LOCKDOWN_KEYS), so the
//! macOS and Linux shortcuts are named after their Windows equivalent (Cmd+Tab is `alt_tab`,
//! Spotlight is `search`, Mission Control is `task_view`, ...).

use std::collections::HashSet;

pub const VK_BACK: u32 = 0x08;
pub const VK_TAB: u32 = 0x09;
pub const VK_RETURN: u32 = 0x0D;
pub const VK_SHIFT: u32 = 0x10;
pub const VK_CONTROL: u32 = 0x11;
pub const VK_MENU: u32 = 0x12;
pub const VK_ESCAPE: u32 = 0x1B;
pub const VK_SPACE: u32 = 0x20;
pub const VK_LEFT: u32 = 0x25;
pub const VK_RIGHT: u32 = 0x27;
pub const VK_SNAPSHOT: u32 = 0x2C;
pub const VK_DELETE: u32 = 0x2E;
pub const VK_D: u32 = 0x44;
pub const VK_M: u32 = 0x4D;
pub const VK_O: u32 = 0x4F;
pub const VK_Q: u32 = 0x51;
pub const VK_S: u32 = 0x53;
pub const VK_LWIN: u32 = 0x5B;
pub const VK_RWIN: u32 = 0x5C;
pub const VK_ADD: u32 = 0x6B;
pub const VK_SUBTRACT: u32 = 0x6D;
pub const VK_F4: u32 = 0x73;
pub const VK_LSHIFT: u32 = 0xA0;
pub const VK_RSHIFT: u32 = 0xA1;
pub const VK_LCONTROL: u32 = 0xA2;
pub const VK_RCONTROL: u32 = 0xA3;
pub const VK_LMENU: u32 = 0xA4;
pub const VK_RMENU: u32 = 0xA5;
pub const VK_OEM_PLUS: u32 = 0xBB;
pub const VK_OEM_MINUS: u32 = 0xBD;
/// An unassigned virtual-key code: the hook's liveness probe (Windows silently removes a
/// low-level hook that times out, so the app checks it still sees its own probe).
pub const VK_PROBE: u32 = 0x88;
/// `dwExtraInfo` of the app's own injected input (probe, assistive replays): "PPLK".
pub const OWN_INPUT: usize = 0x5050_4C4B;

/// Keyboard keys that open a browser, mail, media player or calculator (VK_BROWSER_BACK ..
/// VK_BROWSER_HOME, VK_LAUNCH_MAIL .. VK_LAUNCH_APP2). Volume and media keys stay allowed.
pub fn is_launch_key(vk: u32) -> bool {
    (0xA6..=0xAC).contains(&vk) || (0xB4..=0xB7).contains(&vk)
}

fn is_win(vk: u32) -> bool {
    vk == VK_LWIN || vk == VK_RWIN
}
fn is_ctrl(vk: u32) -> bool {
    matches!(vk, VK_CONTROL | VK_LCONTROL | VK_RCONTROL)
}
fn is_shift(vk: u32) -> bool {
    matches!(vk, VK_SHIFT | VK_LSHIFT | VK_RSHIFT)
}
fn is_alt(vk: u32) -> bool {
    matches!(vk, VK_MENU | VK_LMENU | VK_RMENU)
}
fn is_modifier(vk: u32) -> bool {
    is_ctrl(vk) || is_shift(vk) || is_alt(vk)
}

pub const ASSISTIVE_NARRATOR: &str = "narrator";
pub const ASSISTIVE_MAGNIFIER: &str = "magnifier";
pub const ASSISTIVE_OSK: &str = "on_screen_keyboard";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Action {
    Pass,
    /// Swallow the key.
    Block,
    /// Pass the key (it cannot be blocked) but count it.
    Report,
    /// Swallow the key; replay `chord` to Windows on the next tick, marked as the app's own input.
    Replay,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Decision {
    pub action: Action,
    /// The wire reason; empty for a swallowed key-up or an auto-repeat (not a new attempt).
    pub reason: &'static str,
    pub chord: Option<[u32; 2]>,
}

impl Decision {
    pub const PASS: Decision = Decision { action: Action::Pass, reason: "", chord: None };
    const fn block(reason: &'static str) -> Decision {
        Decision { action: Action::Block, reason, chord: None }
    }
    const fn replay(reason: &'static str, chord: [u32; 2]) -> Decision {
        Decision { action: Action::Replay, reason, chord: Some(chord) }
    }
}

pub type ForegroundFn = Box<dyn Fn() -> bool + Send>;
pub type AsyncDownFn = Box<dyn Fn(u32) -> bool + Send>;

/// Which Windows key events the hook swallows. Called from the hook procedure: it only reads and
/// writes a few small sets.
///
/// Modifier state: Ctrl and Shift (never swallowed) come from Windows' own key state when
/// `async_down` is given, Alt from the event's LLKHF_ALTDOWN flag; the Windows keys are
/// swallowed, so Windows never sees them down and the filter tracks them itself. A key-up is
/// swallowed only when its key-down was, so a key held while the lock engages or releases never
/// sticks.
pub struct KeyFilter {
    pub assistive: HashSet<&'static str>,
    exam_foreground: ForegroundFn,
    async_down: Option<AsyncDownFn>,
    win: HashSet<u32>,
    held: HashSet<u32>,
    swallowed: HashSet<u32>,
}

impl KeyFilter {
    pub fn new(assistive: &[String], exam_foreground: ForegroundFn, async_down: Option<AsyncDownFn>) -> Self {
        let assistive = [ASSISTIVE_NARRATOR, ASSISTIVE_MAGNIFIER, ASSISTIVE_OSK]
            .into_iter()
            .filter(|tool| assistive.iter().any(|a| a == tool))
            .collect();
        KeyFilter { assistive, exam_foreground, async_down, win: HashSet::new(), held: HashSet::new(), swallowed: HashSet::new() }
    }

    pub fn reset(&mut self) {
        self.win.clear();
        self.held.clear();
        self.swallowed.clear();
    }

    pub fn win_held(&self) -> bool {
        !self.win.is_empty()
    }

    fn ctrl(&self) -> bool {
        match &self.async_down {
            Some(down) => down(VK_CONTROL),
            None => self.held.iter().any(|&vk| is_ctrl(vk)),
        }
    }

    fn shift(&self) -> bool {
        match &self.async_down {
            Some(down) => down(VK_SHIFT),
            None => self.held.iter().any(|&vk| is_shift(vk)),
        }
    }

    pub fn decide(&mut self, vk: u32, down: bool, alt: bool, extra: usize) -> Decision {
        if extra == OWN_INPUT {
            return Decision::PASS;
        }
        if !down {
            self.win.remove(&vk);
            self.held.remove(&vk);
            if self.swallowed.remove(&vk) {
                // Its key-down was swallowed: swallow the up too, but it is not a new attempt.
                return Decision::block("");
            }
            return Decision::PASS;
        }
        if is_modifier(vk) {
            self.held.insert(vk);
            return Decision::PASS;
        }
        let alt = alt || self.held.iter().any(|&k| is_alt(k));
        let decision = self.decide_down(vk, alt);
        if matches!(decision.action, Action::Block | Action::Replay) && !self.swallowed.insert(vk) {
            // Auto-repeat of a held key: swallowed, counted once.
            return Decision::block("");
        }
        decision
    }

    fn decide_down(&mut self, vk: u32, alt: bool) -> Decision {
        if is_win(vk) {
            self.win.insert(vk);
            return Decision::block("windows_key");
        }
        let ctrl = self.ctrl();
        if !self.win.is_empty() {
            if vk == VK_RETURN && ctrl && self.assistive.contains(ASSISTIVE_NARRATOR) {
                return Decision::replay(ASSISTIVE_NARRATOR, [VK_LWIN, VK_RETURN]);
            }
            if vk == VK_O && ctrl && self.assistive.contains(ASSISTIVE_OSK) {
                return Decision::replay(ASSISTIVE_OSK, [VK_LWIN, VK_O]);
            }
            if matches!(vk, VK_OEM_PLUS | VK_ADD | VK_OEM_MINUS | VK_SUBTRACT | VK_ESCAPE) && self.assistive.contains(ASSISTIVE_MAGNIFIER) {
                return Decision::replay(ASSISTIVE_MAGNIFIER, [VK_LWIN, vk]);
            }
            if vk == VK_TAB {
                return Decision::block("task_view");
            }
            if ctrl && matches!(vk, VK_LEFT | VK_RIGHT | VK_D | VK_F4) {
                return Decision::block("virtual_desktop");
            }
            if matches!(vk, VK_D | VK_M) {
                return Decision::block("show_desktop");
            }
            if matches!(vk, VK_S | VK_Q) {
                return Decision::block("search");
            }
            return Decision::block("windows_shortcut");
        }
        if vk == VK_TAB && alt {
            return Decision::block("alt_tab");
        }
        if vk == VK_ESCAPE && alt {
            return Decision::block("alt_esc");
        }
        if vk == VK_ESCAPE && ctrl {
            return Decision::block(if self.shift() { "task_manager" } else { "ctrl_esc" });
        }
        if vk == VK_F4 && alt && (self.exam_foreground)() {
            return Decision::block("alt_f4");
        }
        if vk == VK_SPACE && alt {
            return Decision::block("alt_space");
        }
        if vk == VK_SNAPSHOT {
            return Decision::block("print_screen");
        }
        if is_launch_key(vk) {
            return Decision::block("launch_key");
        }
        if vk == VK_DELETE && ctrl && alt {
            // Windows never lets an app block it: counted, then the secure desktop is reported.
            return Decision { action: Action::Report, reason: "ctrl_alt_del", chord: None };
        }
        Decision::PASS
    }
}

// ------------------------------------------------------------------------------------- macOS

/// CGEventFlags bits.
pub const MAC_SHIFT: u64 = 0x0002_0000;
pub const MAC_CONTROL: u64 = 0x0004_0000;
pub const MAC_OPTION: u64 = 0x0008_0000;
pub const MAC_COMMAND: u64 = 0x0010_0000;

/// macOS virtual key codes (HIToolbox Events.h, kVK_*).
pub mod mac {
    pub const H: u16 = 0x04;
    pub const D: u16 = 0x02;
    pub const F: u16 = 0x03;
    pub const Q: u16 = 0x0C;
    pub const W: u16 = 0x0D;
    pub const N3: u16 = 0x14;
    pub const N4: u16 = 0x15;
    pub const N6: u16 = 0x16;
    pub const N5: u16 = 0x17;
    pub const N1: u16 = 0x12;
    pub const N2: u16 = 0x13;
    pub const N7: u16 = 0x1A;
    pub const N8: u16 = 0x1C;
    pub const N9: u16 = 0x19;
    pub const M: u16 = 0x2E;
    pub const TAB: u16 = 0x30;
    pub const SPACE: u16 = 0x31;
    pub const GRAVE: u16 = 0x32;
    pub const ESCAPE: u16 = 0x35;
    pub const F3: u16 = 0x63;
    pub const F4: u16 = 0x76;
    pub const F11: u16 = 0x67;
    pub const LEFT: u16 = 0x7B;
    pub const RIGHT: u16 = 0x7C;
    pub const DOWN: u16 = 0x7D;
    pub const UP: u16 = 0x7E;
    /// The Mission Control and Launchpad keys of Apple keyboards.
    pub const MISSION_CONTROL: u16 = 0xA0;
    pub const LAUNCHPAD: u16 = 0x83;
    pub const SPOTLIGHT: u16 = 0xB1;
}

/// The macOS shortcut a key-down is, if it leaves the exam (CGEventTap). `None` passes it.
/// Process switching, force quit and hiding are also disabled by the kiosk presentation options;
/// the tap catches the rest (Spotlight, screenshots, Mission Control, Spaces, Launchpad).
pub fn classify_mac(keycode: u16, flags: u64) -> Option<&'static str> {
    use mac::*;
    let cmd = flags & MAC_COMMAND != 0;
    let ctrl = flags & MAC_CONTROL != 0;
    let opt = flags & MAC_OPTION != 0;
    let shift = flags & MAC_SHIFT != 0;
    match keycode {
        MISSION_CONTROL | F3 => return Some("task_view"),
        LAUNCHPAD | F4 if !cmd && !ctrl => return Some("launch_key"),
        SPOTLIGHT => return Some("search"),
        F11 if !cmd && !ctrl => return Some("show_desktop"),
        _ => {}
    }
    if cmd {
        return match keycode {
            TAB | GRAVE => Some("alt_tab"),
            SPACE => Some("search"),
            ESCAPE if opt => Some("task_manager"),
            Q if ctrl => Some("windows_shortcut"), // lock screen
            Q | W => Some("alt_f4"),
            H | M => Some("show_desktop"),
            N3 | N4 | N5 | N6 if shift => Some("print_screen"),
            D if opt => Some("windows_shortcut"), // show/hide the Dock
            F if ctrl => Some("windows_shortcut"), // leave full screen
            _ => None,
        };
    }
    if ctrl {
        return match keycode {
            UP | DOWN => Some("task_view"),
            LEFT | RIGHT | N1 | N2 | N3 | N4 | N5 | N6 | N7 | N8 | N9 => Some("virtual_desktop"),
            SPACE => Some("search"), // input source / Spotlight on some layouts
            _ => None,
        };
    }
    None
}

// -------------------------------------------------------------------------------------- X11

/// X11 modifier masks (X.h).
pub const X_SHIFT: u32 = 1 << 0;
pub const X_CONTROL: u32 = 1 << 2;
pub const X_MOD1_ALT: u32 = 1 << 3;
pub const X_MOD4_SUPER: u32 = 1 << 6;

/// X11 keysyms (keysymdef.h, XF86keysym.h).
pub mod xk {
    pub const TAB: u32 = 0xff09;
    pub const ISO_LEFT_TAB: u32 = 0xfe20;
    pub const ESCAPE: u32 = 0xff1b;
    pub const DELETE: u32 = 0xffff;
    pub const PRINT: u32 = 0xff61;
    pub const SYS_REQ: u32 = 0xff15;
    pub const LEFT: u32 = 0xff51;
    pub const UP: u32 = 0xff52;
    pub const RIGHT: u32 = 0xff53;
    pub const DOWN: u32 = 0xff54;
    pub const PAGE_UP: u32 = 0xff55;
    pub const PAGE_DOWN: u32 = 0xff56;
    pub const F1: u32 = 0xffbe;
    pub const F2: u32 = 0xffbf;
    pub const F4: u32 = 0xffc1;
    pub const F7: u32 = 0xffc4;
    pub const F8: u32 = 0xffc5;
    pub const F10: u32 = 0xffc7;
    pub const SUPER_L: u32 = 0xffeb;
    pub const SUPER_R: u32 = 0xffec;
    pub const HYPER_L: u32 = 0xffed;
    pub const HYPER_R: u32 = 0xffee;
    pub const META_L: u32 = 0xffe7;
    pub const META_R: u32 = 0xffe8;
    pub const SPACE: u32 = 0x20;
    pub const GRAVE: u32 = 0x60;
    pub const LOWER_A: u32 = 0x61;
    pub const LOWER_D: u32 = 0x64;
    pub const LOWER_L: u32 = 0x6c;
    pub const LOWER_S: u32 = 0x73;
    pub const LOWER_T: u32 = 0x74;
    pub const UPPER_D: u32 = 0x44;
    pub const UPPER_L: u32 = 0x4c;
    pub const UPPER_T: u32 = 0x54;
    /// XF86AudioLowerVolume .. XF86AudioNext: media keys pass.
    pub const XF86_AUDIO_LOWER: u32 = 0x1008ff11;
    pub const XF86_AUDIO_NEXT: u32 = 0x1008ff17;
}

fn is_x_super(keysym: u32) -> bool {
    matches!(keysym, xk::SUPER_L | xk::SUPER_R | xk::HYPER_L | xk::HYPER_R | xk::META_L | xk::META_R)
}

/// XF86 launcher keys (WWW, Mail, Search, Calculator, Explorer, HomePage, MyComputer, Launch0-F,
/// Terminal, ...): everything in the XF86 range except the audio/media and brightness keys.
fn is_x_launch(keysym: u32) -> bool {
    if !(0x1008ff00..=0x1008ffff).contains(&keysym) {
        return false;
    }
    let media = (xk::XF86_AUDIO_LOWER..=xk::XF86_AUDIO_NEXT).contains(&keysym)
        || matches!(keysym, 0x1008ff02 | 0x1008ff03 | 0x1008ff31 | 0x1008ff32 | 0x1008ffb2); // brightness, pause, media, mic mute
    !media
}

/// The X11 desktop shortcut a key press is, if it leaves the exam. The keyboard is grabbed, so the
/// window manager never sees these anyway; this names and counts them, and stops the page from
/// acting on them. `None` passes the key to the exam page.
pub fn classify_x11(keysym: u32, state: u32) -> Option<&'static str> {
    let ctrl = state & X_CONTROL != 0;
    let alt = state & X_MOD1_ALT != 0;
    let sup = state & X_MOD4_SUPER != 0;
    let shift = state & X_SHIFT != 0;
    if is_x_super(keysym) {
        return Some("windows_key");
    }
    if matches!(keysym, xk::PRINT | xk::SYS_REQ) {
        return Some("print_screen");
    }
    if is_x_launch(keysym) {
        return Some("launch_key");
    }
    if sup {
        return Some(match keysym {
            xk::TAB | xk::ISO_LEFT_TAB => "task_view",
            xk::PAGE_UP | xk::PAGE_DOWN => "virtual_desktop",
            xk::LEFT | xk::RIGHT | xk::UP | xk::DOWN if ctrl || shift => "virtual_desktop",
            xk::LOWER_D | xk::UPPER_D => "show_desktop",
            xk::LOWER_S | xk::LOWER_A => "search",
            _ => "windows_shortcut",
        });
    }
    if alt && matches!(keysym, xk::TAB | xk::ISO_LEFT_TAB | xk::GRAVE) {
        return Some("alt_tab");
    }
    if ctrl && alt {
        return match keysym {
            xk::LEFT | xk::RIGHT | xk::UP | xk::DOWN => Some("virtual_desktop"),
            xk::LOWER_D | xk::UPPER_D => Some("show_desktop"),
            xk::LOWER_T | xk::UPPER_T => Some("launch_key"), // terminal
            xk::LOWER_L | xk::UPPER_L => Some("windows_shortcut"), // lock screen
            xk::DELETE => Some("task_manager"),               // the session's log-out / task dialog
            xk::ESCAPE => Some("task_manager"),               // xkill on some desktops
            xk::TAB => Some("alt_tab"),
            _ => None,
        };
    }
    if alt {
        return match keysym {
            xk::ESCAPE => Some("alt_esc"),
            xk::F4 => Some("alt_f4"),
            xk::SPACE => Some("alt_space"),
            xk::F1 | xk::F2 => Some("search"), // application menu / run dialog
            xk::F7 | xk::F8 | xk::F10 => Some("windows_shortcut"), // move, resize, maximise
            _ => None,
        };
    }
    if ctrl && keysym == xk::ESCAPE {
        return Some(if shift { "task_manager" } else { "ctrl_esc" });
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{Arc, Mutex};

    fn filter_with(held: &[u32], assistive: &[&str]) -> KeyFilter {
        let held: Arc<Mutex<HashSet<u32>>> = Arc::new(Mutex::new(held.iter().copied().collect()));
        let tools: Vec<String> = assistive.iter().map(|s| s.to_string()).collect();
        KeyFilter::new(&tools, Box::new(|| true), Some(Box::new(move |vk| held.lock().unwrap().contains(&vk))))
    }

    /// Press each key down in order; the decision for the last one.
    fn chord(filter: &mut KeyFilter, keys: &[u32], alt: bool) -> Decision {
        let (last, mods) = keys.split_last().unwrap();
        for &vk in mods {
            filter.decide(vk, true, alt, 0);
        }
        filter.decide(*last, true, alt, 0)
    }

    const E: u32 = 0x45;
    const A: u32 = 0x41;
    const C: u32 = 0x43;

    #[test]
    fn blocks_each_way_out() {
        let table: &[(&str, &[u32], bool, &[u32], &str)] = &[
            ("windows key alone", &[VK_LWIN], false, &[], "windows_key"),
            ("right windows key", &[VK_RWIN], false, &[], "windows_key"),
            ("Win+D", &[VK_LWIN, VK_D], false, &[], "show_desktop"),
            ("Win+M", &[VK_LWIN, VK_M], false, &[], "show_desktop"),
            ("Win+Tab", &[VK_LWIN, VK_TAB], false, &[], "task_view"),
            ("Win+S", &[VK_LWIN, VK_S], false, &[], "search"),
            ("Win+Q", &[VK_LWIN, VK_Q], false, &[], "search"),
            ("Win+E", &[VK_LWIN, E], false, &[], "windows_shortcut"),
            ("Win+Ctrl+Left", &[VK_LWIN, VK_LEFT], false, &[VK_CONTROL], "virtual_desktop"),
            ("Win+Ctrl+Right", &[VK_LWIN, VK_RIGHT], false, &[VK_CONTROL], "virtual_desktop"),
            ("Win+Ctrl+D", &[VK_LWIN, VK_D], false, &[VK_CONTROL], "virtual_desktop"),
            ("Win+Ctrl+F4", &[VK_LWIN, VK_F4], false, &[VK_CONTROL], "virtual_desktop"),
            ("Alt+Tab", &[VK_TAB], true, &[], "alt_tab"),
            ("Alt+Shift+Tab", &[VK_TAB], true, &[VK_SHIFT], "alt_tab"),
            ("Ctrl+Alt+Tab", &[VK_TAB], true, &[VK_CONTROL], "alt_tab"),
            ("Alt+Esc", &[VK_ESCAPE], true, &[], "alt_esc"),
            ("Ctrl+Esc", &[VK_ESCAPE], false, &[VK_CONTROL], "ctrl_esc"),
            ("Ctrl+Shift+Esc", &[VK_ESCAPE], false, &[VK_CONTROL, VK_SHIFT], "task_manager"),
            ("Alt+F4", &[VK_F4], true, &[], "alt_f4"),
            ("Alt+Space", &[VK_SPACE], true, &[], "alt_space"),
            ("PrintScreen", &[VK_SNAPSHOT], false, &[], "print_screen"),
            ("Alt+PrintScreen", &[VK_SNAPSHOT], true, &[], "print_screen"),
            ("launch mail key", &[0xB4], false, &[], "launch_key"),
            ("browser back key", &[0xA6], false, &[], "launch_key"),
            ("browser home key", &[0xAC], false, &[], "launch_key"),
            ("launch app 2 (calculator)", &[0xB7], false, &[], "launch_key"),
        ];
        for (name, keys, alt, held, reason) in table {
            let decision = chord(&mut filter_with(held, &[]), keys, *alt);
            assert_eq!((decision.action, decision.reason), (Action::Block, *reason), "{name}");
        }
    }

    #[test]
    fn lets_ordinary_typing_through() {
        let table: &[(&str, &[u32], bool, &[u32])] = &[
            ("a letter", &[A], false, &[]),
            ("Tab alone (move between answers)", &[VK_TAB], false, &[]),
            ("Shift+Tab", &[VK_TAB], false, &[VK_SHIFT]),
            ("Esc alone", &[VK_ESCAPE], false, &[]),
            ("F4 alone", &[VK_F4], false, &[]),
            ("Space", &[VK_SPACE], false, &[]),
            ("Enter", &[VK_RETURN], false, &[]),
            ("Ctrl+C", &[C], false, &[VK_CONTROL]),
            ("Ctrl+Enter", &[VK_RETURN], false, &[VK_CONTROL]),
            ("Alt alone", &[VK_LMENU], false, &[]),
            ("Ctrl alone", &[VK_LCONTROL], false, &[]),
            ("Shift alone", &[VK_RSHIFT], false, &[]),
            ("volume up", &[0xAF], false, &[]),
            ("volume down", &[0xAE], false, &[]),
            ("media play", &[0xB3], false, &[]),
            ("before the launch keys", &[0xA5], false, &[]),
            ("after the launch keys", &[0xB8], false, &[]),
            ("Backspace", &[VK_BACK], false, &[]),
        ];
        for (name, keys, alt, held) in table {
            assert_eq!(chord(&mut filter_with(held, &[]), keys, *alt).action, Action::Pass, "{name}");
        }
    }

    #[test]
    fn alt_f4_is_blocked_only_on_the_exam_window() {
        let mut on_exam = KeyFilter::new(&[], Box::new(|| true), None);
        let mut on_dialog = KeyFilter::new(&[], Box::new(|| false), None);
        assert_eq!(on_exam.decide(VK_F4, true, true, 0).action, Action::Block);
        assert_eq!(on_dialog.decide(VK_F4, true, true, 0).action, Action::Pass);
    }

    #[test]
    fn ctrl_alt_del_cannot_be_blocked_so_it_is_reported_and_passed() {
        let decision = filter_with(&[VK_CONTROL], &[]).decide(VK_DELETE, true, true, 0);
        assert_eq!((decision.action, decision.reason), (Action::Report, "ctrl_alt_del"));
        assert_eq!(filter_with(&[], &[]).decide(VK_DELETE, true, true, 0).action, Action::Pass, "Alt+Del alone");
    }

    #[test]
    fn modifiers_are_tracked_without_the_async_state() {
        let mut filter = KeyFilter::new(&[], Box::new(|| true), None);
        filter.decide(VK_LCONTROL, true, false, 0);
        filter.decide(VK_LSHIFT, true, false, 0);
        assert_eq!(filter.decide(VK_ESCAPE, true, false, 0).reason, "task_manager");
        filter.decide(VK_ESCAPE, false, false, 0);
        filter.decide(VK_LSHIFT, false, false, 0);
        filter.decide(VK_LCONTROL, false, false, 0);
        assert_eq!(filter.decide(VK_ESCAPE, true, false, 0).action, Action::Pass);
        filter.decide(VK_ESCAPE, false, false, 0);
        filter.decide(VK_LMENU, true, false, 0);
        assert_eq!(filter.decide(VK_TAB, true, false, 0).reason, "alt_tab");
    }

    #[test]
    fn a_swallowed_key_down_swallows_its_key_up_and_nothing_else_sticks() {
        let mut filter = KeyFilter::new(&[], Box::new(|| true), None);
        assert_eq!(filter.decide(VK_LWIN, true, false, 0).action, Action::Block);
        assert_eq!(filter.decide(VK_LWIN, false, false, 0), Decision::block(""), "Windows never sees a lone Win up");
        assert!(!filter.win_held());
        assert_eq!(filter.decide(E, true, false, 0).action, Action::Pass, "Win is not stuck");
        // A key whose down Windows saw (held before the lock engaged) gets its up, so it never sticks.
        assert_eq!(filter.decide(VK_RWIN, false, false, 0).action, Action::Pass);
        assert_eq!(filter.decide(A, false, false, 0).action, Action::Pass);
    }

    #[test]
    fn auto_repeat_of_a_held_blocked_key_counts_once() {
        let mut filter = KeyFilter::new(&[], Box::new(|| true), None);
        assert_eq!(filter.decide(VK_LWIN, true, false, 0).reason, "windows_key");
        for _ in 0..5 {
            assert_eq!(filter.decide(VK_LWIN, true, false, 0), Decision::block(""));
        }
    }

    #[test]
    fn the_apps_own_injected_input_passes() {
        let mut filter = KeyFilter::new(&[], Box::new(|| true), None);
        assert_eq!(filter.decide(VK_LWIN, true, false, OWN_INPUT).action, Action::Pass);
        assert!(!filter.win_held(), "an injected Win press never counts as held");
    }

    #[test]
    fn reset_forgets_held_and_swallowed_keys() {
        let mut filter = KeyFilter::new(&[], Box::new(|| true), None);
        filter.decide(VK_LWIN, true, false, 0);
        filter.reset();
        assert!(!filter.win_held());
        assert_eq!(filter.decide(VK_LWIN, false, false, 0).action, Action::Pass);
    }

    #[test]
    fn allowed_assistive_shortcuts_are_replayed_and_others_blocked() {
        let cases: &[(&str, [u32; 2], bool)] = &[
            ("narrator", [VK_LWIN, VK_RETURN], true),
            ("on_screen_keyboard", [VK_LWIN, VK_O], true),
            ("magnifier", [VK_LWIN, VK_OEM_PLUS], false),
            ("magnifier", [VK_LWIN, VK_ADD], false),
            ("magnifier", [VK_LWIN, VK_OEM_MINUS], false),
            ("magnifier", [VK_LWIN, VK_SUBTRACT], false),
            ("magnifier", [VK_LWIN, VK_ESCAPE], false),
        ];
        for (tool, keys, ctrl) in cases {
            let held: &[u32] = if *ctrl { &[VK_CONTROL] } else { &[] };
            let allowed = chord(&mut filter_with(held, &[tool]), keys, false);
            assert_eq!((allowed.action, allowed.reason, allowed.chord), (Action::Replay, *tool, Some(*keys)), "{tool}");
            let refused = chord(&mut filter_with(held, &[]), keys, false);
            assert_eq!(refused.action, Action::Block, "{tool} not allowed by the policy");
            // Another tool allowed does not let this one through.
            let other = if *tool == "narrator" { "magnifier" } else { "narrator" };
            assert_eq!(chord(&mut filter_with(held, &[other]), keys, false).action, Action::Block, "{tool} with only {other}");
        }
        // Narrator and the on-screen keyboard need Ctrl.
        assert_eq!(chord(&mut filter_with(&[], &["narrator"]), &[VK_LWIN, VK_RETURN], false).action, Action::Block);
        assert_eq!(chord(&mut filter_with(&[], &["on_screen_keyboard"]), &[VK_LWIN, VK_O], false).action, Action::Block);
    }

    #[test]
    fn unknown_assistive_tools_are_ignored() {
        let filter = KeyFilter::new(&["narrator".into(), "rm -rf".into()], Box::new(|| true), None);
        assert_eq!(filter.assistive, [ASSISTIVE_NARRATOR].into_iter().collect());
    }

    #[test]
    fn mac_shortcuts() {
        use mac::*;
        let blocked: &[(u16, u64, &str)] = &[
            (TAB, MAC_COMMAND, "alt_tab"),
            (TAB, MAC_COMMAND | MAC_SHIFT, "alt_tab"),
            (GRAVE, MAC_COMMAND, "alt_tab"),
            (SPACE, MAC_COMMAND, "search"),
            (SPOTLIGHT, 0, "search"),
            (ESCAPE, MAC_COMMAND | MAC_OPTION, "task_manager"),
            (Q, MAC_COMMAND, "alt_f4"),
            (W, MAC_COMMAND, "alt_f4"),
            (Q, MAC_COMMAND | MAC_CONTROL, "windows_shortcut"),
            (H, MAC_COMMAND, "show_desktop"),
            (M, MAC_COMMAND, "show_desktop"),
            (N3, MAC_COMMAND | MAC_SHIFT, "print_screen"),
            (N4, MAC_COMMAND | MAC_SHIFT | MAC_CONTROL, "print_screen"),
            (N5, MAC_COMMAND | MAC_SHIFT, "print_screen"),
            (MISSION_CONTROL, 0, "task_view"),
            (F3, 0, "task_view"),
            (UP, MAC_CONTROL, "task_view"),
            (DOWN, MAC_CONTROL, "task_view"),
            (LEFT, MAC_CONTROL, "virtual_desktop"),
            (RIGHT, MAC_CONTROL, "virtual_desktop"),
            (N2, MAC_CONTROL, "virtual_desktop"),
            (LAUNCHPAD, 0, "launch_key"),
            (F11, 0, "show_desktop"),
            (F, MAC_COMMAND | MAC_CONTROL, "windows_shortcut"),
        ];
        for (key, flags, reason) in blocked {
            assert_eq!(classify_mac(*key, *flags), Some(*reason), "key {key:#x} flags {flags:#x}");
        }
        let passed: &[(u16, u64)] = &[(TAB, 0), (TAB, MAC_SHIFT), (SPACE, 0), (ESCAPE, 0), (Q, 0), (N3, MAC_COMMAND), (N3, MAC_SHIFT), (LEFT, 0), (UP, MAC_SHIFT), (0x08, MAC_COMMAND), (0x09, MAC_COMMAND), (ESCAPE, MAC_COMMAND)];
        for (key, flags) in passed {
            assert_eq!(classify_mac(*key, *flags), None, "key {key:#x} flags {flags:#x}");
        }
    }

    #[test]
    fn x11_shortcuts() {
        use xk::*;
        let blocked: &[(u32, u32, &str)] = &[
            (SUPER_L, 0, "windows_key"),
            (SUPER_R, X_MOD4_SUPER, "windows_key"),
            (TAB, X_MOD4_SUPER, "task_view"),
            (LOWER_D, X_MOD4_SUPER, "show_desktop"),
            (LOWER_S, X_MOD4_SUPER, "search"),
            (LOWER_A, X_MOD4_SUPER, "search"),
            (PAGE_DOWN, X_MOD4_SUPER, "virtual_desktop"),
            (0x65, X_MOD4_SUPER, "windows_shortcut"),
            (TAB, X_MOD1_ALT, "alt_tab"),
            (ISO_LEFT_TAB, X_MOD1_ALT | X_SHIFT, "alt_tab"),
            (GRAVE, X_MOD1_ALT, "alt_tab"),
            (ESCAPE, X_MOD1_ALT, "alt_esc"),
            (F4, X_MOD1_ALT, "alt_f4"),
            (SPACE, X_MOD1_ALT, "alt_space"),
            (F2, X_MOD1_ALT, "search"),
            (F1, X_MOD1_ALT, "search"),
            (F7, X_MOD1_ALT, "windows_shortcut"),
            (LEFT, X_CONTROL | X_MOD1_ALT, "virtual_desktop"),
            (DOWN, X_CONTROL | X_MOD1_ALT, "virtual_desktop"),
            (LOWER_D, X_CONTROL | X_MOD1_ALT, "show_desktop"),
            (LOWER_T, X_CONTROL | X_MOD1_ALT, "launch_key"),
            (LOWER_L, X_CONTROL | X_MOD1_ALT, "windows_shortcut"),
            (DELETE, X_CONTROL | X_MOD1_ALT, "task_manager"),
            (ESCAPE, X_CONTROL, "ctrl_esc"),
            (ESCAPE, X_CONTROL | X_SHIFT, "task_manager"),
            (PRINT, 0, "print_screen"),
            (PRINT, X_MOD1_ALT, "print_screen"),
            (0x1008ff2e, 0, "launch_key"), // XF86WWW
            (0x1008ff1d, 0, "launch_key"), // XF86Calculator
        ];
        for (keysym, state, reason) in blocked {
            assert_eq!(classify_x11(*keysym, *state), Some(*reason), "keysym {keysym:#x} state {state:#x}");
        }
        let passed: &[(u32, u32)] = &[
            (LOWER_A, 0),
            (TAB, 0),
            (ISO_LEFT_TAB, X_SHIFT),
            (ESCAPE, 0),
            (F4, 0),
            (SPACE, 0),
            (0x63, X_CONTROL), // Ctrl+C
            (LEFT, X_CONTROL),
            (DELETE, X_CONTROL),
            (0x1008ff13, 0), // XF86AudioRaiseVolume
            (0x1008ff14, 0), // XF86AudioPlay
            (0x1008ff02, 0), // brightness up
        ];
        for (keysym, state) in passed {
            assert_eq!(classify_x11(*keysym, *state), None, "keysym {keysym:#x} state {state:#x}");
        }
    }
}
