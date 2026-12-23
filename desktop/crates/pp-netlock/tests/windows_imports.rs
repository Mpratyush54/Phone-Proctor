//! The shipped service binary must start on every Windows edition.
#![cfg(windows)]

/// DLLs a binary imports (its PE import directory).
fn imports(path: &std::path::Path) -> Vec<String> {
    let d = std::fs::read(path).unwrap();
    let u16_at = |o: usize| u16::from_le_bytes([d[o], d[o + 1]]) as usize;
    let u32_at = |o: usize| u32::from_le_bytes([d[o], d[o + 1], d[o + 2], d[o + 3]]) as usize;
    let pe = u32_at(0x3c);
    let (sections, opt_size) = (u16_at(pe + 6), u16_at(pe + 20));
    let opt = pe + 24;
    let dirs = opt + if u16_at(opt) == 0x20b { 112 } else { 96 };
    let offset = |rva: usize| {
        (0..sections).find_map(|i| {
            let s = opt + opt_size + 40 * i;
            let (va, size, raw) = (u32_at(s + 12), u32_at(s + 8).max(1), u32_at(s + 20));
            (va <= rva && rva < va + size).then(|| rva - va + raw)
        })
    };
    let mut out = Vec::new();
    let mut o = offset(u32_at(dirs + 8)).unwrap();
    while u32_at(o + 12) != 0 {
        let n = offset(u32_at(o + 12)).unwrap();
        let end = d[n..].iter().position(|b| *b == 0).unwrap();
        out.push(String::from_utf8_lossy(&d[n..n + end]).to_ascii_lowercase());
        o += 20;
    }
    out
}

#[test]
fn the_service_does_not_import_the_wlan_api() {
    // Found on Windows Server 2022: without the Wireless LAN service there is no wlanapi.dll, and a
    // static import kept the service (and the app, which links this crate) from starting at all.
    let dlls = imports(std::path::Path::new(env!("CARGO_BIN_EXE_netlock-service")));
    assert!(dlls.iter().any(|d| d == "fwpuclnt.dll"), "read the import table: {dlls:?}");
    assert!(!dlls.iter().any(|d| d == "wlanapi.dll"), "wlanapi.dll must be loaded at run time: {dlls:?}");
}
