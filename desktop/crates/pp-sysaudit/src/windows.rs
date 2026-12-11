use crate::*;
use std::ffi::OsString;
use std::os::windows::ffi::{OsStrExt, OsStringExt};
use std::os::windows::io::AsRawHandle;
use windows_sys::core::GUID;
use windows_sys::Win32::Devices::DeviceAndDriverInstallation::{
    SetupDiDestroyDeviceInfoList, SetupDiEnumDeviceInfo, SetupDiGetClassDevsW, SetupDiGetDeviceRegistryPropertyW, CM_DEVCAP_REMOVABLE, DIGCF_ALLCLASSES,
    DIGCF_PRESENT, SPDRP_CAPABILITIES, SPDRP_DEVICEDESC, SPDRP_ENUMERATOR_NAME, SPDRP_FRIENDLYNAME, SP_DEVINFO_DATA,
};
use windows_sys::Win32::Devices::Display::{GetDisplayConfigBufferSizes, QueryDisplayConfig, DISPLAYCONFIG_MODE_INFO, DISPLAYCONFIG_PATH_INFO, QDC_ONLY_ACTIVE_PATHS};
use windows_sys::Win32::Foundation::{CloseHandle, BOOL, FILETIME, HANDLE, HWND, INVALID_HANDLE_VALUE, LPARAM};
use windows_sys::Win32::Graphics::Dwm::{DwmGetWindowAttribute, DWMWA_CLOAKED};
use windows_sys::Win32::NetworkManagement::IpHelper::{GetExtendedTcpTable, MIB_TCP6ROW_OWNER_PID, MIB_TCPROW_OWNER_PID, TCP_TABLE_OWNER_PID_ALL};
use windows_sys::Win32::Security::Cryptography::Catalog::{
    CryptCATAdminAcquireContext2, CryptCATAdminCalcHashFromFileHandle2, CryptCATAdminEnumCatalogFromHash, CryptCATAdminReleaseCatalogContext,
    CryptCATAdminReleaseContext, CryptCATCatalogInfoFromContext, CATALOG_INFO,
};
use windows_sys::Win32::Security::Cryptography::{CertGetNameStringW, CERT_NAME_SIMPLE_DISPLAY_TYPE};
use windows_sys::Win32::Security::WinTrust::{
    WTHelperGetProvSignerFromChain, WTHelperProvDataFromStateData, WinVerifyTrust, DRIVER_ACTION_VERIFY, WINTRUST_ACTION_GENERIC_VERIFY_V2,
    WINTRUST_CATALOG_INFO, WINTRUST_DATA, WINTRUST_FILE_INFO, WTD_CACHE_ONLY_URL_RETRIEVAL, WTD_CHOICE_CATALOG, WTD_CHOICE_FILE, WTD_REVOCATION_CHECK_NONE,
    WTD_REVOKE_NONE, WTD_STATEACTION_CLOSE, WTD_STATEACTION_VERIFY, WTD_UICONTEXT_EXECUTE, WTD_UI_NONE,
};
use windows_sys::Wdk::System::SystemInformation::NtQuerySystemInformation;
use windows_sys::Win32::Storage::FileSystem::{GetDriveTypeW, GetFileVersionInfoSizeW, GetFileVersionInfoW, GetLogicalDrives, QueryDosDeviceW, VerQueryValueW};
use windows_sys::Win32::Storage::Packaging::Appx::{GetPackageId, PACKAGE_ID};
use windows_sys::Win32::System::Registry::{RegCloseKey, RegEnumKeyExW, RegGetValueW, RegOpenKeyExW, HKEY, HKEY_LOCAL_MACHINE, KEY_READ, RRF_RT_REG_DWORD, RRF_RT_REG_SZ};
use windows_sys::Win32::System::SystemInformation::GetSystemWindowsDirectoryW;
use windows_sys::Win32::System::Diagnostics::ToolHelp::{CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W, TH32CS_SNAPPROCESS};
use windows_sys::Win32::System::Threading::{GetProcessTimes, OpenProcess, QueryFullProcessImageNameW, PROCESS_QUERY_LIMITED_INFORMATION};
use windows_sys::Win32::UI::WindowsAndMessaging::{EnumWindows, GetWindow, GetWindowLongW, GetWindowThreadProcessId, IsWindowVisible, GWL_EXSTYLE, GW_OWNER, WS_EX_TOOLWINDOW};

fn wide(s: &str) -> Vec<u16> {
    std::ffi::OsStr::new(s).encode_wide().chain(Some(0)).collect()
}

fn from_wide(buf: &[u16]) -> String {
    let len = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
    OsString::from_wide(&buf[..len]).to_string_lossy().into_owned()
}

const TRUST_E_NOSIGNATURE: i32 = 0x800B0100u32 as i32;
const TRUST_E_SUBJECT_FORM_UNKNOWN: i32 = 0x800B0003u32 as i32;
const TRUST_E_PROVIDER_UNKNOWN: i32 = 0x800B0001u32 as i32;
const CRYPT_E_FILE_ERROR: i32 = 0x80092003u32 as i32;

/// WinVerifyTrust's result for one file: Ok(status) or Err(no signature found).
fn map_status(code: i32) -> Result<SignatureStatus, ()> {
    match code {
        0 => Ok(SignatureStatus::Valid),
        TRUST_E_NOSIGNATURE | TRUST_E_SUBJECT_FORM_UNKNOWN | TRUST_E_PROVIDER_UNKNOWN => Err(()),
        // The file could not be read (locked, gone, no access): not checked, not unsigned.
        CRYPT_E_FILE_ERROR => Ok(SignatureStatus::Unknown),
        c if (c as u32) & 0xFFFF_0000 == 0x8007_0000 => Ok(SignatureStatus::Unknown),
        _ => Ok(SignatureStatus::Invalid),
    }
}

unsafe fn signer_name(state: HANDLE) -> Option<String> {
    let prov = WTHelperProvDataFromStateData(state);
    if prov.is_null() {
        return None;
    }
    let signer = WTHelperGetProvSignerFromChain(prov, 0, 0, 0);
    if signer.is_null() || (*signer).csCertChain == 0 || (*signer).pasCertChain.is_null() {
        return None;
    }
    let cert = (*(*signer).pasCertChain).pCert;
    if cert.is_null() {
        return None;
    }
    let mut buf = vec![0u16; 256];
    let n = CertGetNameStringW(cert, CERT_NAME_SIMPLE_DISPLAY_TYPE, 0, std::ptr::null(), buf.as_mut_ptr(), buf.len() as u32);
    (n > 1).then(|| from_wide(&buf)).filter(|s| !s.is_empty())
}

/// One WinVerifyTrust call (no UI, no network: revocation is not checked and only cached URLs
/// are used, so a locked network or an offline laptop gives the same answer quickly).
unsafe fn verify(data: &mut WINTRUST_DATA) -> (i32, Option<String>) {
    data.cbStruct = std::mem::size_of::<WINTRUST_DATA>() as u32;
    data.dwUIChoice = WTD_UI_NONE;
    data.fdwRevocationChecks = WTD_REVOKE_NONE;
    data.dwStateAction = WTD_STATEACTION_VERIFY;
    data.dwProvFlags = WTD_CACHE_ONLY_URL_RETRIEVAL | WTD_REVOCATION_CHECK_NONE;
    data.dwUIContext = WTD_UICONTEXT_EXECUTE;
    let mut action = WINTRUST_ACTION_GENERIC_VERIFY_V2;
    let code = WinVerifyTrust(INVALID_HANDLE_VALUE as HWND, &mut action, data as *mut WINTRUST_DATA as *mut core::ffi::c_void);
    let signer = signer_name(data.hWVTStateData);
    data.dwStateAction = WTD_STATEACTION_CLOSE;
    WinVerifyTrust(INVALID_HANDLE_VALUE as HWND, &mut action, data as *mut WINTRUST_DATA as *mut core::ffi::c_void);
    (code, signer)
}

/// The Windows catalog that lists this file's hash, verified (inbox binaries carry no
/// embedded signature). SHA-256 catalogs first, then SHA-1.
unsafe fn verify_catalog(path: &[u16], file: &mut std::fs::File) -> Option<(i32, Option<String>)> {
    use std::io::{Seek, SeekFrom};
    for algorithm in [Some(wide("SHA256")), None] {
        let mut admin: isize = 0;
        let alg_ptr = algorithm.as_ref().map_or(std::ptr::null(), |a| a.as_ptr());
        if CryptCATAdminAcquireContext2(&mut admin, &DRIVER_ACTION_VERIFY, alg_ptr, std::ptr::null(), 0) == 0 {
            continue;
        }
        let handle = file.as_raw_handle() as HANDLE;
        let _ = file.seek(SeekFrom::Start(0));
        let mut size = 0u32;
        CryptCATAdminCalcHashFromFileHandle2(admin, handle, &mut size, std::ptr::null_mut(), 0);
        let mut hash = vec![0u8; size.max(1) as usize];
        let _ = file.seek(SeekFrom::Start(0));
        let hashed = size > 0 && CryptCATAdminCalcHashFromFileHandle2(admin, handle, &mut size, hash.as_mut_ptr(), 0) != 0;
        let mut result = None;
        if hashed {
            let catalog = CryptCATAdminEnumCatalogFromHash(admin, hash.as_ptr(), size, 0, std::ptr::null_mut());
            if catalog != 0 {
                let mut info: CATALOG_INFO = std::mem::zeroed();
                info.cbStruct = std::mem::size_of::<CATALOG_INFO>() as u32;
                if CryptCATCatalogInfoFromContext(catalog, &mut info, 0) != 0 {
                    let tag = wide(&hash[..size as usize].iter().map(|b| format!("{b:02X}")).collect::<String>());
                    let mut cat: WINTRUST_CATALOG_INFO = std::mem::zeroed();
                    cat.cbStruct = std::mem::size_of::<WINTRUST_CATALOG_INFO>() as u32;
                    cat.pcwszCatalogFilePath = info.wszCatalogFile.as_ptr();
                    cat.pcwszMemberTag = tag.as_ptr();
                    cat.pcwszMemberFilePath = path.as_ptr();
                    cat.hMemberFile = handle;
                    cat.pbCalculatedFileHash = hash.as_mut_ptr();
                    cat.cbCalculatedFileHash = size;
                    cat.hCatAdmin = admin;
                    let mut data: WINTRUST_DATA = std::mem::zeroed();
                    data.dwUnionChoice = WTD_CHOICE_CATALOG;
                    data.Anonymous.pCatalog = &mut cat;
                    let _ = file.seek(SeekFrom::Start(0));
                    result = Some(verify(&mut data));
                }
                CryptCATAdminReleaseCatalogContext(admin, catalog, 0);
            }
        }
        CryptCATAdminReleaseContext(admin, 0);
        if result.is_some() {
            return result;
        }
    }
    None
}

pub fn verify_signature(path: &str) -> Signature {
    let Ok(mut file) = std::fs::File::open(path) else { return Signature::UNKNOWN };
    let path_w = wide(path);
    unsafe {
        let mut info = WINTRUST_FILE_INFO {
            cbStruct: std::mem::size_of::<WINTRUST_FILE_INFO>() as u32,
            pcwszFilePath: path_w.as_ptr(),
            hFile: file.as_raw_handle() as HANDLE,
            pgKnownSubject: std::ptr::null_mut(),
        };
        let mut data: WINTRUST_DATA = std::mem::zeroed();
        data.dwUnionChoice = WTD_CHOICE_FILE;
        data.Anonymous.pFile = &mut info;
        let (code, signer) = verify(&mut data);
        match map_status(code) {
            Ok(status) => Signature { status, signer: signer.filter(|_| status != SignatureStatus::Unknown), catalog: false },
            Err(()) => match verify_catalog(&path_w, &mut file) {
                Some((code, signer)) => {
                    let status = map_status(code).unwrap_or(SignatureStatus::Unsigned);
                    Signature { status, signer, catalog: true }
                }
                None => Signature { status: SignatureStatus::Unsigned, signer: None, catalog: false },
            },
        }
    }
}

/// The version resource's OriginalFilename (survives renaming the file).
pub fn original_name(path: &str) -> Option<String> {
    let path_w = wide(path);
    unsafe {
        let size = GetFileVersionInfoSizeW(path_w.as_ptr(), std::ptr::null_mut());
        if size == 0 || size > 4 << 20 {
            return None;
        }
        let mut block = vec![0u8; size as usize];
        if GetFileVersionInfoW(path_w.as_ptr(), 0, size, block.as_mut_ptr().cast()) == 0 {
            return None;
        }
        let mut ptr: *mut core::ffi::c_void = std::ptr::null_mut();
        let mut len = 0u32;
        let mut langs: Vec<(u16, u16)> = Vec::new();
        if VerQueryValueW(block.as_ptr().cast(), wide(r"\VarFileInfo\Translation").as_ptr(), &mut ptr, &mut len) != 0 && !ptr.is_null() {
            let pairs = std::slice::from_raw_parts(ptr as *const u16, (len / 2) as usize);
            langs.extend(pairs.chunks_exact(2).map(|c| (c[0], c[1])));
        }
        langs.extend([(0x0409, 0x04B0), (0x0409, 0x04E4), (0x0000, 0x04B0)]);
        for (lang, cp) in langs {
            let query = wide(&format!(r"\StringFileInfo\{lang:04x}{cp:04x}\OriginalFilename"));
            if VerQueryValueW(block.as_ptr().cast(), query.as_ptr(), &mut ptr, &mut len) != 0 && !ptr.is_null() && len > 0 {
                let text = from_wide(std::slice::from_raw_parts(ptr as *const u16, len as usize));
                let text = text.trim().to_owned();
                if !text.is_empty() {
                    return Some(text);
                }
            }
        }
        None
    }
}

struct Image {
    path: String,
    created: Option<u64>,
    /// The publisher (certificate subject CN) of the MSIX/AppX package the process runs from.
    package_publisher: Option<String>,
}

/// The publisher of the package a process belongs to, if it has a package identity.
unsafe fn package_publisher(handle: HANDLE) -> Option<String> {
    let mut size = 0u32;
    if GetPackageId(handle, &mut size, std::ptr::null_mut()) != 122 || size == 0 || size > 1 << 16 {
        return None;
    }
    let mut buf = vec![0u64; (size as usize).div_ceil(8)];
    if GetPackageId(handle, &mut size, buf.as_mut_ptr().cast()) != 0 {
        return None;
    }
    let id = &*(buf.as_ptr() as *const PACKAGE_ID);
    if id.publisher.is_null() {
        return None;
    }
    let len = (0..1024).take_while(|&i| *id.publisher.add(i) != 0).count();
    let subject = from_wide(std::slice::from_raw_parts(id.publisher, len));
    Some(subject_cn(&subject))
}

fn image_path(pid: u32, devices: &[(String, String)]) -> Option<Image> {
    unsafe {
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if handle.is_null() {
            // A process this app may not open (a service of another account, an elevated app):
            // the kernel still names its image file.
            return nt_image_path(pid).and_then(|nt| dos_path(&nt, devices)).map(|path| Image { path, created: None, package_publisher: None });
        }
        let mut buf = vec![0u16; 32768];
        let mut size = buf.len() as u32;
        let path = (QueryFullProcessImageNameW(handle, 0, buf.as_mut_ptr(), &mut size) != 0).then(|| from_wide(&buf[..size as usize]));
        let (mut created_at, mut exited, mut kernel, mut user): (FILETIME, FILETIME, FILETIME, FILETIME) = std::mem::zeroed();
        let created = (GetProcessTimes(handle, &mut created_at, &mut exited, &mut kernel, &mut user) != 0)
            .then_some(((created_at.dwHighDateTime as u64) << 32) | created_at.dwLowDateTime as u64);
        let package_publisher = package_publisher(handle);
        CloseHandle(handle);
        path.map(|path| Image { path, created, package_publisher })
    }
}

/// The image file of any process, as an NT path (`\Device\HarddiskVolume3\…`), without opening
/// the process (SystemProcessIdInformation needs no access right).
fn nt_image_path(pid: u32) -> Option<String> {
    #[repr(C)]
    struct UnicodeString {
        length: u16,
        maximum_length: u16,
        buffer: *mut u16,
    }
    #[repr(C)]
    struct ProcessIdInformation {
        process_id: usize,
        image_name: UnicodeString,
    }
    const SYSTEM_PROCESS_ID_INFORMATION: i32 = 88;
    if pid == 0 || pid == 4 {
        return None;
    }
    let mut buf = vec![0u16; 32_767];
    let mut info = ProcessIdInformation {
        process_id: pid as usize,
        image_name: UnicodeString { length: 0, maximum_length: (buf.len() * 2) as u16 - 2, buffer: buf.as_mut_ptr() },
    };
    let status = unsafe {
        NtQuerySystemInformation(SYSTEM_PROCESS_ID_INFORMATION, (&mut info as *mut ProcessIdInformation).cast(), std::mem::size_of::<ProcessIdInformation>() as u32, std::ptr::null_mut())
    };
    if status < 0 || info.image_name.length == 0 {
        return None;
    }
    let len = (info.image_name.length / 2) as usize;
    Some(OsString::from_wide(&buf[..len.min(buf.len())]).to_string_lossy().into_owned())
}

/// Each drive letter's NT device (`C:` → `\Device\HarddiskVolume3`).
fn dos_devices() -> Vec<(String, String)> {
    let mut out = Vec::new();
    let mask = unsafe { GetLogicalDrives() };
    for i in 0..26u32 {
        if mask & (1 << i) == 0 {
            continue;
        }
        let drive = format!("{}:", (b'A' + i as u8) as char);
        let mut buf = vec![0u16; 1024];
        let n = unsafe { QueryDosDeviceW(wide(&drive).as_ptr(), buf.as_mut_ptr(), buf.len() as u32) };
        if n > 0 {
            out.push((drive, from_wide(&buf)));
        }
    }
    out
}

/// An NT path as a drive-letter path, when its device has a drive letter.
pub(crate) fn dos_path(nt: &str, devices: &[(String, String)]) -> Option<String> {
    devices.iter().find_map(|(drive, device)| {
        let rest = nt.get(device.len()..)?;
        (nt[..device.len()].eq_ignore_ascii_case(device) && rest.starts_with('\\')).then(|| format!("{drive}{rest}"))
    })
}

/// The folders a path is compared with ([`crate::location_of`]): from the registry and the system,
/// never from this process's environment (which the person starting the app controls). Removable
/// and network drives are added per audit ([`drive_roots`]): a USB stick can arrive at any time.
pub fn roots() -> Roots {
    let lower_dir = |dir: &str| format!("{}\\", dir.trim().trim_end_matches('\\').to_lowercase());
    let mut buf = vec![0u16; 260];
    let n = unsafe { GetSystemWindowsDirectoryW(buf.as_mut_ptr(), buf.len() as u32) } as usize;
    let windows = (n > 0 && n < buf.len()).then(|| from_wide(&buf[..n]));
    let mut roots = Roots::default();
    const CURRENT: &str = r"SOFTWARE\Microsoft\Windows\CurrentVersion";
    for value in ["ProgramFilesDir", "ProgramFilesDir (x86)", "ProgramW6432Dir"] {
        if let Some(dir) = reg_string(HKEY_LOCAL_MACHINE, CURRENT, value) {
            let dir = lower_dir(&dir);
            if !roots.program_files.contains(&dir) {
                roots.program_files.push(dir);
            }
        }
    }
    if let Some(dir) = reg_string(HKEY_LOCAL_MACHINE, CURRENT, "ProgramFilesDir") {
        roots.packaged.push(format!("{}windowsapps\\", lower_dir(&dir)));
    }
    if let Some(windows) = &windows {
        let w = lower_dir(windows);
        roots.packaged.push(format!("{w}systemapps\\"));
        roots.temp.push(format!("{w}temp\\"));
        roots.system.push(w);
    }
    if let Some(mut profiles) = reg_string(HKEY_LOCAL_MACHINE, r"SOFTWARE\Microsoft\Windows NT\CurrentVersion\ProfileList", "ProfilesDirectory") {
        if let Some(drive) = windows.as_deref().and_then(|w| w.get(..2)) {
            profiles = profiles.replace("%SystemDrive%", drive).replace("%SYSTEMDRIVE%", drive);
        }
        if !profiles.contains('%') {
            roots.users.push(lower_dir(&profiles));
        }
    }
    roots.temp_markers.push(r"\appdata\local\temp\".into());
    roots
}

/// Removable and network drives now (`e:\\`).
pub fn drive_roots(roots: &mut Roots) {
    const DRIVE_REMOVABLE: u32 = 2;
    const DRIVE_REMOTE: u32 = 4;
    let mask = unsafe { GetLogicalDrives() };
    for i in 0..26u32 {
        if mask & (1 << i) == 0 {
            continue;
        }
        let root = format!("{}:\\", (b'a' + i as u8) as char);
        match unsafe { GetDriveTypeW(wide(&root).as_ptr()) } {
            DRIVE_REMOVABLE => roots.removable.push(root),
            DRIVE_REMOTE => roots.network.push(root),
            _ => {}
        }
    }
}

/// A packaged app's image carries no Authenticode signature of its own: the package is signed
/// and verified when it is installed into a folder only the system can write. Such an image
/// counts as signed by the package publisher; a package registered from any other folder
/// (developer mode) does not.
fn packaged_signature(image: &Image) -> Option<Signature> {
    let publisher = image.package_publisher.as_ref()?;
    let lower = image.path.to_lowercase();
    crate::roots().packaged.iter().any(|root| lower.starts_with(root.as_str())).then(|| Signature {
        status: SignatureStatus::Valid,
        signer: Some(publisher.clone()),
        catalog: false,
    })
}

fn reg_string(root: HKEY, path: &str, value: &str) -> Option<String> {
    let mut buf = vec![0u16; 1024];
    let mut size = (buf.len() * 2) as u32;
    let status = unsafe { RegGetValueW(root, wide(path).as_ptr(), wide(value).as_ptr(), RRF_RT_REG_SZ, std::ptr::null_mut(), buf.as_mut_ptr().cast(), &mut size) };
    (status == 0).then(|| from_wide(&buf)).filter(|s| !s.is_empty())
}

fn reg_dword(root: HKEY, path: &str, value: &str) -> Option<u32> {
    let mut data = 0u32;
    let mut size = 4u32;
    let status = unsafe { RegGetValueW(root, wide(path).as_ptr(), wide(value).as_ptr(), RRF_RT_REG_DWORD, std::ptr::null_mut(), (&mut data as *mut u32).cast(), &mut size) };
    (status == 0).then_some(data)
}

fn subkeys(root: HKEY, path: &str) -> Option<Vec<String>> {
    let mut out = Vec::new();
    unsafe {
        let mut key: HKEY = std::ptr::null_mut();
        if RegOpenKeyExW(root, wide(path).as_ptr(), 0, KEY_READ, &mut key) != 0 {
            return None;
        }
        for index in 0..1024u32 {
            let mut name = vec![0u16; 256];
            let mut len = name.len() as u32;
            if RegEnumKeyExW(key, index, name.as_mut_ptr(), &mut len, std::ptr::null(), std::ptr::null_mut(), std::ptr::null_mut(), std::ptr::null_mut()) != 0 {
                break;
            }
            out.push(from_wide(&name));
        }
        RegCloseKey(key);
    }
    Some(out)
}

unsafe extern "system" fn visit(hwnd: HWND, data: LPARAM) -> BOOL {
    let pids = &mut *(data as *mut HashSet<u32>);
    if IsWindowVisible(hwnd) == 0 || !GetWindow(hwnd, GW_OWNER).is_null() || (GetWindowLongW(hwnd, GWL_EXSTYLE) as u32) & WS_EX_TOOLWINDOW != 0 {
        return 1;
    }
    // Cloaked by its app (a suspended Store app's frame) is no window; cloaked by the shell is
    // a window on another virtual desktop, which the candidate can still switch to.
    const DWM_CLOAKED_APP: u32 = 1;
    let mut cloaked = 0u32;
    if DwmGetWindowAttribute(hwnd, DWMWA_CLOAKED as u32, (&mut cloaked as *mut u32).cast(), 4) == 0 && cloaked & DWM_CLOAKED_APP != 0 {
        return 1;
    }
    let mut pid = 0u32;
    if GetWindowThreadProcessId(hwnd, &mut pid) != 0 {
        pids.insert(pid);
    }
    1
}

fn windowed_pids() -> HashSet<u32> {
    let mut pids: HashSet<u32> = HashSet::new();
    unsafe {
        EnumWindows(Some(visit), &mut pids as *mut HashSet<u32> as LPARAM);
    }
    pids
}

pub fn processes(verify: bool) -> Result<Vec<Proc>, String> {
    let mut table = Vec::new();
    unsafe {
        let snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if snapshot == INVALID_HANDLE_VALUE || snapshot.is_null() {
            return Err("process snapshot failed".into());
        }
        let mut entry: PROCESSENTRY32W = std::mem::zeroed();
        entry.dwSize = std::mem::size_of::<PROCESSENTRY32W>() as u32;
        if Process32FirstW(snapshot, &mut entry) != 0 {
            loop {
                table.push((entry.th32ProcessID, entry.th32ParentProcessID, from_wide(&entry.szExeFile)));
                if Process32NextW(snapshot, &mut entry) == 0 {
                    break;
                }
            }
        }
        CloseHandle(snapshot);
    }
    if table.is_empty() {
        return Err("process enumeration failed".into());
    }
    let windows = windowed_pids();
    let devices = dos_devices();
    let mut roots = crate::roots().clone();
    drive_roots(&mut roots);
    Ok(table
        .into_iter()
        .map(|(pid, ppid, name)| {
            let image = image_path(pid, &devices);
            let facts = image.as_ref().map(|i| file_facts(&i.path, verify));
            let mut signature = match (&facts, pid) {
                (_, 0 | 4) => Signature::UNKNOWN,
                (Some(f), _) => f.signature.clone().unwrap_or(Signature::UNKNOWN),
                (None, _) => Signature::UNKNOWN,
            };
            if signature.status == SignatureStatus::Unsigned {
                if let Some(packaged) = image.as_ref().and_then(packaged_signature) {
                    signature = packaged;
                }
            }
            Proc {
                pid,
                ppid,
                name,
                created: image.as_ref().and_then(|i| i.created),
                original_name: facts.and_then(|f| f.original_name),
                location: image.as_ref().map_or(Location::Unknown, |i| location_of(&i.path, &roots)),
                path: image.map(|i| i.path),
                signature,
                has_window: windows.contains(&pid),
            }
        })
        .collect())
}

pub fn connections() -> Result<Vec<Conn>, String> {
    const AF_INET: u32 = 2;
    const AF_INET6: u32 = 23;
    const ESTABLISHED: u32 = 5;
    let port = |raw: u32| u16::from_be((raw & 0xFFFF) as u16);
    let mut out = Vec::new();
    for family in [AF_INET, AF_INET6] {
        let mut size = 0u32;
        unsafe {
            GetExtendedTcpTable(std::ptr::null_mut(), &mut size, 0, family, TCP_TABLE_OWNER_PID_ALL, 0);
        }
        let mut ok = false;
        let mut buf: Vec<u64> = Vec::new();
        for _ in 0..3 {
            size += 4096;
            buf = vec![0u64; (size as usize).div_ceil(8)];
            let status = unsafe { GetExtendedTcpTable(buf.as_mut_ptr().cast(), &mut size, 0, family, TCP_TABLE_OWNER_PID_ALL, 0) };
            if status == 0 {
                ok = true;
                break;
            }
            if status != 122 {
                break;
            }
        }
        if !ok {
            return Err(format!("TCP table unavailable (family {family})"));
        }
        unsafe {
            let count = *(buf.as_ptr() as *const u32) as usize;
            if family == AF_INET {
                let rows = std::slice::from_raw_parts((buf.as_ptr() as *const u8).add(4) as *const MIB_TCPROW_OWNER_PID, count);
                for r in rows.iter().filter(|r| r.dwState == ESTABLISHED) {
                    let remote = u32::from_be(r.dwRemoteAddr);
                    out.push(Conn { pid: r.dwOwningPid, local_port: port(r.dwLocalPort), remote_port: port(r.dwRemotePort), loopback: remote >> 24 == 127 });
                }
            } else {
                let rows = std::slice::from_raw_parts((buf.as_ptr() as *const u8).add(4) as *const MIB_TCP6ROW_OWNER_PID, count);
                for r in rows.iter().filter(|r| r.dwState == ESTABLISHED) {
                    let addr = std::net::Ipv6Addr::from(r.ucRemoteAddr);
                    let loopback = addr.is_loopback() || addr.to_ipv4_mapped().is_some_and(|v4| v4.is_loopback());
                    out.push(Conn { pid: r.dwOwningPid, local_port: port(r.dwLocalPort), remote_port: port(r.dwRemotePort), loopback });
                }
            }
        }
    }
    Ok(out)
}

fn guid(text: &str) -> GUID {
    let hex: String = text.chars().filter(|c| c.is_ascii_hexdigit()).collect();
    GUID::from_u128(u128::from_str_radix(&hex, 16).unwrap_or(0))
}

unsafe fn property(set: isize, info: &SP_DEVINFO_DATA, prop: u32) -> Option<Vec<u8>> {
    let mut buf = vec![0u8; 1024];
    let mut needed = 0u32;
    if SetupDiGetDeviceRegistryPropertyW(set, info, prop, std::ptr::null_mut(), buf.as_mut_ptr(), buf.len() as u32, &mut needed) == 0 {
        return None;
    }
    buf.truncate(needed as usize);
    Some(buf)
}

unsafe fn text_property(set: isize, info: &SP_DEVINFO_DATA, prop: u32) -> Option<String> {
    let raw = property(set, info, prop)?;
    let wide: Vec<u16> = raw.chunks_exact(2).map(|c| u16::from_le_bytes([c[0], c[1]])).collect();
    Some(from_wide(&wide)).filter(|s| !s.is_empty())
}

/// Present devices of a setup class (or of an enumerator across all classes), with a filter on
/// their capabilities.
fn devices(class: Option<&str>, enumerator: Option<&str>, keep: impl Fn(u32) -> bool) -> Result<Vec<Device>, String> {
    let class_guid = class.map(guid);
    let enumerator_w = enumerator.map(wide);
    let mut flags = DIGCF_PRESENT;
    if class.is_none() {
        flags |= DIGCF_ALLCLASSES;
    }
    unsafe {
        let set = SetupDiGetClassDevsW(
            class_guid.as_ref().map_or(std::ptr::null(), |g| g as *const GUID),
            enumerator_w.as_ref().map_or(std::ptr::null(), |e| e.as_ptr()),
            std::ptr::null_mut(),
            flags,
        );
        if set == -1 || set == 0 {
            return Err("device list unavailable".into());
        }
        let mut out = Vec::new();
        for index in 0..1024u32 {
            let mut info: SP_DEVINFO_DATA = std::mem::zeroed();
            info.cbSize = std::mem::size_of::<SP_DEVINFO_DATA>() as u32;
            if SetupDiEnumDeviceInfo(set, index, &mut info) == 0 {
                break;
            }
            let caps = property(set, &info, SPDRP_CAPABILITIES).filter(|b| b.len() >= 4).map(|b| u32::from_le_bytes([b[0], b[1], b[2], b[3]])).unwrap_or(0);
            if !keep(caps) {
                continue;
            }
            let name = text_property(set, &info, SPDRP_FRIENDLYNAME).or_else(|| text_property(set, &info, SPDRP_DEVICEDESC)).unwrap_or_default();
            let enumerator = text_property(set, &info, SPDRP_ENUMERATOR_NAME).unwrap_or_default();
            if !name.is_empty() {
                out.push(Device { name, enumerator });
            }
        }
        SetupDiDestroyDeviceInfoList(set);
        Ok(out)
    }
}

const MEDIA: &str = "4d36e96c-e325-11ce-bfc1-08002be10318";
const CAMERA: &str = "ca3e7ab9-b4c3-4ae6-8251-579ef933890f";
const IMAGE: &str = "6bdd1fc6-810f-11d0-bec7-08002be10318";
const DISK_DRIVE: &str = "4d36e967-e325-11ce-bfc1-08002be10318";

/// Active audio endpoints (playback and recording), from the store the Windows audio service
/// (MMDevice) keeps in the registry: only endpoints in use now (DEVICE_STATE_ACTIVE), so a
/// Bluetooth headset that is paired but not connected, or a disabled Stereo Mix, is not
/// reported. The enumerator comes from the endpoint's parent device (BTHENUM and BTHHFENUM
/// are Bluetooth).
pub fn audio_devices() -> Result<Vec<Device>, String> {
    const ROOT: &str = r"SOFTWARE\Microsoft\Windows\CurrentVersion\MMDevices\Audio";
    const DESCRIPTION: &str = "{a45c254e-df1c-4efd-8020-67d146a850e0},2";
    const ADAPTER: &str = "{b3f8fa53-0004-438e-9003-51a46e139bfc},6";
    const PARENT: &str = "{b3f8fa53-0004-438e-9003-51a46e139bfc},2";
    const DEVICE_STATE_ACTIVE: u32 = 1;
    let mut out = Vec::new();
    let mut readable = false;
    for flow in ["Render", "Capture"] {
        let base = format!(r"{ROOT}\{flow}");
        let Some(endpoints) = subkeys(HKEY_LOCAL_MACHINE, &base) else { continue };
        readable = true;
        for endpoint in endpoints {
            let key = format!(r"{base}\{endpoint}");
            if reg_dword(HKEY_LOCAL_MACHINE, &key, "DeviceState").map(|s| s & 0xF) != Some(DEVICE_STATE_ACTIVE) {
                continue;
            }
            let props = format!(r"{key}\Properties");
            let description = reg_string(HKEY_LOCAL_MACHINE, &props, DESCRIPTION).unwrap_or_default();
            let adapter = reg_string(HKEY_LOCAL_MACHINE, &props, ADAPTER).unwrap_or_default();
            let name = match (description.is_empty(), adapter.is_empty()) {
                (false, false) => format!("{description} ({adapter})"),
                (false, true) => description,
                (true, _) => adapter,
            };
            let parent = reg_string(HKEY_LOCAL_MACHINE, &props, PARENT).unwrap_or_default();
            if !name.is_empty() {
                out.push(Device { name, enumerator: endpoint_enumerator(&parent) });
            }
        }
    }
    if readable { Ok(out) } else { Err("audio endpoint store unavailable".into()) }
}

pub fn capture_devices() -> Result<Vec<Device>, String> {
    let mut out = devices(Some(CAMERA), None, |_| true)?;
    out.extend(devices(Some(IMAGE), None, |_| true).unwrap_or_default());
    out.extend(devices(Some(MEDIA), None, |_| true).unwrap_or_default());
    Ok(out)
}

/// USB mass storage (the USBSTOR enumerator, as hardware_monitor.py) and any other removable
/// disk drive (USB-attached SCSI, card readers with a card).
pub fn storage_devices() -> Result<Vec<Device>, String> {
    let mut out = devices(None, Some("USBSTOR"), |_| true)?;
    out.extend(devices(Some(DISK_DRIVE), None, |caps| caps & CM_DEVCAP_REMOVABLE != 0).unwrap_or_default());
    let mut seen = HashSet::new();
    out.retain(|d| seen.insert(d.name.clone()));
    Ok(out)
}

/// Active display outputs. A display mirrored to a second screen is one monitor to the
/// desktop (GetSystemMetrics) but two active paths here.
pub fn display_targets() -> Result<u32, String> {
    unsafe {
        let (mut paths, mut modes) = (0u32, 0u32);
        if GetDisplayConfigBufferSizes(QDC_ONLY_ACTIVE_PATHS, &mut paths, &mut modes) != 0 {
            return Err("display configuration unavailable".into());
        }
        let mut path_info: Vec<DISPLAYCONFIG_PATH_INFO> = vec![std::mem::zeroed(); paths as usize];
        let mut mode_info: Vec<DISPLAYCONFIG_MODE_INFO> = vec![std::mem::zeroed(); modes as usize];
        if QueryDisplayConfig(QDC_ONLY_ACTIVE_PATHS, &mut paths, path_info.as_mut_ptr(), &mut modes, mode_info.as_mut_ptr(), std::ptr::null_mut()) != 0 {
            return Err("display configuration unavailable".into());
        }
        Ok(paths)
    }
}
