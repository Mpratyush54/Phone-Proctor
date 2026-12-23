//! Workspace presence (remote.WorkspacePresence): the exam window is full screen and in the
//! foreground. A loss is counted even if the candidate returns between two agent checks; the exam
//! is "ready" again only after the server acknowledged the status that reported the return.

use std::sync::Mutex;

#[derive(Default)]
struct Inner {
    present: bool,
    revision: u64,
    confirmed: u64,
}

#[derive(Default)]
pub struct WorkspacePresence {
    inner: Mutex<Inner>,
}

impl WorkspacePresence {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn update(&self, present: bool) {
        let mut inner = self.inner.lock().unwrap();
        if inner.present && !present {
            inner.revision += 1;
        }
        inner.present = present;
    }

    pub fn snapshot(&self) -> (bool, u64) {
        let inner = self.inner.lock().unwrap();
        (inner.present, inner.revision)
    }

    /// A lost connection counts as a leave: the server must see the workspace again.
    pub fn interrupt(&self) {
        self.inner.lock().unwrap().revision += 1;
    }

    pub fn confirm(&self, revision: u64) {
        let mut inner = self.inner.lock().unwrap();
        inner.confirmed = inner.confirmed.max(revision);
    }

    pub fn ready(&self) -> bool {
        let inner = self.inner.lock().unwrap();
        inner.present && inner.confirmed == inner.revision
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_brief_leave_needs_server_confirmation() {
        let w = WorkspacePresence::new();
        w.update(true);
        assert!(w.ready());
        w.update(false);
        w.update(true);
        assert_eq!(w.snapshot(), (true, 1));
        assert!(!w.ready(), "returning is not enough until the server saw it");
        w.confirm(1);
        assert!(w.ready());
        w.interrupt();
        assert!(!w.ready());
        w.confirm(0);
        assert!(!w.ready(), "an old confirmation does not count");
    }
}
