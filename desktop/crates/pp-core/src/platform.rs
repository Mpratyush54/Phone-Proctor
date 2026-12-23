//! What the core needs from the operating system and the GUI. The Tauri shell implements it; tests
//! use [`FakePlatform`].

use serde_json::Value;
use std::sync::Mutex;

pub trait Platform: Send + Sync + 'static {
    /// Open the consented webcam (START/RESUME). Blocking; an error degrades the exam (retryable).
    fn start_camera(&self) -> Result<(), String>;
    fn stop_camera(&self);
    /// Read one frame from the open camera: Ok while frames arrive.
    fn camera_sample(&self) -> Result<(), String>;
    /// A JPEG preview for a staff live view (`live-demand`), at most 60 KB.
    fn camera_preview(&self, detail: bool) -> Option<Vec<u8>>;
    fn screen_preview(&self, detail: bool) -> Option<Vec<u8>>;
    /// Screen capture works here (permission granted, a display is available).
    fn screen_available(&self) -> bool;
    /// Exactly one display is connected.
    fn single_display(&self) -> bool;
    /// Show an invigilator warning on top of the exam; returns when it is on screen (epoch seconds,
    /// server-corrected) or None when it could not be shown.
    fn show_warning(&self, text: &str) -> Option<f64>;
    /// Integrity hints (agent/integrity.py fields). Called off the GUI thread.
    fn integrity_hints(&self) -> Value;
    /// The lifecycle changed (desired, observed): the GUI updates its screens and banners.
    fn lifecycle_changed(&self, desired: &str, observed: &str);
    /// Live sharing with an invigilator started or stopped.
    fn sharing_changed(&self, active: bool);
    /// Connection to the gateway changed.
    fn connection_changed(&self, connected: bool);
}

/// A scriptable platform for tests.
#[derive(Default)]
pub struct FakePlatform {
    pub camera_fails: Mutex<bool>,
    pub camera_open: Mutex<bool>,
    pub warnings: Mutex<Vec<String>>,
    pub lifecycle: Mutex<Vec<(String, String)>>,
    pub hints: Mutex<Option<Value>>,
}

impl Platform for FakePlatform {
    fn start_camera(&self) -> Result<(), String> {
        if *self.camera_fails.lock().unwrap() {
            return Err("camera busy".into());
        }
        *self.camera_open.lock().unwrap() = true;
        Ok(())
    }
    fn stop_camera(&self) {
        *self.camera_open.lock().unwrap() = false;
    }
    fn camera_sample(&self) -> Result<(), String> {
        if *self.camera_open.lock().unwrap() { Ok(()) } else { Err("stopped".into()) }
    }
    fn camera_preview(&self, _detail: bool) -> Option<Vec<u8>> {
        Some(vec![0xFF, 0xD8, 0xFF, 0xD9])
    }
    fn screen_preview(&self, _detail: bool) -> Option<Vec<u8>> {
        Some(vec![0xFF, 0xD8, 0xFF, 0xD9])
    }
    fn screen_available(&self) -> bool {
        true
    }
    fn single_display(&self) -> bool {
        true
    }
    fn show_warning(&self, text: &str) -> Option<f64> {
        self.warnings.lock().unwrap().push(text.to_owned());
        Some(crate::clock::now_s())
    }
    fn integrity_hints(&self) -> Value {
        self.hints.lock().unwrap().clone().unwrap_or_else(|| serde_json::json!({"monitor_count": 1, "remote_session": false, "remote_tools": [], "hypervisor": false, "virtual_cameras": [], "capture_excluded_windows": []}))
    }
    fn lifecycle_changed(&self, desired: &str, observed: &str) {
        self.lifecycle.lock().unwrap().push((desired.into(), observed.into()));
    }
    fn sharing_changed(&self, _active: bool) {}
    fn connection_changed(&self, _connected: bool) {}
}
