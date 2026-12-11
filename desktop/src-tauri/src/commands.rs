//! IPC commands. Capabilities already restrict each window to its own commands; every command
//! checks the calling window's label again (defence in depth).

use serde::Serialize;
use serde_json::Value;
use std::sync::Arc;
use tauri::{State, Webview};
use zeroize::Zeroizing;

use crate::controller::{AppState, Controller};
use pp_core::api::{ApiError, CandidateCall};

#[derive(Debug, Serialize)]
pub struct IpcError {
    pub status: u16,
    pub code: String,
    pub message: String,
    pub retry_after_s: Option<u64>,
}

impl From<ApiError> for IpcError {
    fn from(e: ApiError) -> Self {
        IpcError { status: e.status, code: e.code, message: e.message, retry_after_s: e.retry_after_s }
    }
}

fn refused() -> IpcError {
    IpcError { status: 403, code: "FORBIDDEN".into(), message: "Not allowed from this window.".into(), retry_after_s: None }
}

pub fn require(webview: &Webview, label: &str) -> Result<(), IpcError> {
    if webview.label() == label { Ok(()) } else { Err(refused()) }
}

type C<'a> = State<'a, Arc<Controller>>;

#[tauri::command]
pub fn get_state(webview: Webview, controller: C<'_>) -> Result<AppState, IpcError> {
    require(&webview, "main")?;
    Ok(controller.state())
}

#[tauri::command]
pub async fn sign_in(webview: Webview, controller: C<'_>, user_id: String, password: String) -> Result<AppState, IpcError> {
    require(&webview, "main")?;
    if user_id.len() > 200 || password.len() > 64 {
        return Err(IpcError { status: 400, code: "VALIDATION".into(), message: String::new(), retry_after_s: None });
    }
    let controller = controller.inner().clone();
    Ok(controller.sign_in(user_id, Zeroizing::new(password), None).await)
}

#[tauri::command]
pub async fn choose_exam(webview: Webview, controller: C<'_>, exam_id: String) -> Result<AppState, IpcError> {
    require(&webview, "main")?;
    let controller = controller.inner().clone();
    Ok(controller.choose_exam(exam_id.chars().take(64).collect()).await)
}

#[tauri::command]
pub async fn connect_token(webview: Webview, controller: C<'_>, token: String) -> Result<AppState, IpcError> {
    require(&webview, "main")?;
    if token.len() > 128 || !token.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_') {
        return Ok(controller.state());
    }
    let controller = controller.inner().clone();
    Ok(controller.connect_token(token).await)
}

#[tauri::command]
pub async fn reconnect(webview: Webview, controller: C<'_>) -> Result<AppState, IpcError> {
    require(&webview, "main")?;
    let controller = controller.inner().clone();
    Ok(controller.reconnect().await)
}

#[tauri::command]
pub fn back_to_sign_in(webview: Webview, controller: C<'_>) -> Result<AppState, IpcError> {
    require(&webview, "main")?;
    Ok(controller.back_to_sign_in())
}

#[tauri::command]
pub async fn retry(webview: Webview, controller: C<'_>) -> Result<AppState, IpcError> {
    require(&webview, "main")?;
    let controller = controller.inner().clone();
    controller.close_session();
    Ok(controller.reconnect().await)
}

#[tauri::command]
pub async fn submit_consent(webview: Webview, controller: C<'_>, camera: bool, integrity: bool, screen: bool) -> Result<AppState, IpcError> {
    require(&webview, "main")?;
    let controller = controller.inner().clone();
    Ok(controller.submit_consent(camera, integrity, screen).await)
}

// --- pre-exam checks (main window) -------------------------------------------------------------

#[tauri::command]
pub async fn check_begin(webview: Webview, controller: C<'_>, step: String) -> Result<Value, IpcError> {
    require(&webview, "main")?;
    let controller = controller.inner().clone();
    Ok(controller.check_begin(step.chars().take(40).collect()).await?)
}

#[tauri::command]
pub fn check_preview(webview: Webview, controller: C<'_>) -> Result<Option<String>, IpcError> {
    require(&webview, "main")?;
    Ok(controller.check_preview())
}

#[tauri::command]
pub fn check_photo(webview: Webview, controller: C<'_>) -> Result<String, IpcError> {
    require(&webview, "main")?;
    Ok(controller.check_photo()?)
}

#[tauri::command]
pub async fn check_finish(webview: Webview, controller: C<'_>, step: String) -> Result<Value, IpcError> {
    require(&webview, "main")?;
    let controller = controller.inner().clone();
    Ok(controller.check_finish(step.chars().take(40).collect()).await?)
}

#[tauri::command]
pub async fn check_cancel(webview: Webview, controller: C<'_>, step: String) -> Result<Value, IpcError> {
    require(&webview, "main")?;
    let controller = controller.inner().clone();
    Ok(controller.check_cancel(step.chars().take(40).collect()).await?)
}

/// The rotating screen code for the phone's `placement` step (the same code and QR payload the exam
/// page shows): the phone must see it on this screen together with the candidate's face.
#[tauri::command]
pub async fn check_screen_code(webview: Webview, controller: C<'_>) -> Result<Value, IpcError> {
    require(&webview, "main")?;
    let controller = controller.inner().clone();
    Ok(controller.check_screen_code().await?)
}

/// The voice sample's microphone level (frames captured, peak, open error): never the audio itself.
#[tauri::command]
pub fn check_microphone_level(webview: Webview, controller: C<'_>) -> Result<Value, IpcError> {
    require(&webview, "main")?;
    Ok(controller.check_microphone_level())
}

#[tauri::command]
pub fn check_microphone(webview: Webview, controller: C<'_>) -> Result<(), IpcError> {
    require(&webview, "main")?;
    controller.inner().clone().check_microphone();
    Ok(())
}

/// "Close them for me" on the close-apps screen: asks each other app to close (never kills one).
#[tauri::command]
pub async fn close_other_apps(webview: Webview, controller: C<'_>) -> Result<AppState, IpcError> {
    require(&webview, "main")?;
    let controller = controller.inner().clone();
    Ok(controller.close_other_apps().await)
}

/// "I can't close them" on the close-apps screen: the exam goes on, and staff see which apps were
/// left open.
#[tauri::command]
pub async fn cannot_close_apps(webview: Webview, controller: C<'_>) -> Result<AppState, IpcError> {
    require(&webview, "main")?;
    let controller = controller.inner().clone();
    Ok(controller.cannot_close_apps().await)
}

#[tauri::command]
pub async fn candidate_call(webview: Webview, controller: C<'_>, call: Value) -> Result<Value, IpcError> {
    require(&webview, "exam")?;
    let call: CandidateCall = serde_json::from_value(call).map_err(|_| IpcError { status: 400, code: "VALIDATION".into(), message: String::new(), retry_after_s: None })?;
    let session = controller.session().ok_or(IpcError { status: 401, code: "AUTH_DENIED".into(), message: String::new(), retry_after_s: None })?;
    Ok(session.candidate.renderer_call(&call).await?)
}

#[tauri::command]
pub async fn candidate_join(webview: Webview, controller: C<'_>) -> Result<Value, IpcError> {
    require(&webview, "exam")?;
    let controller = controller.inner().clone();
    Ok(controller.candidate_join().await?)
}

#[tauri::command]
pub async fn candidate_sign_in_again(webview: Webview, controller: C<'_>) -> Result<(), IpcError> {
    require(&webview, "exam")?;
    let controller = controller.inner().clone();
    controller.candidate_sign_in_again().await;
    Ok(())
}

/// The page reports whether the exam is active and whether the paper restricts the clipboard.
#[tauri::command]
pub fn exam_policy(webview: Webview, controller: C<'_>, active: bool, restrict_clipboard: bool) -> Result<(), IpcError> {
    require(&webview, "exam")?;
    let _ = (active, restrict_clipboard, controller);
    Ok(())
}

/// Whether the app signed this exam in with User ID and password (the page then joins through the app).
#[tauri::command]
pub fn exam_context(webview: Webview, controller: C<'_>) -> Result<Value, IpcError> {
    require(&webview, "exam")?;
    let signed_in = controller.session().is_some_and(|s| s.credential.sign_in);
    Ok(serde_json::json!({"signed_in": signed_in}))
}

#[tauri::command]
pub fn copy_receipt(webview: Webview, digest: String) -> Result<(), IpcError> {
    require(&webview, "exam")?;
    if digest.is_empty() || digest.len() > 200 || !digest.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '=' | '+' | '/' | ':')) {
        return Err(refused());
    }
    arboard::Clipboard::new().and_then(|mut c| c.set_text(digest)).map_err(|_| refused())
}
