fn main() {
    // App commands get generated permissions, so each window gets only the commands its
    // capability lists (capabilities/*.json). The exam window cannot call the sign-in commands and
    // the main window cannot call the exam ones.
    const COMMANDS: &[&str] = &[
        "get_state", "sign_in", "connect_token", "reconnect", "choose_exam", "back_to_sign_in", "submit_consent", "retry", "close_other_apps", "cannot_close_apps",
        "check_begin", "check_preview", "check_photo", "check_finish", "check_cancel", "check_microphone", "check_screen_code", "check_microphone_level",
        "candidate_call", "candidate_join", "candidate_sign_in_again", "exam_policy", "copy_receipt", "exam_context",
        "terminal_open", "terminal_send", "terminal_close",
    ];
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(tauri_build::AppManifest::new().commands(COMMANDS)))
        .expect("failed to run tauri-build");
}
