use super::*;

pub(crate) fn p(pid: u32, ppid: u32, name: &str) -> Proc {
    Proc { pid, ppid, name: name.into(), created: Some(pid as u64), path: None, location: Location::Unknown, original_name: None, signature: Signature::UNKNOWN, has_window: false }
}

#[test]
fn classification_is_data_driven_and_sees_through_renames() {
    assert_eq!(classify("chrome.exe", None), Some(Category::Browser));
    assert_eq!(classify("C:\\Apps\\Discord.EXE", None), Some(Category::Chat));
    assert_eq!(classify("TeamViewer_Service.exe", None), Some(Category::Remote));
    assert_eq!(classify("obs64.exe", None), Some(Category::Recorder));
    assert_eq!(classify("AutoHotkeyU64.exe", None), Some(Category::Script));
    assert_eq!(classify("notes.exe", Some("chrome.exe")), Some(Category::Browser), "renamed browser");
    assert_eq!(classify("msedgewebview2.exe", None), None, "the exam's own engine");
    assert_eq!(classify("msedge.exe", Some("msedgewebview2.exe")), None);
    assert_eq!(classify("chromedriver.exe", None), None, "exact names unless a prefix is declared");
    assert_eq!(classify("explorer.exe", None), None);
    // The image's own name wins over its original name: an Electron app built from Chromium.
    assert_eq!(classify("ChatGPT.exe", Some("chrome.exe")), Some(Category::Ai));
    assert_eq!(classify("ollama app.exe", None), Some(Category::Ai));
    assert_eq!(classify("barrierd.exe", None), Some(Category::Remote), "keyboard and mouse sharing");
    assert_eq!(classify("input-leapd.exe", None), Some(Category::Remote));
    assert_eq!(classify("vmtoolsd.exe", None), Some(Category::Vm));
    assert_eq!(classify("VBoxTray.exe", None), Some(Category::Vm));
    assert_eq!(classify("vmcompute.exe", None), None, "Hyper-V on the host is not a guest");
    for (pattern, _) in BLOCKLIST {
        assert_eq!(pattern.to_lowercase(), *pattern, "{pattern} is lower case");
        assert!(!pattern.ends_with(".exe"), "{pattern} is a stem");
    }
    let mut seen = HashSet::new();
    for (pattern, _) in BLOCKLIST {
        assert!(seen.insert(*pattern), "{pattern} is listed once");
    }
}

#[test]
fn master_block_list_is_covered() {
    // master: screen/proctor_thread.py `blocklist` and network/advanced_monitor.py BLACKLIST_PROCESSES
    // and its script engines.
    for name in [
        "chrome.exe", "msedge.exe", "firefox.exe", "brave.exe", "opera.exe", "discord.exe", "teamviewer.exe", "anydesk.exe", "zoom.exe", "skype.exe",
        "whatsapp.exe", "telegram.exe", "obs64.exe", "vlc.exe", "cmd.exe", "powershell.exe", "wscript.exe", "cscript.exe", "autohotkey.exe",
    ] {
        assert!(classify(name, None).is_some(), "{name}");
    }
}

#[test]
fn trusted_signers_match_from_the_start_only() {
    assert!(trusted_signer("Microsoft Windows"));
    assert!(trusted_signer("Google LLC"));
    assert!(trusted_signer("Advanced Micro Devices, Inc."));
    assert!(!trusted_signer("Not Microsoft Ltd"));
    assert!(!trusted_signer("Zoom Video Communications, Inc."));
}

#[test]
fn signatures_are_classified_worst_first() {
    let sig = |status, signer: Option<&str>| Signature { status, signer: signer.map(str::to_owned), catalog: false };
    assert_eq!(sig(SignatureStatus::Unsigned, None).untrusted(), Some((0, "unsigned")));
    assert_eq!(sig(SignatureStatus::Invalid, Some("Microsoft Windows")).untrusted(), Some((1, "invalid")), "a broken Microsoft signature is not trusted");
    assert_eq!(sig(SignatureStatus::Valid, Some("Zoom Video Communications, Inc.")).untrusted(), Some((2, "untrusted_signer")));
    assert_eq!(sig(SignatureStatus::Valid, None).untrusted(), Some((2, "untrusted_signer")));
    assert_eq!(sig(SignatureStatus::Valid, Some("Microsoft Windows")).untrusted(), None);
    assert_eq!(Signature::UNKNOWN.untrusted(), None, "not checked is never reported as unsigned");
}

#[test]
fn lineage_finds_children_and_starters_and_ignores_reused_pids() {
    // 1 explorer → 10 terminal → 20 cmd → 30 exam app → 40 webview; 50 is a reused pid whose
    // "parent" 30 started after it; 60 is an unrelated cmd.
    let mut procs = vec![p(1, 0, "explorer.exe"), p(10, 1, "WindowsTerminal.exe"), p(20, 10, "cmd.exe"), p(30, 20, "phone-proctor-exam.exe"), p(40, 30, "msedgewebview2.exe"), p(60, 1, "cmd.exe")];
    let mut reused = p(50, 30, "cmd.exe");
    reused.created = Some(5);
    procs.push(reused);
    let (own, ancestors) = lineage(&procs, 30);
    assert_eq!(own, [30, 40].into_iter().collect());
    assert_eq!(ancestors, [20, 10, 1].into_iter().collect());
    let blocked = blocked_from(&procs, 30);
    assert_eq!(blocked.iter().map(|b| b.pid).collect::<Vec<_>>(), vec![50, 60], "the starting cmd is not reported, the others are");
}

#[test]
fn only_a_starting_shell_is_left_out_never_another_starter() {
    // An AutoHotkey script or a chat app that starts the exam app is still reported.
    let procs = vec![p(1, 0, "explorer.exe"), p(10, 1, "AutoHotkey64.exe"), p(20, 10, "Discord.exe"), p(30, 20, "phone-proctor-exam.exe")];
    let blocked = blocked_from(&procs, 30);
    assert_eq!(blocked.iter().map(|b| b.name.as_str()).collect::<Vec<_>>(), vec!["AutoHotkey64.exe", "Discord.exe"]);
}

#[test]
fn blocked_apps_contract() {
    let mut chrome = p(7, 1, "chrome.exe");
    chrome.has_window = true;
    let procs = vec![p(1, 0, "explorer.exe"), chrome, p(8, 7, "chrome.exe"), p(9, 1, "Discord.exe"), p(30, 1, "phone-proctor-exam.exe")];
    let apps = blocked_from(&procs, 30);
    assert_eq!(
        apps,
        vec![
            BlockedApp { name: "chrome.exe".into(), pid: 7, category: Category::Browser, has_window: true },
            BlockedApp { name: "chrome.exe".into(), pid: 8, category: Category::Browser, has_window: false },
            BlockedApp { name: "Discord.exe".into(), pid: 9, category: Category::Chat, has_window: false },
        ]
    );
    assert_eq!(serde_json::to_value(&apps[0]).unwrap(), json!({"name": "chrome.exe", "pid": 7, "category": "browser", "has_window": true}));
}

#[test]
fn locations_are_categories_never_paths() {
    let windows = Roots {
        system: vec![r"c:\windows\".into()],
        program_files: vec![r"c:\program files\".into(), r"c:\program files (x86)\".into()],
        packaged: vec![r"c:\program files\windowsapps\".into(), r"c:\windows\systemapps\".into()],
        temp: vec![r"c:\windows\temp\".into()],
        temp_markers: vec![r"\appdata\local\temp\".into()],
        users: vec![r"c:\users\".into()],
        removable: vec![r"e:\".into()],
        network: vec![r"z:\".into()],
    };
    let cases = [
        (r"C:\Windows\System32\svchost.exe", Location::System),
        (r"C:\Program Files\Google\Chrome\Application\chrome.exe", Location::ProgramFiles),
        (r"C:\Program Files (x86)\Steam\steam.exe", Location::ProgramFiles),
        (r"C:\Program Files\WindowsApps\Microsoft.WindowsCalculator_1\Calc.exe", Location::Packaged),
        (r"C:\Windows\SystemApps\Shell\StartMenuExperienceHost.exe", Location::Packaged),
        (r"C:\Users\Asha\Downloads\helper.exe", Location::UserProfile),
        (r"C:\Users\Asha\AppData\Local\Temp\7zS1\setup.exe", Location::Temp),
        (r"C:\Windows\Temp\x.exe", Location::Temp),
        (r"E:\tools\cheat.exe", Location::Removable),
        (r"Z:\share\tool.exe", Location::Network),
        (r"\\server\share\tool.exe", Location::Network),
        (r"D:\Games\game.exe", Location::Other),
        ("", Location::Unknown),
    ];
    for (path, expected) in cases {
        assert_eq!(location_of(path, &windows), expected, "{path}");
    }
    let unix = Roots {
        system: vec!["/usr/bin/".into(), "/system/".into()],
        program_files: vec!["/applications/".into(), "/opt/".into()],
        temp: vec!["/tmp/".into(), "/private/var/folders/".into()],
        users: vec!["/home/".into(), "/users/".into()],
        removable: vec!["/media/".into(), "/volumes/".into()],
        ..Roots::default()
    };
    assert_eq!(location_of("/Applications/Discord.app/Contents/MacOS/Discord", &unix), Location::ProgramFiles);
    assert_eq!(location_of("/Users/asha/Downloads/tool", &unix), Location::UserProfile);
    assert_eq!(location_of("/Volumes/USB/tool", &unix), Location::Removable);
    assert_eq!(location_of("/usr/bin/bash", &unix), Location::System);
    assert_eq!(serde_json::to_value(Location::ProgramFiles).unwrap(), json!("program_files"));
    assert_eq!(Location::UserProfile.as_str(), "user_profile");
}

#[test]
fn macos_signatures_are_parsed() {
    let google = "Executable=/Applications/Google Chrome.app/Contents/MacOS/Google Chrome\nIdentifier=com.google.Chrome\nAuthority=Developer ID Application: Google LLC (EQHXZ8M8AV)\nAuthority=Developer ID Certification Authority\nAuthority=Apple Root CA\n";
    assert_eq!(parse_codesign(google, true), Signature { status: SignatureStatus::Valid, signer: Some("Google LLC".into()), catalog: false });
    assert_eq!(parse_codesign(google, false).status, SignatureStatus::Invalid, "a signature that does not verify");
    let apple = "Executable=/bin/ls\nAuthority=Software Signing\nAuthority=Apple Code Signing Certification Authority\n";
    assert!(trusted_signer(parse_codesign(apple, true).signer.as_deref().unwrap()));
    let adhoc = "Executable=/Users/a/tool\nSignature=adhoc\n";
    assert_eq!(parse_codesign(adhoc, true).status, SignatureStatus::Unsigned);
    assert_eq!(parse_codesign("/Users/a/tool: code object is not signed at all\n", false).status, SignatureStatus::Unsigned);
    assert_eq!(parse_codesign("codesign: no such file\n", false).status, SignatureStatus::Unknown);
}

#[test]
fn devices_are_classified_and_bounded() {
    let d = |name: &str, en: &str| Device { name: name.into(), enumerator: en.into() };
    let audio = vec![
        d("Realtek(R) Audio", "HDAUDIO"),
        d("Stereo Mix (Realtek(R) Audio)", "SWD"),
        d("CABLE Output (VB-Audio Virtual Cable)", "ROOT"),
        d("Headset (WH-1000XM4 Hands-Free AG Audio)", "SWD"),
        d("WH-1000XM4", "BTHENUM"),
        d("USB Headset", "USB"),
    ];
    assert_eq!(
        json!(classify_audio(&audio)),
        json!([
            {"name": "CABLE Output (VB-Audio Virtual Cable)", "kind": "virtual"},
            {"name": "Headset (WH-1000XM4 Hands-Free AG Audio)", "kind": "bluetooth"},
            {"name": "Stereo Mix (Realtek(R) Audio)", "kind": "loopback"},
            {"name": "WH-1000XM4", "kind": "bluetooth"},
        ]),
        "a wired USB headset is fine"
    );
    let cams = vec![d("Integrated Camera", "USB"), d("Elgato HD60 S+", "USB"), d("Cam Link 4K", "USB")];
    assert_eq!(capture_cards(&cams), vec!["Cam Link 4K", "Elgato HD60 S+"]);
    let many: Vec<Device> = (0..40).map(|i| d(&format!("VB-Audio {i}"), "ROOT")).collect();
    assert_eq!(classify_audio(&many).len(), MAX_DEVICES);
}

#[test]
fn package_publishers_and_endpoint_parents_are_parsed() {
    assert_eq!(subject_cn("CN=Microsoft Corporation, O=Microsoft Corporation, L=Redmond, S=Washington, C=US"), "Microsoft Corporation");
    assert_eq!(subject_cn("O=\"Contoso, Ltd\", CN=\"Contoso, Ltd\""), "Contoso, Ltd");
    assert_eq!(subject_cn("CN=24803D75-212C-471A-BC57-9EF86AB91435"), "24803D75-212C-471A-BC57-9EF86AB91435");
    assert_eq!(subject_cn("Plain name"), "Plain name");
    assert_eq!(endpoint_enumerator(r"{1}.BTHHFENUM\BTHHFPAUDIO\8&83D2ADD&1&97"), "BTHHFENUM");
    assert_eq!(endpoint_enumerator(r"{1}.INTELAUDIO\FUNC_01&VEN_10EC"), "INTELAUDIO");
    assert_eq!(endpoint_enumerator(r"ROOT\MEDIA\0000"), "ROOT");
    let bt = Device { name: "Headphones (Some Speaker)".into(), enumerator: endpoint_enumerator(r"{1}.BTHENUM\{0000110B}") };
    assert_eq!(audio_kind(&bt), Some("bluetooth"), "Bluetooth by its parent device, whatever its name");
}

#[cfg(windows)]
#[test]
fn nt_paths_map_to_drive_letters() {
    let devices = vec![("C:".to_string(), r"\Device\HarddiskVolume3".to_string()), ("D:".to_string(), r"\Device\HarddiskVolume13".to_string())];
    assert_eq!(os::dos_path(r"\Device\HarddiskVolume3\Windows\System32\svchost.exe", &devices).as_deref(), Some(r"C:\Windows\System32\svchost.exe"));
    assert_eq!(os::dos_path(r"\Device\HarddiskVolume13\x.exe", &devices).as_deref(), Some(r"D:\x.exe"), "volume 13 is not volume 1 or 3");
    assert_eq!(os::dos_path(r"\Device\HarddiskVolume31\x.exe", &devices), None);
    assert_eq!(os::dos_path(r"\Device\Mup\server\x.exe", &devices), None);
}

/// The real machine: every process is listed, this test's own image is found and checked, and the
/// system's own processes have a path even when this test may not open them.
#[cfg(windows)]
#[test]
fn this_machine_is_audited() {
    let list = processes(true).expect("processes");
    let me = list.iter().find(|p| p.pid == std::process::id()).expect("this process is listed");
    assert!(me.path.is_some());
    assert_ne!(me.location, Location::Unknown);
    assert_ne!(me.signature.status, SignatureStatus::Unknown, "a test binary is checked (it is unsigned)");
    let services: Vec<&Proc> = list.iter().filter(|p| p.name.eq_ignore_ascii_case("services.exe")).collect();
    assert!(services.iter().all(|p| p.location == Location::System), "services.exe has a path although it cannot be opened: {services:?}");
    let explorer = list.iter().find(|p| p.name.eq_ignore_ascii_case("explorer.exe"));
    if let Some(explorer) = explorer {
        assert_eq!(explorer.signature.status, SignatureStatus::Valid, "{explorer:?}");
        assert!(explorer.signature.signer.as_deref().is_some_and(trusted_signer));
    }
}
