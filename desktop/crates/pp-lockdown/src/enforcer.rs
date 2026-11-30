//! The worker that runs the lock's blocking OS calls off the hook thread (Windows: forcing the exam
//! window back, SendInput). The hook thread only submits jobs and never waits.
//!
//! - A *coalesced* job (forcing the window back) is not queued again while one is in progress: the
//!   hook thread's tick asks every 100 ms while another app is in front, and piling requests up
//!   behind a slow one would only delay the next real attempt.
//! - In progress for longer than `stuck_after` means stuck (found on Windows Server 2022: a force
//!   against a just-launched Notepad did not return for over 2 s and every request in between was
//!   dropped, so Notepad stayed in front). The stuck worker is abandoned and a fresh one takes the
//!   next job; the abandoned one cannot clear the newer job's pending state (generations).
//! - A job that panics still clears its pending state (a drop guard), so one panic never stops
//!   every later attempt for the rest of the exam.

use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::mpsc::{channel, Sender};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

#[derive(Default)]
struct Pending {
    generation: u64,
    since: Option<Instant>,
}

/// Clears the pending state of its generation when the job ends, however it ends.
struct PendingGuard {
    pending: Arc<Mutex<Pending>>,
    generation: u64,
}

impl Drop for PendingGuard {
    fn drop(&mut self) {
        let mut pending = self.pending.lock().unwrap_or_else(|e| e.into_inner());
        if pending.generation == self.generation {
            pending.since = None;
        }
    }
}

type Work<J> = (J, Option<u64>);

pub struct Enforcer<J: Send + 'static> {
    name: &'static str,
    run: Arc<dyn Fn(J) + Send + Sync>,
    worker: Mutex<Option<Sender<Work<J>>>>,
    pending: Arc<Mutex<Pending>>,
    stuck_after: Duration,
    /// Workers started (the first, and one per abandoned stuck worker).
    pub spawned: std::sync::atomic::AtomicU64,
}

/// What a coalesced submission did.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Submitted {
    Queued,
    /// One is in progress and not yet stuck: this request adds nothing.
    InProgress,
    /// The one in progress was stuck: its worker was abandoned and this one queued on a new worker.
    ReplacedStuck,
    Failed,
}

impl<J: Send + 'static> Enforcer<J> {
    pub fn new(name: &'static str, stuck_after: Duration, run: impl Fn(J) + Send + Sync + 'static) -> Self {
        Enforcer { name, run: Arc::new(run), worker: Mutex::new(None), pending: Arc::new(Mutex::new(Pending::default())), stuck_after, spawned: Default::default() }
    }

    fn spawn(&self) -> Option<Sender<Work<J>>> {
        let (tx, rx) = channel::<Work<J>>();
        let run = self.run.clone();
        let pending = self.pending.clone();
        std::thread::Builder::new()
            .name(self.name.into())
            .spawn(move || {
                while let Ok((job, generation)) = rx.recv() {
                    let _guard = generation.map(|generation| PendingGuard { pending: pending.clone(), generation });
                    let _ = catch_unwind(AssertUnwindSafe(|| run(job)));
                }
            })
            .ok()?;
        self.spawned.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        Some(tx)
    }

    fn send(&self, work: Work<J>, fresh_worker: bool) -> bool {
        let Ok(mut worker) = self.worker.lock() else { return false };
        if fresh_worker {
            *worker = None; // the stuck worker ends when its job returns and finds its channel gone
        }
        if worker.is_none() {
            *worker = self.spawn();
        }
        match worker.as_ref() {
            Some(tx) => tx.send(work).is_ok(),
            None => false,
        }
    }

    /// Run `job` unless one of this kind is already in progress (and not stuck).
    pub fn submit_coalesced(&self, job: J) -> Submitted {
        let (generation, stuck) = {
            let mut pending = self.pending.lock().unwrap_or_else(|e| e.into_inner());
            let stuck = match pending.since {
                Some(since) if since.elapsed() < self.stuck_after => return Submitted::InProgress,
                Some(_) => true,
                None => false,
            };
            pending.generation += 1;
            pending.since = Some(Instant::now());
            (pending.generation, stuck)
        };
        if self.send((job, Some(generation)), stuck) {
            if stuck {
                Submitted::ReplacedStuck
            } else {
                Submitted::Queued
            }
        } else {
            let mut pending = self.pending.lock().unwrap_or_else(|e| e.into_inner());
            if pending.generation == generation {
                pending.since = None;
            }
            Submitted::Failed
        }
    }

    /// Run `job` after whatever is queued (key replays: every one matters).
    pub fn submit(&self, job: J) -> bool {
        self.send((job, None), false)
    }

    pub fn in_progress(&self) -> bool {
        self.pending.lock().map(|p| p.since.is_some()).unwrap_or(false)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU32, Ordering};
    use std::sync::Condvar;

    fn wait_until(what: &str, mut cond: impl FnMut() -> bool) {
        for _ in 0..500 {
            if cond() {
                return;
            }
            std::thread::sleep(Duration::from_millis(2));
        }
        panic!("timed out: {what}");
    }

    #[test]
    fn a_job_in_progress_coalesces_requests_and_the_next_runs_after_it() {
        let gate = Arc::new((Mutex::new(false), Condvar::new()));
        let runs = Arc::new(AtomicU32::new(0));
        let (g, r) = (gate.clone(), runs.clone());
        let enforcer = Enforcer::new("test", Duration::from_secs(10), move |_: ()| {
            r.fetch_add(1, Ordering::SeqCst);
            let (lock, cv) = &*g;
            let mut open = lock.lock().unwrap();
            while !*open {
                open = cv.wait(open).unwrap();
            }
        });
        assert_eq!(enforcer.submit_coalesced(()), Submitted::Queued);
        wait_until("first job started", || runs.load(Ordering::SeqCst) == 1);
        assert_eq!(enforcer.submit_coalesced(()), Submitted::InProgress);
        *gate.0.lock().unwrap() = true;
        gate.1.notify_all();
        wait_until("first job done", || !enforcer.in_progress());
        assert_eq!(enforcer.submit_coalesced(()), Submitted::Queued, "a retry after the first attempt");
        wait_until("second job ran", || runs.load(Ordering::SeqCst) == 2);
    }

    #[test]
    fn a_panicking_job_clears_pending_so_later_jobs_still_run() {
        let runs = Arc::new(AtomicU32::new(0));
        let r = runs.clone();
        let enforcer = Enforcer::new("test", Duration::from_secs(10), move |panic: bool| {
            r.fetch_add(1, Ordering::SeqCst);
            if panic {
                panic!("force failed badly");
            }
        });
        assert_eq!(enforcer.submit_coalesced(true), Submitted::Queued);
        wait_until("panicking job ended", || runs.load(Ordering::SeqCst) == 1 && !enforcer.in_progress());
        assert_eq!(enforcer.submit_coalesced(false), Submitted::Queued, "not skipped for the rest of the session");
        wait_until("next job ran", || runs.load(Ordering::SeqCst) == 2);
        assert_eq!(enforcer.spawned.load(Ordering::SeqCst), 1, "the same worker survived the panic");
    }

    #[test]
    fn a_stuck_job_is_abandoned_after_the_timeout_and_a_new_worker_retries() {
        let release = Arc::new((Mutex::new(false), Condvar::new()));
        let runs = Arc::new(AtomicU32::new(0));
        let (g, r) = (release.clone(), runs.clone());
        let enforcer = Enforcer::new("test", Duration::from_millis(50), move |stick: bool| {
            r.fetch_add(1, Ordering::SeqCst);
            if stick {
                let (lock, cv) = &*g;
                let mut open = lock.lock().unwrap();
                while !*open {
                    open = cv.wait(open).unwrap();
                }
            }
        });
        assert_eq!(enforcer.submit_coalesced(true), Submitted::Queued);
        wait_until("stuck job started", || runs.load(Ordering::SeqCst) == 1);
        assert_eq!(enforcer.submit_coalesced(false), Submitted::InProgress, "not stuck yet");
        std::thread::sleep(Duration::from_millis(80));
        assert_eq!(enforcer.submit_coalesced(false), Submitted::ReplacedStuck);
        wait_until("retry ran on a fresh worker", || runs.load(Ordering::SeqCst) == 2 && !enforcer.in_progress());
        assert_eq!(enforcer.spawned.load(Ordering::SeqCst), 2);
        // The stuck job finally returns: it must not clear a newer job's pending state.
        assert_eq!(enforcer.submit_coalesced(true), Submitted::Queued);
        wait_until("third job started", || runs.load(Ordering::SeqCst) == 3);
        *release.0.lock().unwrap() = true;
        release.1.notify_all();
        std::thread::sleep(Duration::from_millis(20));
        // Both stuck jobs were released together; nothing is left in progress and nothing broke.
        wait_until("all done", || !enforcer.in_progress());
    }

    #[test]
    fn plain_jobs_are_never_coalesced() {
        let runs = Arc::new(AtomicU32::new(0));
        let r = runs.clone();
        let enforcer = Enforcer::new("test", Duration::from_secs(10), move |_: u32| {
            r.fetch_add(1, Ordering::SeqCst);
        });
        for i in 0..5 {
            assert!(enforcer.submit(i));
        }
        wait_until("all five ran", || runs.load(Ordering::SeqCst) == 5);
    }
}
