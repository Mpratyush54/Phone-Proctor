//! The app's flow: sign-in → (choose exam) → consent → pair your phone → checks → exam window.
//! Holds every secret (device credential, candidate session) on the Rust side; the pages only get
//! the screen state through the `app-state` event.

use serde::Serialize;
use serde_json::{json, Value};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager};
use zeroize::Zeroizing;

use pp_core::api::{Api, ApiError, CandidateSession};
use pp_core::config::{Deployment, ADDRESS_MISMATCH_TEXT};
use pp_core::consent::{self, ConsentRecord, Notice};
use pp_core::credentials::{self, DeviceCredential};
use pp_core::gateway::{Agent, AgentConfig, AgentView, StopHandle};
use pp_core::journal::Journal;
use pp_core::keystore::SecretStore;
use pp_core::lifecycle::{State, Supervisor};
use pp_core::pairing::{self, Mode, Pairing, PhoneState};
use pp_core::platform::Platform;
use pp_core::prechecks::{self, Capture, ChecksView};
use pp_core::signin::{self, SignInOutcome};
use pp_core::workspace::WorkspacePresence;
use pp_core::{clock, integrity, rustls};

use crate::exam_window;
use crate::platform::{DesktopPlatform, Gui};

pub const CONSENT_NOT_SAVED_TEXT: &str = "Your answers to the notices could not be saved with the exam service, so your exam cannot start yet. Check your internet connection, then try again. If this keeps happening, tell your invigilator.";
pub const DESKTOP_DENIED_TEXT: &str = "Secure desktop access was denied. Ask your invigilator to check device enrollment.";
pub const NETWORK_LOCK_TEXT: &str = "This exam blocks other internet access on the laptop, and this laptop's network lock isn't installed or isn't running. Tell your invigilator: reinstall the exam app with its installer (it sets up the network lock), or turn off \"Block other internet access\" for this exam.";
pub const CLOSE_APPS_ASKED_TEXT: &str = "Your other apps were asked to close. If one asks whether to save your work, answer it. This list updates by itself.";
pub const CLOSE_APPS_REFUSED_TEXT: &str = "Some apps can't be closed for you, because they run as administrator. Close them yourself.";
pub const CLOSE_APPS_YOURSELF_TEXT: &str = "Apps running in the background can't be closed for you. Quit each one from its icon near the clock (right-click it, then choose Quit or Exit).";
pub const HOTSPOT_TEXT: &str = "This exam needs your laptop connected to your phone's hotspot over Wi-Fi. Turn on your phone's hotspot, connect this laptop to it, then tell your invigilator.";
pub const WAITING_FOR_START_TITLE: &str = "You're ready. Waiting for your invigilator to start the exam";
pub const WAITING_FOR_START_TEXT: &str = "Every check is done. You don't need to do anything now: your invigilator starts the exam, and it appears in the full-screen exam window. Keep this app open.";
const PROOF_REFRESH: Duration = Duration::from_secs(17 * 60);
const SIGN_IN_AGAIN_MIN: Duration = Duration::from_secs(30);
const LAST_ENROLLMENT: &str = "last-enrollment";

#[derive(Debug, Clone, Serialize, Default)]
pub struct Waiting {
    pub title: String,
    pub detail: String,
    pub tone: &'static str,
}

#[derive(Debug, Clone, Serialize)]
pub struct ErrorView {
    pub title: String,
    pub detail: String,
    pub retry: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct ExamChoiceView {
    pub exam_id: String,
    pub title: String,
    pub code: String,
}

/// What the main window shows (mirrors `AppState` in src/main/App.tsx).
#[derive(Debug, Clone, Serialize)]
pub struct AppState {
    pub screen: &'static str,
    pub busy: bool,
    pub notice: Option<String>,
    pub can_reconnect: bool,
    pub choices: Vec<ExamChoiceView>,
    pub notices: Vec<Notice>,
    pub screen_policy: Option<bool>,
    pub pairing: Option<pairing::View>,
    pub waiting: Option<Waiting>,
    pub error: Option<ErrorView>,
    pub exam_title: Option<String>,
    /// Live media (LiveKit) publishing state: what is shared with the invigilator right now.
    pub media: Option<Value>,
    /// The pre-exam checks screen ("checks"): the server's required steps for this laptop and phone.
    pub checks: Option<ChecksView>,
    /// The microphone may be used for the voice sample (the candidate allowed it).
    pub microphone_allowed: bool,
    /// Screen `close_apps`: the other open apps the candidate must close before a locked exam.
    pub other_apps: Vec<pp_lockdown::apps::OpenApp>,
    /// The exam window is open (screen `waiting` then means "waiting for the start", not "connecting").
    pub exam_open: bool,
}

impl Default for AppState {
    fn default() -> Self {
        AppState { screen: "sign_in", busy: false, notice: None, can_reconnect: false, choices: vec![], notices: vec![], screen_policy: None, pairing: None, waiting: None, error: None, exam_title: None, media: None,
            checks: None, microphone_allowed: false, other_apps: vec![], exam_open: false }
    }
}

/// One connected exam: credential, journal, lifecycle, agent and the candidate API session.
pub struct ExamSession {
    pub folder: String,
    pub credential: DeviceCredential,
    pub journal: Arc<Journal>,
    pub supervisor: Arc<Mutex<Supervisor>>,
    pub workspace: Arc<WorkspacePresence>,
    pub candidate: Arc<CandidateSession>,
    pub platform: Arc<DesktopPlatform>,
    pub agent_view: Mutex<Option<Arc<Mutex<AgentView>>>>,
    pub stop: Mutex<Option<StopHandle>>,
    pub pairing: Mutex<Pairing>,
    pub exam_open: AtomicBool,
    pub exam_active: AtomicBool,
    pub closed: AtomicBool,
    pub last_sign_in: Mutex<Option<Instant>>,
    /// Keyboard and window lockdown: this OS's backend (pp-lockdown), driven by the GUI heartbeat.
    pub lockdown: Mutex<pp_lockdown::Controller<Box<dyn pp_lockdown::Backend>>>,
    pub netlock: Mutex<Option<crate::netlock::NetLock>>,
    /// Live media (LiveKit) for this session, once the agent runs.
    pub media: Mutex<Option<crate::media::Media>>,
    /// The microphone question was put to the candidate in this session.
    pub microphone_asked: AtomicBool,
    /// Ask the agent to send agent-status again (a consent answer changed what it reports).
    pub refresh_status: Mutex<Option<Arc<AtomicBool>>>,
    /// A laptop pre-exam check window is open: what live media publishes for it (media.rs).
    pub precheck: Arc<Mutex<Option<Capture>>>,
    /// The open check step, if any (one at a time).
    pub precheck_step: Mutex<Option<&'static str>>,
    /// The ID photo for `id_face`, in memory only until the step completes or is left.
    pub precheck_still: Mutex<Option<Vec<u8>>>,
    /// The server's checks passed: the exam window opens once no other app is left (crate::apps).
    pub checks_ready: AtomicBool,
    /// Other open apps the candidate must close first (crate::apps), and whether there are none.
    pub other_apps: Mutex<Vec<pp_lockdown::apps::OpenApp>>,
    pub apps_clear: AtomicBool,
    /// The apps the candidate said they cannot close, and what the server is told (crate::apps).
    pub apps_gate: Mutex<pp_lockdown::apps::Gate>,
}

impl ExamSession {
    pub fn append(&self, event_type: &str, payload: Value) {
        if let Err(error) = self.journal.append(event_type, payload, "high") {
            log::warn!("could not journal {event_type}: {error}");
        }
    }
    pub fn agent_view(&self) -> Option<AgentView> {
        self.agent_view.lock().unwrap().as_ref().map(|v| v.lock().unwrap().clone())
    }
}

pub struct Controller {
    pub app: AppHandle,
    pub deployment: Deployment,
    pub release: bool,
    tls: Option<rustls::ClientConfig>,
    api: Api,
    store: Arc<dyn SecretStore>,
    state: Mutex<AppState>,
    pending_sign_in: Mutex<Option<(String, Zeroizing<String>)>>,
    pub session: Mutex<Option<Arc<ExamSession>>>,
    pub workspace_ready: Arc<AtomicBool>,
    pub exe_sha256: Option<String>,
    pub deployment_sha256: Option<String>,
    pub webview_debug: integrity::WebviewDebug,
}

#[derive(Clone)]
struct GuiBridge(AppHandle);

impl Gui for GuiBridge {
    fn lifecycle(&self, _desired: &str, _observed: &str) {
        // Called with the supervisor locked: refresh on another thread.
        let app = self.0.clone();
        tauri::async_runtime::spawn_blocking(move || {
            if let Some(controller) = app.try_state::<Arc<Controller>>() {
                controller.inner().refresh_from_agent();
            }
        });
    }
    fn sharing(&self, _active: bool) {}
    fn connection(&self, connected: bool) {
        self.lifecycle(if connected { "connected" } else { "disconnected" }, "");
    }
}

impl Controller {
    #[allow(clippy::too_many_arguments)]
    pub fn new(app: AppHandle, deployment: Deployment, tls: Option<rustls::ClientConfig>, store: Arc<dyn SecretStore>, release: bool,
               exe_sha256: Option<String>, deployment_sha256: Option<String>, webview_debug: integrity::WebviewDebug) -> Result<Self, String> {
        let api = Api::new(&deployment, tls.clone())?;
        let can_reconnect = store.get(LAST_ENROLLMENT).ok().flatten().is_some();
        let state = AppState { can_reconnect, ..AppState::default() };
        Ok(Controller {
            app, deployment, release, tls, api, store, state: Mutex::new(state), pending_sign_in: Mutex::new(None), session: Mutex::new(None),
            workspace_ready: Arc::new(AtomicBool::new(false)), exe_sha256, deployment_sha256, webview_debug,
        })
    }

    pub fn state(&self) -> AppState {
        self.state.lock().unwrap().clone()
    }

    fn update(&self, change: impl FnOnce(&mut AppState)) -> AppState {
        let snapshot = {
            let mut state = self.state.lock().unwrap();
            change(&mut state);
            state.clone()
        };
        let _ = self.app.emit_to("main", "app-state", &snapshot);
        snapshot
    }

    fn sign_in_screen(&self, notice: Option<String>) -> AppState {
        let can_reconnect = self.store.get(LAST_ENROLLMENT).ok().flatten().is_some();
        self.update(|s| *s = AppState { notice, can_reconnect, ..AppState::default() })
    }

    fn error_screen(&self, title: &str, detail: &str, retry: bool) -> AppState {
        self.update(|s| {
            s.screen = "error";
            s.busy = false;
            s.error = Some(ErrorView { title: title.into(), detail: detail.into(), retry });
        })
    }

    /// The app's pinned TLS settings, for connections Rust opens on the page's behalf (terminal).
    pub fn tls_config(&self) -> Option<rustls::ClientConfig> {
        self.tls.clone()
    }

    pub fn session(&self) -> Option<Arc<ExamSession>> {
        self.session.lock().unwrap().clone()
    }

    fn data_dir(&self) -> PathBuf {
        self.app.path().app_local_data_dir().unwrap_or_else(|_| std::env::temp_dir().join("phone-proctor-exam"))
    }

    // --- sign-in -----------------------------------------------------------------------------

    fn known_exams(&self, user_id: &str) -> Vec<String> {
        self.store
            .get(&signin::known_exams_key(self.api.origin(), user_id))
            .ok()
            .flatten()
            .and_then(|bytes| serde_json::from_slice::<Vec<String>>(&bytes).ok())
            .unwrap_or_default()
    }

    pub async fn sign_in(self: &Arc<Self>, user_id: String, password: Zeroizing<String>, exam_id: Option<String>) -> AppState {
        if self.session().is_some() {
            return self.state();
        }
        self.update(|s| { s.busy = true; s.notice = None; });
        let known = self.known_exams(&user_id);
        let saved: Vec<DeviceCredential> = known
            .iter()
            .filter_map(|exam| credentials::load(self.store.as_ref(), &signin::sign_in_folder(self.api.origin(), &user_id, exam)))
            .collect();
        match signin::signed_in_enrollment(&self.api, &user_id, &password, exam_id.as_deref(), &saved).await {
            Err(error) => self.sign_in_screen(Some(signin::sign_in_refusal_text(&error))),
            Ok(SignInOutcome::Choose(choices)) => {
                *self.pending_sign_in.lock().unwrap() = Some((user_id, password));
                self.update(|s| {
                    s.busy = false;
                    s.screen = "choose_exam";
                    s.choices = choices.into_iter().map(|c| ExamChoiceView { exam_id: c.exam_id, title: c.title, code: c.code }).collect();
                })
            }
            Ok(SignInOutcome::SignedIn { exam_id, title, folder, session_id, device_credential_id, new_credential }) => {
                let credential = match new_credential {
                    Some(mut credential) => {
                        credential.api_origin = self.deployment.origin();
                        credential.gateway_url = self.deployment.gateway.clone();
                        if let Err(message) = credentials::save(self.store.as_ref(), &folder, &credential) {
                            return self.sign_in_screen(Some(message));
                        }
                        credential
                    }
                    None => match credentials::load(self.store.as_ref(), &folder).filter(|c| c.session_id == session_id && c.device_credential_id == device_credential_id) {
                        Some(credential) => credential,
                        None => return self.sign_in_screen(Some(signin::SERVICE_TROUBLE_TEXT.into())),
                    },
                };
                let mut list = vec![exam_id.clone()];
                list.extend(known.into_iter().filter(|k| *k != exam_id).take(4));
                let _ = self.store.set(&signin::known_exams_key(self.api.origin(), &user_id), &serde_json::to_vec(&list).unwrap());
                let _ = self.store.set(LAST_ENROLLMENT, folder.as_bytes());
                self.update(|s| s.exam_title = Some(title));
                self.open_session(folder, credential).await
            }
        }
    }

    pub async fn choose_exam(self: &Arc<Self>, exam_id: String) -> AppState {
        let pending = self.pending_sign_in.lock().unwrap().take();
        match pending {
            Some((user_id, password)) => self.sign_in(user_id, password, Some(exam_id)).await,
            None => self.sign_in_screen(None),
        }
    }

    pub async fn connect_token(self: &Arc<Self>, token: String) -> AppState {
        if self.session().is_some() {
            return self.state();
        }
        self.update(|s| { s.busy = true; s.notice = None; });
        let body = match self.api.enroll(&token).await {
            Ok(body) => body,
            Err(error) => return self.sign_in_screen(Some(signin::enrollment_refusal_text(error.status, &error.message))),
        };
        let mut credential = DeviceCredential::new(
            body["session_id"].as_str().unwrap_or_default(),
            body["device_credential_id"].as_str().unwrap_or_default(),
            body["refresh_token"].as_str().unwrap_or_default(),
        );
        credential.api_origin = self.deployment.origin();
        credential.gateway_url = self.deployment.gateway.clone();
        let folder = uuid::Uuid::new_v4().to_string();
        if let Err(message) = credentials::save(self.store.as_ref(), &folder, &credential) {
            return self.sign_in_screen(Some(message));
        }
        let _ = self.store.set(LAST_ENROLLMENT, folder.as_bytes());
        self.open_session(folder, credential).await
    }

    pub async fn reconnect(self: &Arc<Self>) -> AppState {
        if self.session().is_some() {
            return self.state();
        }
        let folder = self.store.get(LAST_ENROLLMENT).ok().flatten().and_then(|b| String::from_utf8(b).ok());
        match folder.and_then(|f| credentials::load(self.store.as_ref(), &f).map(|c| (f, c))) {
            Some((folder, credential)) => {
                self.update(|s| { s.busy = true; s.notice = None; });
                self.open_session(folder, credential).await
            }
            None => self.sign_in_screen(Some("This laptop has no saved exam connection. Sign in with your User ID and password.".into())),
        }
    }

    pub fn back_to_sign_in(&self) -> AppState {
        if self.session().is_some() && self.state().screen != "error" {
            return self.state();
        }
        self.close_session();
        self.sign_in_screen(None)
    }

    // --- session -------------------------------------------------------------------------------

    async fn open_session(self: &Arc<Self>, folder: String, credential: DeviceCredential) -> AppState {
        if credential.api_origin != self.deployment.origin() || credential.gateway_url != self.deployment.gateway {
            return self.error_screen("This laptop can't connect", ADDRESS_MISMATCH_TEXT, false);
        }
        let key = match credentials::journal_key(self.store.as_ref(), &folder) {
            Ok(key) => key,
            Err(message) => return self.sign_in_screen(Some(message)),
        };
        let path = self.data_dir().join(&folder).join("journal.sqlite");
        let (journal, findings) = match Journal::open(&path, key) {
            Ok(opened) => opened,
            Err(error) => return self.error_screen("The exam app can't save its records", &format!("{error}. Restart the app; if it keeps happening, tell your invigilator."), false),
        };
        if let Err(error) = journal.bind_session(&credential.session_id) {
            return self.error_screen("The exam app can't use its saved records", &error.to_string(), false);
        }
        let journal = Arc::new(journal);
        let previous = journal.mark_running(std::process::id()).ok().flatten();
        let append = |etype: &str, payload: Value| {
            if let Err(error) = journal.append(etype, payload, "high") {
                log::warn!("journal: {error}");
            }
        };
        if let Some(previous) = previous.filter(|p| !p.clean) {
            append("APP_ABNORMAL_EXIT", json!({"capability": "workspace", "previous_pid": previous.pid, "previous_started_at": previous.started_at, "observed_at": clock::now_s()}));
        }
        if !findings.is_empty() {
            append("JOURNAL_TAMPERED", json!({"capability": "workspace", "findings": findings.iter().take(20).collect::<Vec<_>>(), "observed_at": clock::now_s()}));
        }
        let mut app_integrity = integrity::app_integrity(self.exe_sha256.clone(), self.deployment_sha256.clone(), &self.webview_debug, self.release);
        app_integrity["synthetic_camera"] = json!(crate::synthetic_camera(&self.deployment));
        append("APP_INTEGRITY", app_integrity);

        let proof = match self.api.open_desktop(&credential).await {
            Ok(proof) => proof,
            Err(error) if error.is_network() => return self.error_screen("Can't reach the exam service", signin::NETWORK_TROUBLE_TEXT, true),
            Err(error) if error.status == 401 => {
                let _ = self.store.delete(&credentials::credential_key(&folder));
                return self.sign_in_screen(Some(DESKTOP_DENIED_TEXT.into()));
            }
            Err(error) => return self.error_screen("Your exam can't open on this laptop", if error.message.is_empty() { DESKTOP_DENIED_TEXT } else { &error.message }, false),
        };
        let renew_api = self.api.clone();
        let renew_credential = credential.clone();
        let renew: Arc<dyn Fn() -> futures_util::future::BoxFuture<'static, Option<String>> + Send + Sync> = Arc::new(move || {
            let api = renew_api.clone();
            let credential = renew_credential.clone();
            Box::pin(async move { api.open_desktop(&credential).await.ok() })
        });
        let candidate = match CandidateSession::new(&self.deployment, self.tls.clone(), proof, renew) {
            Ok(c) => Arc::new(c),
            Err(error) => return self.error_screen("The exam app could not start", &error, false),
        };
        let gui: Arc<dyn Gui> = Arc::new(GuiBridge(self.app.clone()));
        let platform = Arc::new(DesktopPlatform::new(self.app.clone(), crate::synthetic_camera(&self.deployment), gui, self.workspace_ready.clone()));
        let supervisor = Arc::new(Mutex::new(Supervisor::new(journal.clone(), platform.clone(), ConsentRecord::default())));
        let session = Arc::new(ExamSession {
            folder,
            credential,
            journal,
            supervisor,
            workspace: Arc::new(WorkspacePresence::new()),
            candidate,
            platform,
            agent_view: Mutex::new(None),
            stop: Mutex::new(None),
            pairing: Mutex::new(Pairing::new()),
            exam_open: AtomicBool::new(false),
            exam_active: AtomicBool::new(false),
            closed: AtomicBool::new(false),
            last_sign_in: Mutex::new(None),
            lockdown: Mutex::new(pp_lockdown::Controller::new(pp_lockdown::platform_backend())),
            netlock: Mutex::new(None),
            media: Mutex::new(None),
            microphone_asked: AtomicBool::new(false),
            refresh_status: Mutex::new(None),
            precheck: Arc::new(Mutex::new(None)),
            precheck_step: Mutex::new(None),
            precheck_still: Mutex::new(None),
            checks_ready: AtomicBool::new(false),
            other_apps: Mutex::new(Vec::new()),
            apps_clear: AtomicBool::new(true),
            apps_gate: Mutex::new(pp_lockdown::apps::Gate::default()),
        });
        // NETWORK_LOCK: ready or unavailable now, engaged while the exam runs (netlock.rs).
        *session.netlock.lock().unwrap() = Some(crate::netlock::start(&session, &self.deployment));
        *self.session.lock().unwrap() = Some(session);
        self.update(|s| {
            s.busy = false;
            s.screen = "consent";
            s.notices = consent::laptop_notices().into_iter().filter(|n| n.id != consent::MICROPHONE_NOTICE).collect();
            s.notice = None;
        })
    }

    pub fn close_session(&self) {
        if let Some(session) = self.session.lock().unwrap().take() {
            session.closed.store(true, Ordering::SeqCst);
            // An open check window is left: the server keeps it until the next start abandons it.
            *session.precheck.lock().unwrap() = None;
            *session.precheck_still.lock().unwrap() = None;
            if let Some(stop) = session.stop.lock().unwrap().take() {
                stop.stop();
            }
            if let Some(media) = session.media.lock().unwrap().take() {
                media.stop.stop();
            }
            if let Some(terminals) = self.app.try_state::<crate::terminal::Terminals>() {
                terminals.close_all();
            }
            // Media and terminals first, then the network lock lifts.
            if let Some(netlock) = session.netlock.lock().unwrap().take() {
                netlock.stop();
            }
            // Unhook and drop topmost on every exit path; a poisoned lock still releases.
            let events = session.lockdown.lock().unwrap_or_else(|e| e.into_inner()).release_all(pp_lockdown::Release::AppExit, clock::now_s());
            for event in events {
                session.append("LOCKDOWN", event);
            }
            let _ = session.journal.mark_clean_exit();
        }
    }

    pub async fn submit_consent(self: &Arc<Self>, camera: bool, integrity_ok: bool, screen: bool) -> AppState {
        let Some(session) = self.session() else { return self.sign_in_screen(None) };
        if session.stop.lock().unwrap().is_some() {
            return self.state();
        }
        if !camera || !integrity_ok {
            return self.update(|s| s.notice = Some("Agree to the camera and integrity notices to continue. Your invigilator can't start your exam without them.".into()));
        }
        self.update(|s| { s.busy = true; s.notice = None; });
        let now = clock::now_ms();
        let items: Vec<Value> = [(consent::CAMERA_NOTICE, true), (consent::INTEGRITY_NOTICE, true), (consent::SCREEN_NOTICE, screen)]
            .iter()
            .filter_map(|(id, granted)| consent::consent_item(id, *granted, now))
            .collect();
        let mut stored = false;
        let mut refusal: Option<String> = None;
        for attempt in 0..3u32 {
            match self.api.post_consent(&session.credential, &items).await {
                Ok(response) if response.status == 201 => {
                    stored = true;
                    break;
                }
                Err(ApiError { status: 401 | 403 | 409, code, message, .. }) => {
                    refusal = Some(if code == "GUARDIAN_CONSENT_REQUIRED" && !message.is_empty() { message } else { CONSENT_NOT_SAVED_TEXT.into() });
                    break;
                }
                _ => tokio::time::sleep(Duration::from_millis(500 * 2u64.pow(attempt))).await,
            }
        }
        if !stored {
            return self.update(|s| { s.busy = false; s.notice = Some(refusal.unwrap_or_else(|| CONSENT_NOT_SAVED_TEXT.into())); });
        }
        session.supervisor.lock().unwrap().consent = ConsentRecord { camera: true, screen, ..Default::default() };
        self.start_agent(&session);
        let controller = self.clone();
        let loop_session = session.clone();
        tauri::async_runtime::spawn(async move { controller.session_loop(loop_session).await });
        self.update(|s| {
            s.busy = false;
            s.screen = "waiting";
            s.exam_open = false;
            s.waiting = Some(Waiting { title: "Connecting to your institution…".into(), detail: "Checking your phone and your exam. This takes a few seconds.".into(), tone: "info" });
        })
    }

    fn start_agent(self: &Arc<Self>, session: &Arc<ExamSession>) {
        // The integrity notice is agreed by now: check every running app's signature once, off any
        // loop, so the first audit in the exam reuses the per-file cache instead of taking seconds
        // (pp-sysaudit). Nothing is reported from here.
        std::thread::Builder::new().name("audit-warmup".into()).spawn(|| drop(pp_core::audit::processes(true))).ok();
        let cfg = AgentConfig {
            gateway_url: self.deployment.gateway.clone(),
            tls: self.tls.clone().map(Arc::new),
            sample_interval: Duration::from_secs(1),
            integrity_consent: true,
        };
        let mut agent = Agent::new(cfg, session.credential.clone(), session.journal.clone(), session.supervisor.clone(), session.platform.clone(), session.workspace.clone());
        *session.agent_view.lock().unwrap() = Some(agent.view.clone());
        *session.stop.lock().unwrap() = Some(agent.stop_handle());
        // Live media: publishes from Rust while the exam runs, if the policy selects LiveKit.
        let host = crate::media::MediaHost::new(self.api.clone(), session.credential.clone(), agent.view.clone(), session.supervisor.clone(),
            session.workspace.clone(), session.platform.clone(), session.journal.clone(), self.workspace_ready.clone(), session.precheck.clone());
        agent.microphone.store(host.microphone_device, Ordering::Relaxed);
        *host.lock.lock().unwrap() = session.netlock.lock().unwrap().as_ref().map(|n| n.handle());
        *session.refresh_status.lock().unwrap() = Some(agent.refresh_status.clone());
        *session.media.lock().unwrap() = Some(crate::media::start(host, self.deployment.development));
        let controller = self.clone();
        tauri::async_runtime::spawn(async move {
            let result = agent.run(None).await;
            if let Err(error) = result {
                controller.error_screen("Your exam connection was refused", &format!("{error}. Tell your invigilator."), false);
            }
            controller.refresh_from_agent();
        });
    }

    /// Pairing, checks and the exam window, driven by the server's answers.
    async fn session_loop(self: Arc<Self>, session: Arc<ExamSession>) {
        let mut checks_ready = false;
        let mut next_proof = Instant::now() + PROOF_REFRESH;
        let mut next_integrity = Instant::now() + Duration::from_secs(300);
        while !session.closed.load(Ordering::SeqCst) {
            if Instant::now() >= next_proof {
                if let Ok(proof) = self.api.open_desktop(&session.credential).await {
                    session.candidate.set_proof(proof);
                    next_proof = Instant::now() + PROOF_REFRESH;
                } else {
                    next_proof = Instant::now() + Duration::from_secs(60);
                }
            }
            if Instant::now() >= next_integrity {
                next_integrity = Instant::now() + Duration::from_secs(300);
                let mut event = integrity::app_integrity(self.exe_sha256.clone(), self.deployment_sha256.clone(), &self.webview_debug, self.release);
                event["synthetic_camera"] = json!(crate::synthetic_camera(&self.deployment));
                session.append("APP_INTEGRITY", event);
            }
            let now = clock::now_ms();
            let phone = self.api.phone_state(&session.credential).await;
            let (mode, wants) = {
                let mut pairing = session.pairing.lock().unwrap();
                if let Ok(body) = &phone {
                    pairing.on_phone(PhoneState::parse(body));
                }
                (pairing.mode(), pairing.wants_code(now))
            };
            if wants {
                match self.api.phone_pairing(&session.credential).await {
                    Ok(body) => session.pairing.lock().unwrap().on_code(&body, clock::now_ms()),
                    Err(error) => session.pairing.lock().unwrap().on_code_error(error.status, &error.code, clock::now_ms()),
                }
            }
            let view = session.pairing.lock().unwrap().view(clock::now_ms());
            let exam_open = session.exam_open.load(Ordering::SeqCst);
            match mode {
                Mode::PairStep if !exam_open => {
                    self.update(|s| { s.screen = "pairing"; s.pairing = Some(view.clone()); });
                }
                Mode::Loading if !exam_open => {}
                _ if !exam_open && checks_ready => {
                    // Still closing other apps (or back from the pairing screen): try again.
                    self.open_exam_when_clear(&session).await;
                }
                // Other apps are closed before the pre-exam checks (pairing → close apps → checks → exam).
                _ if !exam_open && !self.apps_clear_for_checks(&session).await => {}
                _ if !exam_open => {
                    match self.api.checks(&session.credential).await {
                        // A step still open here (the server passed everything else) is closed first.
                        Ok(body) if body["ready"] == true && session.precheck_step.lock().unwrap().is_none() => checks_ready = true,
                        Ok(body) => self.show_checks(&session, prechecks::view(&body)),
                        Err(_) => {}
                    }
                    if checks_ready {
                        self.end_precheck_capture(&session);
                        session.checks_ready.store(true, Ordering::SeqCst);
                        self.open_exam_when_clear(&session).await;
                    }
                }
                _ => {}
            }
            if session.exam_open.load(Ordering::SeqCst) {
                self.refresh_from_agent();
                if mode == Mode::Banner {
                    self.update(|s| s.pairing = Some(view.clone()));
                    if view.exam_paused_for_phone {
                        if let Some(main) = self.app.get_webview_window("main") {
                            let _ = main.show();
                            let _ = main.set_focus();
                        }
                    }
                } else {
                    self.update(|s| s.pairing = None);
                }
            }
            self.ask_microphone(&session);
            let mut interval = session.pairing.lock().unwrap().poll_interval_ms();
            if !exam_open && matches!(self.state().screen, "checks" | "close_apps") {
                // Verdicts arrive a few seconds after a step: show them promptly.
                interval = interval.min(2_000);
            }
            tokio::time::sleep(Duration::from_millis(interval)).await;
        }
    }

    /// The exam asks for the microphone over LiveKit: ask the candidate once (agent/remote.py
    /// microphone_consent). The answer goes to the server with the exact notice text, to the
    /// journal (CONSENT_CHANGED), and decides whether the microphone track may publish.
    fn ask_microphone(self: &Arc<Self>, session: &Arc<ExamSession>) {
        let wanted = session.agent_view().and_then(|v| v.server).is_some_and(|s| pp_core::gateway::microphone_policy(&s));
        if !wanted || !crate::media::microphone_available() || session.microphone_asked.swap(true, Ordering::SeqCst) {
            return;
        }
        let Some(notice) = consent::notice(consent::MICROPHONE_NOTICE) else { return };
        let controller = self.clone();
        let session = session.clone();
        std::thread::spawn(move || {
            use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
            let mut dialog = controller.app.dialog().message(notice.details.clone()).title(notice.agreement.clone()).kind(MessageDialogKind::Info)
                .buttons(MessageDialogButtons::OkCancelCustom("Allow the microphone".into(), "Don't allow".into()));
            if let Some(main) = controller.app.get_webview_window("main") {
                dialog = dialog.parent(&main);
            }
            let granted = dialog.blocking_show();
            tauri::async_runtime::block_on(controller.answer_microphone(&session, granted));
        });
    }

    async fn answer_microphone(&self, session: &Arc<ExamSession>, granted: bool) {
        let Some(item) = consent::consent_item(consent::MICROPHONE_NOTICE, granted, clock::now_ms()) else { return };
        let stored = matches!(self.api.post_consent(&session.credential, &[item]).await, Ok(r) if r.status == 201);
        // Only an answer the server recorded may turn the microphone on; a "no" always applies.
        let effective = granted && stored;
        session.supervisor.lock().unwrap().consent.microphone = effective;
        self.update(|s| s.microphone_allowed = effective);
        session.append("CONSENT_CHANGED", json!({"capability": "microphone", "granted": effective, "stored": stored, "observed_at": clock::now_s()}));
        if let Some(refresh) = session.refresh_status.lock().unwrap().as_ref() {
            refresh.store(true, Ordering::SeqCst);
        }
    }

    // --- pre-exam checks on this laptop (docs/prechecks-contract.md) ----------------------------

    fn show_checks(&self, session: &Arc<ExamSession>, view: ChecksView) {
        let media = session.media.lock().unwrap().as_ref().map(|m| crate::media::health_json(&m.health.lock().unwrap()));
        // The voice sample needs the microphone answer only when the exam uses the microphone.
        let wanted = session.agent_view().and_then(|v| v.server).is_some_and(|s| pp_core::gateway::microphone_policy(&s));
        let microphone = !wanted || session.supervisor.lock().unwrap().consent.microphone;
        self.update(|s| {
            s.screen = "checks";
            s.pairing = None;
            s.waiting = None;
            s.checks = Some(view);
            s.media = media;
            s.microphone_allowed = microphone;
        });
    }

    fn check_error(status: u16, code: &str, message: &str) -> ApiError {
        ApiError { status, code: code.into(), message: message.into(), retry_after_s: None }
    }

    fn checks_session(&self) -> Result<Arc<ExamSession>, ApiError> {
        let session = self.session().ok_or_else(|| Self::check_error(401, "AUTH_DENIED", ""))?;
        if session.exam_open.load(Ordering::SeqCst) {
            return Err(Self::check_error(409, "CONFLICT", "Your exam has already opened."));
        }
        Ok(session)
    }

    /// Whether live media is configured for this exam (the policy uses LiveKit).
    fn livekit(session: &ExamSession) -> bool {
        session.agent_view().and_then(|v| v.server).is_some_and(|s| s["media_transport"] == "livekit")
    }

    /// Start a laptop step: open the webcam, publish what the step needs while its window is open,
    /// then open the server's evidence window. Any window left open by an earlier attempt (the app
    /// closed mid-step) is abandoned first, so this one starts fresh.
    pub async fn check_begin(self: &Arc<Self>, step: String) -> Result<Value, ApiError> {
        let session = self.checks_session()?;
        let step = prechecks::LAPTOP_STEPS.iter().copied().find(|s| *s == step).ok_or_else(|| Self::check_error(400, "VALIDATION", "not a step done on this laptop"))?;
        let capture = prechecks::capture_for(step).expect("laptop step");
        let previous = session.precheck_step.lock().unwrap().take();
        if let Some(open) = previous {
            let _ = self.api.check_cancel(&session.credential, open).await;
        }
        let microphone_wanted = session.agent_view().and_then(|v| v.server).is_some_and(|s| pp_core::gateway::microphone_policy(&s));
        if capture.microphone && microphone_wanted && !session.supervisor.lock().unwrap().consent.microphone {
            return Err(Self::check_error(409, "MICROPHONE_NOT_ALLOWED", "Allow the microphone first, then read the sentence aloud."));
        }
        *session.precheck_still.lock().unwrap() = None;
        if capture.microphone {
            if let Some(media) = session.media.lock().unwrap().as_ref() {
                media.microphone.reset();
            }
        }
        *session.precheck.lock().unwrap() = Some(capture);
        let platform = session.platform.clone();
        let opened = tauri::async_runtime::spawn_blocking(move || platform.start_camera()).await.unwrap_or_else(|_| Err("camera thread stopped".into()));
        if let Err(error) = opened {
            self.end_precheck_capture(&session);
            log::warn!("precheck camera: {error}");
            return Err(Self::check_error(503, "CAMERA_UNAVAILABLE", "The camera could not be opened. Close other apps that use the camera (video calls, camera apps), then try again."));
        }
        // Publishing first, then the window: the worker should see the track for the whole window.
        let media_live = if Self::livekit(&session) { self.wait_published(&session, capture, Duration::from_secs(12)).await } else { false };
        let _ = self.api.check_cancel(&session.credential, step).await;
        match self.api.check_start(&session.credential, step).await {
            Ok(body) => {
                *session.precheck_step.lock().unwrap() = Some(step);
                Ok(json!({"step": step, "state": body["state"], "started_at": body["started_at"], "media_live": media_live, "livekit": Self::livekit(&session)}))
            }
            Err(error) => {
                self.end_precheck_capture(&session);
                Err(error)
            }
        }
    }

    /// Wait until live media publishes what the step needs (or give up: the step still runs, and a
    /// window without media goes to staff review on the server).
    async fn wait_published(&self, session: &Arc<ExamSession>, capture: Capture, limit: Duration) -> bool {
        let microphone = capture.microphone && session.supervisor.lock().unwrap().consent.microphone && crate::media::microphone_available();
        let deadline = Instant::now() + limit;
        loop {
            let published: Vec<&'static str> = session.media.lock().unwrap().as_ref()
                .map(|m| m.health.lock().unwrap().published.iter().map(|s| s.capability()).collect()).unwrap_or_default();
            let camera_ok = !capture.camera || published.contains(&"camera");
            let microphone_ok = !microphone || published.contains(&"microphone");
            // A published microphone with no captured audio sends digital silence (libwebrtc fills the
            // gaps): wait for sound to actually arrive from the device too.
            let heard = !microphone || Self::microphone_frames(session) > 0;
            if camera_ok && microphone_ok && heard {
                // A moment for the media server to forward the first frames.
                tokio::time::sleep(Duration::from_millis(800)).await;
                return true;
            }
            if Instant::now() >= deadline {
                log::warn!("precheck media not published in time: {published:?}");
                return false;
            }
            tokio::time::sleep(Duration::from_millis(250)).await;
        }
    }

    fn microphone_frames(session: &ExamSession) -> u64 {
        session.media.lock().unwrap().as_ref().map(|m| m.microphone.frames.load(Ordering::Relaxed)).unwrap_or(0)
    }

    /// The voice sample's level meter: whether the microphone track is published, how many 10 ms
    /// frames the device has given, the loudest sample since the last call, and why it could not
    /// open (if it could not). Nothing of the audio itself reaches the page.
    pub fn check_microphone_level(&self) -> Value {
        let Some(session) = self.session() else { return json!({"published": false, "frames": 0, "peak": 0, "error": null}) };
        let media = session.media.lock().unwrap();
        let Some(media) = media.as_ref() else { return json!({"published": false, "frames": 0, "peak": 0, "error": null}) };
        let published = media.health.lock().unwrap().published.contains(&pp_media::Source::Microphone);
        let mut level = media.microphone.read();
        level["published"] = json!(published);
        level
    }

    /// The live camera picture for the check screen's preview (local only).
    pub fn check_preview(&self) -> Option<String> {
        let session = self.session()?;
        session.precheck.lock().unwrap().as_ref()?;
        session.platform.camera_preview(true).map(|jpeg| prechecks::data_url(&jpeg))
    }

    /// id_face: keep the current camera picture as the ID photo (memory only) and show it.
    pub fn check_photo(&self) -> Result<String, ApiError> {
        let session = self.checks_session()?;
        if *session.precheck_step.lock().unwrap() != Some("id_face") {
            return Err(Self::check_error(409, "CONFLICT", "Start the ID check first."));
        }
        let image = session.platform.camera_rgb().ok_or_else(|| Self::check_error(503, "CAMERA_UNAVAILABLE", "The camera is not ready yet. Wait a moment, then take the photo again."))?;
        let jpeg = crate::platform::still_jpeg(&image, prechecks::MAX_STILL_BYTES).ok_or_else(|| Self::check_error(500, "PHOTO_FAILED", "The photo could not be taken. Take it again."))?;
        let url = prechecks::data_url(&jpeg);
        *session.precheck_still.lock().unwrap() = Some(jpeg);
        Ok(url)
    }

    /// Close the step's window (with the ID photo for id_face) and stop publishing for it.
    pub async fn check_finish(self: &Arc<Self>, step: String) -> Result<Value, ApiError> {
        let session = self.checks_session()?;
        let open = *session.precheck_step.lock().unwrap();
        let Some(step) = open.filter(|s| *s == step) else {
            return Err(Self::check_error(409, "CONFLICT", "Start this check first."));
        };
        let still = session.precheck_still.lock().unwrap().clone();
        if step == "id_face" && still.is_none() {
            return Err(Self::check_error(409, "PHOTO_MISSING", "Take the photo of your ID card first."));
        }
        let body = prechecks::complete_body(step, clock::now_ms() as i64, still.as_deref()).map_err(|m| Self::check_error(400, "VALIDATION", m))?;
        // A failed request keeps the window and the capture: the candidate can try again or leave.
        let answer = self.api.check_complete(&session.credential, step, &body).await?;
        self.end_precheck_capture(&session);
        if let Ok(body) = self.api.checks(&session.credential).await {
            self.show_checks(&session, prechecks::view(&body));
        }
        Ok(json!({"step": step, "state": answer["state"]}))
    }

    /// The candidate left the step: tell the server (a later start opens a fresh window) and stop.
    pub async fn check_cancel(self: &Arc<Self>, step: String) -> Result<Value, ApiError> {
        let session = self.session().ok_or_else(|| Self::check_error(401, "AUTH_DENIED", ""))?;
        let open = session.precheck_step.lock().unwrap().take();
        self.end_precheck_capture(&session);
        let step = open.filter(|s| *s == step).or_else(|| prechecks::LAPTOP_STEPS.iter().copied().find(|s| *s == step));
        let Some(step) = step else { return Err(Self::check_error(400, "VALIDATION", "not a step done on this laptop")) };
        // A 409 means the step had already moved on (submitted or decided): nothing to abandon.
        let answer = match self.api.check_cancel(&session.credential, step).await {
            Err(error) if error.status == 409 => json!({"state": Value::Null}),
            other => other?,
        };
        if let Ok(body) = self.api.checks(&session.credential).await {
            self.show_checks(&session, prechecks::view(&body));
        }
        Ok(json!({"step": step, "state": answer["state"]}))
    }

    /// The screen code for the phone's `placement` check (server media.ts screenCode, the same code and
    /// `PPSC1:` QR the exam page shows): during the checks the exam window is not open yet, so the
    /// checks screen draws it. Only `code`, `valid_until`, `server_time` and `window_ms` reach the page.
    pub async fn check_screen_code(&self) -> Result<Value, ApiError> {
        let session = self.checks_session()?;
        let body = self.api.screen_code(&session.credential).await?;
        let code = body["code"].as_str().filter(|c| !c.is_empty() && c.len() <= 16 && c.chars().all(|ch| ch.is_ascii_alphanumeric()))
            .ok_or_else(|| Self::check_error(502, "UPSTREAM", "The screen code could not be loaded."))?;
        Ok(json!({"code": code, "valid_until": body["valid_until"], "server_time": body["server_time"], "window_ms": body["window_ms"]}))
    }

    /// Ask for the microphone again (the candidate said no, or closed the question).
    pub fn check_microphone(self: &Arc<Self>) {
        if let Some(session) = self.session() {
            session.microphone_asked.store(false, Ordering::SeqCst);
            self.ask_microphone(&session);
        }
    }

    /// Stop publishing for checks; the webcam closes unless the exam itself uses it.
    fn end_precheck_capture(&self, session: &Arc<ExamSession>) {
        let had = session.precheck.lock().unwrap().take().is_some();
        *session.precheck_step.lock().unwrap() = None;
        *session.precheck_still.lock().unwrap() = None;
        if had && !session.supervisor.lock().unwrap().ai_started {
            session.platform.stop_camera();
        }
    }

    /// Before the pre-exam checks: a locked exam asks the candidate to close every other app first
    /// (the checks then run with only the exam app open). An open check step is never interrupted.
    /// The gate is asked again before the exam window opens (open_exam_when_clear).
    async fn apps_clear_for_checks(self: &Arc<Self>, session: &Arc<ExamSession>) -> bool {
        if !crate::apps::gate_wanted(session) || session.precheck_step.lock().unwrap().is_some() {
            return true;
        }
        let scanning = session.clone();
        let apps = tauri::async_runtime::spawn_blocking(move || crate::apps::scan(&scanning)).await.unwrap_or_default();
        crate::apps::store(session, apps);
        if session.apps_clear.load(Ordering::SeqCst) {
            if self.state().screen == "close_apps" {
                self.update(|s| { s.notice = None; s.other_apps = vec![]; });
            }
            return true;
        }
        self.show_close_apps(session);
        false
    }

    /// A locked exam opens only once the candidate has closed every other app (crate::apps).
    async fn open_exam_when_clear(self: &Arc<Self>, session: &Arc<ExamSession>) {
        if crate::apps::gate_wanted(session) {
            let scanning = session.clone();
            let apps = tauri::async_runtime::spawn_blocking(move || crate::apps::scan(&scanning)).await.unwrap_or_default();
            crate::apps::store(session, apps);
            if !session.apps_clear.load(Ordering::SeqCst) {
                self.show_close_apps(session);
                return;
            }
            crate::apps::passed(session);
        }
        if self.state().screen == "close_apps" {
            self.update(|s| { s.notice = None; s.other_apps = vec![]; });
        }
        self.open_exam(session);
    }

    fn show_close_apps(&self, session: &ExamSession) {
        let apps = session.other_apps.lock().unwrap_or_else(|e| e.into_inner()).clone();
        self.update(|s| {
            s.screen = "close_apps";
            s.busy = false;
            s.pairing = None;
            s.other_apps = apps;
        });
    }

    /// The other-apps list changed (crate::apps: the monitor thread, or the candidate's answer).
    pub fn other_apps_changed(self: &Arc<Self>, session: &Arc<ExamSession>, was_clear: bool) {
        let clear = session.apps_clear.load(Ordering::SeqCst);
        if clear {
            crate::apps::passed(session);
        }
        if !session.exam_open.load(Ordering::SeqCst) {
            if !session.checks_ready.load(Ordering::SeqCst) || self.state().screen == "pairing" {
                return;
            }
            if clear {
                self.update(|s| { s.notice = None; s.other_apps = vec![]; });
                self.open_exam(session);
            } else {
                self.show_close_apps(session);
            }
            return;
        }
        if clear {
            // Back to the exam window, which is still waiting for the invigilator.
            self.update(|s| { s.notice = None; s.other_apps = vec![]; });
            self.refresh_from_agent();
            let _ = exam_window::open(&self.app);
        } else {
            if was_clear {
                // An app opened while the exam window waited: bring the list forward.
                if let Some(main) = self.app.get_webview_window("main") {
                    let _ = main.show();
                    let _ = main.unminimize();
                    let _ = main.set_focus();
                }
            }
            self.refresh_from_agent();
        }
    }

    /// "Close them for me": ask exactly the listed apps' windows to close (WM_CLOSE), never kill
    /// one; background tools are the candidate's to quit.
    pub async fn close_other_apps(&self) -> AppState {
        let Some(session) = self.session() else { return self.state() };
        if self.state().screen != "close_apps" {
            return self.state();
        }
        let listed = session.other_apps.lock().unwrap_or_else(|e| e.into_inner()).clone();
        let closed = tauri::async_runtime::spawn_blocking(move || pp_lockdown::apps::close_apps(&listed)).await.unwrap_or_default();
        let notice = if closed.refused > 0 {
            CLOSE_APPS_REFUSED_TEXT
        } else if closed.yourself > 0 {
            CLOSE_APPS_YOURSELF_TEXT
        } else {
            CLOSE_APPS_ASKED_TEXT
        };
        self.update(|s| s.notice = Some(notice.to_owned()))
    }

    /// "I can't close them": the exam goes on with the apps listed now left open, and the server
    /// tells staff which ones (LOCKDOWN `other_apps`, outcome `left_open`).
    pub async fn cannot_close_apps(self: &Arc<Self>) -> AppState {
        let Some(session) = self.session() else { return self.state() };
        if self.state().screen != "close_apps" {
            return self.state();
        }
        crate::apps::waive(&session);
        let scanning = session.clone();
        let apps = tauri::async_runtime::spawn_blocking(move || crate::apps::scan(&scanning)).await.unwrap_or_default();
        let was_clear = session.apps_clear.load(Ordering::SeqCst);
        crate::apps::store(&session, apps);
        self.other_apps_changed(&session, was_clear);
        self.state()
    }

    fn open_exam(self: &Arc<Self>, session: &Arc<ExamSession>) {
        if session.exam_open.swap(true, Ordering::SeqCst) {
            return;
        }
        if let Err(error) = exam_window::open(&self.app) {
            session.exam_open.store(false, Ordering::SeqCst);
            self.error_screen("The exam window could not open", &error, true);
            return;
        }
        self.refresh_from_agent();
    }

    /// Main-window copy from the agent's state (connection, lifecycle, server policy).
    pub fn refresh_from_agent(&self) {
        let Some(session) = self.session() else { return };
        if !session.exam_open.load(Ordering::SeqCst) {
            if let Some(view) = session.agent_view() {
                if let Some(server) = &view.server {
                    let mut notice = None;
                    let lock_unavailable = session.netlock.lock().unwrap().as_ref().and_then(|n| n.available()) == Some(false);
                    if server["network_lock_required"] == true && lock_unavailable {
                        notice = Some(NETWORK_LOCK_TEXT.to_owned());
                    } else if server["hotspot_required"] == true {
                        notice = Some(HOTSPOT_TEXT.to_owned());
                    }
                    if notice.is_some() && self.state().screen == "waiting" {
                        self.update(|s| { s.notice = notice; });
                    }
                    let screen_policy = server["screen_enabled"].as_bool();
                    self.update(|s| s.screen_policy = screen_policy);
                }
            }
            return;
        }
        let (desired, observed) = {
            let s = session.supervisor.lock().unwrap();
            (s.desired, s.observed)
        };
        session.exam_active.store(desired == State::InExam, Ordering::SeqCst);
        if !session.apps_clear.load(Ordering::SeqCst) && crate::apps::gate_wanted(&session) {
            self.show_close_apps(&session);
            return;
        }
        let connected = session.agent_view().map(|v| v.connected).unwrap_or(false);
        let (title, detail) = match (desired, connected) {
            (State::Ended, _) => ("Your exam has ended", "Your receipt is in the exam window. You can close the app once you have it."),
            (_, false) => ("Reconnecting your laptop", "Keep this app open. Your saved answers are kept."),
            (State::InExam, true) if observed == State::InExam => ("Your exam is running", "Your exam is in its own full-screen window."),
            (State::InExam, true) => ("Checking exam access", "Your invigilator may need to resume your exam."),
            (State::Paused, true) => ("Your exam is paused", "Your invigilator will resume your exam."),
            _ => (WAITING_FOR_START_TITLE, WAITING_FOR_START_TEXT),
        };
        let media = session.media.lock().unwrap().as_ref().map(|m| crate::media::health_json(&m.health.lock().unwrap()));
        self.update(|s| {
            s.screen = "waiting";
            s.exam_open = true;
            s.waiting = Some(Waiting { title: title.into(), detail: detail.into(), tone: "info" });
            s.media = media;
        });
    }

    // --- exam window commands ----------------------------------------------------------------

    pub async fn candidate_join(&self) -> Result<Value, ApiError> {
        let session = self.session().ok_or_else(|| ApiError { status: 401, code: "AUTH_DENIED".into(), message: String::new(), retry_after_s: None })?;
        if !session.credential.sign_in {
            return Ok(json!({"signed_in": false}));
        }
        *session.last_sign_in.lock().unwrap() = Some(Instant::now());
        let handoff = self.api.candidate_handoff(&session.credential).await?;
        let mut view = session.candidate.join(&handoff).await?;
        if let Some(map) = view.as_object_mut() {
            map.remove("csrf");
        }
        Ok(json!({"signed_in": true, "view": view}))
    }

    /// The page lost its sign-in: renew it at most every 30 s, then reload the exam page.
    pub async fn candidate_sign_in_again(&self) {
        let Some(session) = self.session() else { return };
        let due = session.last_sign_in.lock().unwrap().map(|at| at.elapsed() >= SIGN_IN_AGAIN_MIN).unwrap_or(true);
        if !due || !session.credential.sign_in {
            return;
        }
        if let Some(exam) = self.app.get_webview_window("exam") {
            let _ = exam.reload();
        }
    }
}
