//! What a backend noticed, grouped into LOCKDOWN events (lockdown-spec section 8): every
//! backend feeds [`Note`]s in, and [`Tally::flush`] journals them at most every 2 s, and once
//! more at release. Ordinary keystrokes are never recorded: only the kind of shortcut.

use std::collections::BTreeSet;

use serde_json::{json, Value};

/// Grouped reports are journaled at most this often.
pub const REPORT_EVERY_S: f64 = 2.0;
/// The hook thread keeps at most this many notes between two GUI heartbeats.
pub const MAX_PENDING: usize = 512;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Note {
    /// A shortcut was swallowed (its wire reason).
    Blocked(&'static str),
    /// Another app took the foreground and the exam window was brought back.
    Returned,
    /// The candidate switched to another virtual desktop (Windows: Win+Ctrl+arrows are blocked,
    /// but a touchpad swipe is not) and the exam window was moved onto it and brought back.
    /// Reported as a `returned` with a `virtual_desktop` count of its own.
    VirtualDesktop,
    /// The secure desktop (Ctrl+Alt+Del, lock screen, UAC) took the input.
    SecureDesktop,
    /// Ctrl+Alt+Del itself was seen (it cannot be blocked).
    CtrlAltDel,
    /// An allowed assistive-technology shortcut was replayed.
    Replayed(&'static str),
}

#[derive(Debug, Default)]
pub struct Tally {
    pub log_only: bool,
    blocked: u64,
    keys: BTreeSet<&'static str>,
    returned: u64,
    virtual_desktop: u64,
    secure: u64,
    ctrl_alt_del: u64,
    tools: BTreeSet<&'static str>,
    last_flush: f64,
}

impl Tally {
    pub fn new(log_only: bool) -> Self {
        Tally { log_only, ..Tally::default() }
    }

    pub fn add(&mut self, note: Note) {
        match note {
            Note::Blocked(reason) => {
                self.blocked += 1;
                self.keys.insert(reason);
            }
            Note::Returned => self.returned += 1,
            Note::VirtualDesktop => {
                self.returned += 1;
                self.virtual_desktop += 1;
            }
            Note::SecureDesktop => self.secure += 1,
            Note::CtrlAltDel => self.ctrl_alt_del += 1,
            Note::Replayed(tool) => {
                self.tools.insert(tool);
            }
        }
    }

    fn empty(&self) -> bool {
        self.blocked == 0 && self.returned == 0 && self.secure == 0 && self.ctrl_alt_del == 0 && self.tools.is_empty()
    }

    /// The grouped events (`action` + fields), at most every [`REPORT_EVERY_S`] unless `force`.
    pub fn flush(&mut self, now: f64, force: bool) -> Vec<Value> {
        if self.empty() || (!force && now - self.last_flush < REPORT_EVERY_S) {
            return Vec::new();
        }
        self.last_flush = now;
        let mut events = Vec::new();
        if self.blocked > 0 {
            let verb = if self.log_only { "would_block" } else { "blocked" };
            events.push(json!({"action": verb, "attempts": self.blocked, "keys": self.keys.iter().collect::<Vec<_>>()}));
        }
        if self.returned > 0 {
            // `count` includes the virtual-desktop returns, so a server that does not know the
            // `virtual_desktop` field still counts every one of them.
            let mut event = json!({"action": "returned", "count": self.returned});
            if self.virtual_desktop > 0 {
                event["virtual_desktop"] = json!(self.virtual_desktop);
            }
            events.push(event);
        }
        if self.secure > 0 || self.ctrl_alt_del > 0 {
            events.push(json!({"action": "secure_desktop", "count": self.secure, "ctrl_alt_del": self.ctrl_alt_del}));
        }
        if !self.tools.is_empty() {
            events.push(json!({"action": "assistive", "tools": self.tools.iter().collect::<Vec<_>>()}));
        }
        let (log_only, last_flush) = (self.log_only, self.last_flush);
        *self = Tally { log_only, last_flush, ..Tally::default() };
        events
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn groups_attempts_and_flushes_at_most_every_two_seconds() {
        let mut tally = Tally::new(false);
        tally.add(Note::Blocked("windows_key"));
        tally.add(Note::Blocked("alt_tab"));
        tally.add(Note::Blocked("alt_tab"));
        assert_eq!(tally.flush(10.0, false), vec![json!({"action": "blocked", "attempts": 3, "keys": ["alt_tab", "windows_key"]})]);
        tally.add(Note::Returned);
        assert!(tally.flush(11.0, false).is_empty(), "not before 2 s");
        assert_eq!(tally.flush(12.0, false), vec![json!({"action": "returned", "count": 1})]);
        assert!(tally.flush(20.0, false).is_empty(), "nothing new: nothing journaled");
    }

    #[test]
    fn force_flushes_at_once_and_kinds_are_separate_events() {
        let mut tally = Tally::new(false);
        tally.flush(0.0, true);
        tally.add(Note::SecureDesktop);
        tally.add(Note::CtrlAltDel);
        tally.add(Note::Replayed("narrator"));
        tally.add(Note::Replayed("narrator"));
        assert_eq!(
            tally.flush(0.5, true),
            vec![json!({"action": "secure_desktop", "count": 1, "ctrl_alt_del": 1}), json!({"action": "assistive", "tools": ["narrator"]})]
        );
    }

    #[test]
    fn a_virtual_desktop_switch_is_a_return_with_its_own_count() {
        let mut tally = Tally::new(false);
        tally.add(Note::Returned);
        tally.add(Note::VirtualDesktop);
        tally.add(Note::VirtualDesktop);
        assert_eq!(tally.flush(10.0, false), vec![json!({"action": "returned", "count": 3, "virtual_desktop": 2})]);
        tally.add(Note::Returned);
        assert_eq!(tally.flush(20.0, false), vec![json!({"action": "returned", "count": 1})], "no field when there was none");
    }

    #[test]
    fn log_only_reports_would_block() {
        let mut tally = Tally::new(true);
        tally.add(Note::Blocked("alt_tab"));
        assert_eq!(tally.flush(5.0, false)[0]["action"], "would_block");
    }
}
