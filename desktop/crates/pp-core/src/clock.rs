//! Time taken from the server.
//!
//! A candidate can set the laptop clock to anything. Timestamps the app reports (`observed_at`,
//! consent `answered_at`) use the laptop clock corrected by the offset measured from the server's
//! own clock (HTTP `Date` headers and the candidate API's `serverTime`), and durations use the
//! monotonic clock, never wall time. The raw offset is reported as an integrity detail so the
//! server can see a laptop whose clock was moved.

use std::sync::atomic::{AtomicI64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

/// Server time minus laptop time, in milliseconds. `i64::MIN` while unknown.
static OFFSET_MS: AtomicI64 = AtomicI64::new(i64::MIN);

pub fn laptop_ms() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

/// Record a server timestamp (ms since the epoch) observed now. Coarse sources (HTTP `Date`, whole
/// seconds) only replace the offset when it is unknown or off by more than 2 s.
pub fn observe_server_ms(server_ms: i64, precise: bool) {
    if server_ms <= 0 {
        return;
    }
    let offset = server_ms - laptop_ms();
    let current = OFFSET_MS.load(Ordering::Relaxed);
    if precise || current == i64::MIN || (current - offset).abs() > 2_000 {
        OFFSET_MS.store(offset, Ordering::Relaxed);
    }
}

pub fn observe_http_date(value: &str) {
    if let Ok(time) = httpdate::parse_http_date(value) {
        if let Ok(since) = time.duration_since(UNIX_EPOCH) {
            observe_server_ms(since.as_millis() as i64 + 500, false);
        }
    }
}

/// The offset in ms, if the server clock has been observed.
pub fn offset_ms() -> Option<i64> {
    match OFFSET_MS.load(Ordering::Relaxed) {
        i64::MIN => None,
        value => Some(value),
    }
}

/// Server-corrected now, in ms.
pub fn now_ms() -> i64 {
    laptop_ms() + offset_ms().unwrap_or(0)
}

/// Server-corrected now, in seconds (the `observed_at` unit the server expects).
pub fn now_s() -> f64 {
    now_ms() as f64 / 1000.0
}

/// `YYYY-MM-DDTHH:MM:SSZ` for protocol envelopes (server-corrected).
pub fn iso_now() -> String {
    iso_from_ms(now_ms())
}

pub fn iso_from_ms(ms: i64) -> String {
    let secs = ms.div_euclid(1000);
    let days = secs.div_euclid(86_400);
    let rem = secs.rem_euclid(86_400);
    // Civil from days (Howard Hinnant).
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = if m <= 2 { y + 1 } else { y };
    format!("{:04}-{:02}-{:02}T{:02}:{:02}:{:02}Z", y, m, d, rem / 3600, rem % 3600 / 60, rem % 60)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn iso_formatting() {
        assert_eq!(iso_from_ms(0), "1970-01-01T00:00:00Z");
        assert_eq!(iso_from_ms(1_764_460_800_000), "2025-11-30T00:00:00Z");
        assert_eq!(iso_from_ms(951_782_400_000 + 3_723_000), "2000-02-29T01:02:03Z");
    }

    #[test]
    fn server_offset_corrects_the_laptop_clock() {
        observe_server_ms(laptop_ms() + 3_600_000, true);
        let offset = offset_ms().unwrap();
        assert!((offset - 3_600_000).abs() < 1_000);
        assert!((now_ms() - laptop_ms() - 3_600_000).abs() < 1_000);
        // A coarse reading within 2 s does not replace a precise one.
        observe_server_ms(laptop_ms() + 3_601_500, false);
        assert!((offset_ms().unwrap() - offset).abs() < 100);
        observe_http_date("Sun, 06 Nov 1994 08:49:37 GMT");
        assert!(offset_ms().unwrap() < -1_000_000_000, "a far-off coarse reading replaces it");
        observe_server_ms(laptop_ms(), true);
    }
}
