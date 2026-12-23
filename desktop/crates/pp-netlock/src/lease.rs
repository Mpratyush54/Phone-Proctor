//! The engage lease: the lock holds only while the app keeps proving it is alive.
//!
//! The app heartbeats every [`HEARTBEAT_S`]; without one for [`TIMEOUT_S`] the service lifts the lock
//! (`heartbeat_lost`), so a hung or killed app can never leave the laptop offline. Times are
//! monotonic seconds supplied by the caller.

pub const HEARTBEAT_S: u64 = 5;
pub const TIMEOUT_S: u64 = 15;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Lease {
    timeout_s: u64,
    last_beat: Option<u64>,
}

impl Default for Lease {
    fn default() -> Self {
        Lease::new(TIMEOUT_S)
    }
}

impl Lease {
    pub fn new(timeout_s: u64) -> Self {
        Lease { timeout_s, last_beat: None }
    }

    pub fn start(&mut self, now: u64) {
        self.last_beat = Some(now);
    }

    /// A heartbeat while held renews it. Returns false when there is no lease to renew.
    pub fn beat(&mut self, now: u64) -> bool {
        match &mut self.last_beat {
            Some(at) => {
                *at = (*at).max(now);
                true
            }
            None => false,
        }
    }

    pub fn end(&mut self) {
        self.last_beat = None;
    }

    pub fn held(&self) -> bool {
        self.last_beat.is_some()
    }

    /// Held and not renewed for longer than the timeout.
    pub fn expired(&self, now: u64) -> bool {
        matches!(self.last_beat, Some(at) if now.saturating_sub(at) > self.timeout_s)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn expires_only_after_the_timeout_without_a_beat() {
        let mut l = Lease::new(15);
        assert!(!l.expired(1000), "no lease, nothing to expire");
        l.start(100);
        assert!(!l.expired(115), "exactly the timeout is still held");
        assert!(l.expired(116));
        assert!(l.beat(116));
        assert!(!l.expired(131));
        assert!(l.expired(132));
    }

    #[test]
    fn beats_without_a_lease_do_not_create_one_and_never_go_backwards() {
        let mut l = Lease::new(15);
        assert!(!l.beat(5));
        assert!(!l.held());
        l.start(100);
        l.beat(90);
        assert!(!l.expired(110), "a stale timestamp does not shorten the lease");
        assert!(l.expired(116), "nor extend it");
        l.end();
        assert!(!l.held() && !l.expired(10_000));
    }
}
