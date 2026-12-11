//! The operating-system side of pp_core::Platform: webcam (nokhwa), screen (xcap), warnings
//! (native dialog over the exam window), integrity hints.
//!
//! Media choice (Phase 1): capture happens in Rust, never in a webview. The exam webview has no
//! camera, microphone or screen permission at all, so a tampered page cannot fake or redirect
//! media, and no OS prompt appears beyond the OS's own camera/screen-recording permission.
//! Frames reach invigilators as live previews over the authenticated gateway socket
//! (`live-demand` / `live-frame`, the protocol the Qt app also speaks), and, when the exam policy
//! selects LiveKit, as live tracks published from Rust (media.rs, pp-media) from the same frames.

use image::{codecs::jpeg::JpegEncoder, imageops::FilterType, DynamicImage, RgbImage};
use serde_json::Value;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Manager};

use pp_core::platform::Platform;

const MAX_PREVIEW_BYTES: usize = 60_000;

/// Events the GUI reacts to.
pub trait Gui: Send + Sync + 'static {
    fn lifecycle(&self, desired: &str, observed: &str);
    fn sharing(&self, active: bool);
    fn connection(&self, connected: bool);
}

enum CameraCommand {
    Start(mpsc::Sender<Result<(), String>>),
    Stop,
}

/// Owns the webcam on one thread (camera handles are not Send on every OS).
struct CameraWorker {
    commands: mpsc::Sender<CameraCommand>,
    frame: Arc<Mutex<Option<(Instant, RgbImage)>>>,
}

impl CameraWorker {
    fn spawn(synthetic: bool) -> CameraWorker {
        let (tx, rx) = mpsc::channel::<CameraCommand>();
        let frame: Arc<Mutex<Option<(Instant, RgbImage)>>> = Arc::new(Mutex::new(None));
        let shared = frame.clone();
        std::thread::Builder::new()
            .name("camera".into())
            .spawn(move || camera_thread(rx, shared, synthetic))
            .expect("camera thread");
        CameraWorker { commands: tx, frame }
    }
}

fn downscale(image: RgbImage) -> RgbImage {
    if image.width() > 640 {
        let height = (image.height() as f32 * 640.0 / image.width() as f32).round().max(1.0) as u32;
        image::imageops::resize(&image, 640, height, FilterType::Triangle)
    } else {
        image
    }
}

fn synthetic_frame(tick: u64) -> RgbImage {
    // Development/e2e only (no webcam on a cloud test machine): a moving bar on a gradient.
    RgbImage::from_fn(640, 480, |x, y| {
        let bar = ((tick * 8) % 640) as u32;
        if x.abs_diff(bar) < 12 { image::Rgb([240, 240, 240]) } else { image::Rgb([(x / 3) as u8, (y / 2) as u8, 120]) }
    })
}

fn camera_thread(rx: mpsc::Receiver<CameraCommand>, frame: Arc<Mutex<Option<(Instant, RgbImage)>>>, synthetic: bool) {
    use nokhwa::pixel_format::RgbFormat;
    use nokhwa::utils::{CameraIndex, RequestedFormat, RequestedFormatType};
    let mut camera: Option<nokhwa::Camera> = None;
    let mut synthetic_on = false;
    let mut tick = 0u64;
    loop {
        let wait = if camera.is_some() || synthetic_on { Duration::from_millis(120) } else { Duration::from_secs(3600) };
        match rx.recv_timeout(wait) {
            Ok(CameraCommand::Start(reply)) => {
                if camera.is_some() || synthetic_on {
                    let _ = reply.send(Ok(()));
                    continue;
                }
                // START succeeds only with a first frame in hand: the agent samples the camera
                // right after START, and an open device that sends no picture is not a camera.
                if synthetic {
                    synthetic_on = true;
                    tick += 1;
                    *frame.lock().unwrap() = Some((Instant::now(), synthetic_frame(tick)));
                    let _ = reply.send(Ok(()));
                    continue;
                }
                let format = RequestedFormat::new::<RgbFormat>(RequestedFormatType::AbsoluteHighestFrameRate);
                let opened = nokhwa::Camera::new(CameraIndex::Index(0), format).and_then(|mut c| c.open_stream().map(|_| c));
                match opened {
                    Ok(mut c) => {
                        let deadline = Instant::now() + Duration::from_secs(5);
                        let mut first = None;
                        while first.is_none() && Instant::now() < deadline {
                            first = c.frame().ok().and_then(|b| b.decode_image::<RgbFormat>().ok());
                        }
                        match first {
                            Some(image) => {
                                *frame.lock().unwrap() = Some((Instant::now(), downscale(image)));
                                camera = Some(c);
                                let _ = reply.send(Ok(()));
                            }
                            None => {
                                let _ = c.stop_stream();
                                let _ = reply.send(Err("the camera opened but sends no picture".into()));
                            }
                        }
                    }
                    Err(error) => {
                        let _ = reply.send(Err(error.to_string()));
                    }
                }
            }
            Ok(CameraCommand::Stop) => {
                if let Some(mut c) = camera.take() {
                    let _ = c.stop_stream();
                }
                synthetic_on = false;
                *frame.lock().unwrap() = None;
            }
            Err(mpsc::RecvTimeoutError::Timeout) => {}
            Err(mpsc::RecvTimeoutError::Disconnected) => return,
        }
        if synthetic_on {
            tick += 1;
            *frame.lock().unwrap() = Some((Instant::now(), synthetic_frame(tick)));
        } else if let Some(c) = camera.as_mut() {
            if let Ok(buffer) = c.frame() {
                if let Ok(image) = buffer.decode_image::<RgbFormat>() {
                    *frame.lock().unwrap() = Some((Instant::now(), downscale(image)));
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The Windows e2e run found this: START replied before the first frame existed, the
    /// immediate health sample saw no frame and the exam fell to DEGRADED.
    #[test]
    fn a_started_camera_has_a_frame_at_once() {
        let worker = CameraWorker::spawn(true);
        let (tx, rx) = mpsc::channel();
        worker.commands.send(CameraCommand::Start(tx)).unwrap();
        assert_eq!(rx.recv_timeout(Duration::from_secs(5)).unwrap(), Ok(()));
        assert!(worker.frame.lock().unwrap().is_some(), "a frame is ready when START succeeds");
        worker.commands.send(CameraCommand::Stop).unwrap();
    }

    #[test]
    fn the_id_photo_fits_the_server_limit() {
        let image = synthetic_frame(3);
        let jpeg = super::still_jpeg(&image, 300_000).unwrap();
        assert!(jpeg.len() <= 300_000 && jpeg.starts_with(&[0xff, 0xd8]));
        // Noise compresses badly: it is made smaller until it fits.
        let noise = RgbImage::from_fn(640, 480, |x, y| image::Rgb([((x * 7919 + y * 104729) % 251) as u8, ((x * 31 + y * 17) % 253) as u8, ((x ^ y) % 255) as u8]));
        assert!(super::still_jpeg(&noise, 20_000).unwrap().len() <= 20_000);
    }
}

fn jpeg(image: &DynamicImage, max_w: u32, max_h: u32) -> Option<Vec<u8>> {
    let reduced = image.resize(max_w, max_h, FilterType::Triangle).to_rgb8();
    for quality in [55u8, 45, 35, 25] {
        let mut out = Vec::new();
        JpegEncoder::new_with_quality(&mut out, quality).encode_image(&reduced).ok()?;
        if out.len() <= MAX_PREVIEW_BYTES {
            return Some(out);
        }
    }
    None
}

/// The ID photo for the `id_face` check: the camera picture as a JPEG of at most `max_bytes`
/// (best quality that fits, then smaller), kept in memory only.
pub fn still_jpeg(image: &RgbImage, max_bytes: usize) -> Option<Vec<u8>> {
    let mut current = DynamicImage::ImageRgb8(image.clone());
    for _ in 0..3 {
        for quality in [90u8, 80, 70, 60] {
            let mut out = Vec::new();
            JpegEncoder::new_with_quality(&mut out, quality).encode_image(&current.to_rgb8()).ok()?;
            if out.len() <= max_bytes {
                return Some(out);
            }
        }
        current = current.resize(current.width() / 2, current.height() / 2, FilterType::Triangle);
    }
    None
}

pub struct DesktopPlatform {
    app: AppHandle,
    camera: CameraWorker,
    pub synthetic_camera: bool,
    gui: Arc<dyn Gui>,
    monitors: AtomicU64,
    workspace_ready: Arc<AtomicBool>,
}

impl DesktopPlatform {
    pub fn new(app: AppHandle, synthetic_camera: bool, gui: Arc<dyn Gui>, workspace_ready: Arc<AtomicBool>) -> Self {
        DesktopPlatform { app, camera: CameraWorker::spawn(synthetic_camera), synthetic_camera, gui, monitors: AtomicU64::new(1), workspace_ready }
    }

    /// The latest webcam picture for the live camera track (at most 640 px wide), if it is fresh.
    /// The camera is opened once, by START; live media reads the same frames.
    pub fn camera_rgb(&self) -> Option<RgbImage> {
        match &*self.camera.frame.lock().unwrap() {
            Some((at, image)) if at.elapsed() < Duration::from_secs(2) => Some(image.clone()),
            _ => None,
        }
    }

    /// Refreshed by the GUI heartbeat (Tauri's monitor list must be read on the app side).
    pub fn set_monitor_count(&self, count: u64) {
        self.monitors.store(count, Ordering::Relaxed);
    }
}

impl Platform for DesktopPlatform {
    fn start_camera(&self) -> Result<(), String> {
        let (tx, rx) = mpsc::channel();
        self.camera.commands.send(CameraCommand::Start(tx)).map_err(|_| "camera thread stopped".to_string())?;
        rx.recv_timeout(Duration::from_secs(15)).map_err(|_| "camera did not open in time".to_string())?
    }
    fn stop_camera(&self) {
        let _ = self.camera.commands.send(CameraCommand::Stop);
    }
    fn camera_sample(&self) -> Result<(), String> {
        match &*self.camera.frame.lock().unwrap() {
            Some((at, _)) if at.elapsed() < Duration::from_secs(5) => Ok(()),
            Some(_) => Err("camera frames stopped".into()),
            None => Err("camera is stopped".into()),
        }
    }
    fn camera_preview(&self, detail: bool) -> Option<Vec<u8>> {
        let image = self.camera.frame.lock().unwrap().as_ref().map(|(_, img)| img.clone())?;
        let (w, h) = if detail { (640, 480) } else { (320, 240) };
        jpeg(&DynamicImage::ImageRgb8(image), w, h)
    }
    fn screen_preview(&self, detail: bool) -> Option<Vec<u8>> {
        if !self.workspace_ready.load(Ordering::Relaxed) {
            return None;
        }
        let monitors = xcap::Monitor::all().ok()?;
        let monitor = monitors.iter().find(|m| m.is_primary().unwrap_or(false)).or(monitors.first())?;
        let image = monitor.capture_image().ok()?;
        let (w, h) = if detail { (768, 432) } else { (360, 210) };
        jpeg(&DynamicImage::ImageRgba8(image), w, h)
    }
    fn screen_available(&self) -> bool {
        xcap::Monitor::all().map(|m| !m.is_empty()).unwrap_or(false)
    }
    fn single_display(&self) -> bool {
        self.monitors.load(Ordering::Relaxed) == 1
    }
    fn show_warning(&self, text: &str) -> Option<f64> {
        use tauri_plugin_dialog::{DialogExt, MessageDialogKind};
        let mut dialog = self
            .app
            .dialog()
            .message(format!("{text}\n\nYour exam is still running. Select OK to return to your exam."))
            .title("Message from your invigilator")
            .kind(MessageDialogKind::Warning);
        if let Some(exam) = self.app.get_webview_window("exam") {
            dialog = dialog.parent(&exam);
        }
        dialog.show(|_| {});
        Some(pp_core::clock::now_s())
    }
    fn integrity_hints(&self) -> Value {
        pp_core::integrity::snapshot(Some(self.monitors.load(Ordering::Relaxed) as u32))
    }
    fn lifecycle_changed(&self, desired: &str, observed: &str) {
        self.gui.lifecycle(desired, observed);
    }
    fn sharing_changed(&self, active: bool) {
        self.gui.sharing(active);
    }
    fn connection_changed(&self, connected: bool) {
        self.gui.connection(connected);
    }
}
