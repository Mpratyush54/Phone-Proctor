//! Windows: WFP filters in a dynamic session (network-lock-spec §1), the named pipe (§2) and the
//! service registration.

use serde_json::json;
use std::collections::{BTreeMap, BTreeSet};
use std::ffi::c_void;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};
use std::os::windows::ffi::OsStrExt;
use std::os::windows::io::AsRawHandle;
use std::path::{Path, PathBuf};
use std::ptr::{null, null_mut};

use tokio::net::windows::named_pipe::{NamedPipeClient, NamedPipeServer, ServerOptions};
use windows_sys::core::GUID;
use windows_sys::Win32::Foundation::{CloseHandle, LocalFree, ERROR_PIPE_BUSY, HANDLE, INVALID_HANDLE_VALUE};
use windows_sys::Win32::NetworkManagement::IpHelper::*;
use windows_sys::Win32::NetworkManagement::Ndis::IfOperStatusUp;
use windows_sys::Win32::NetworkManagement::WiFi::*;
use windows_sys::Win32::NetworkManagement::WindowsFilteringPlatform::*;
use windows_sys::Win32::Networking::WinSock::{AF_INET, AF_INET6, AF_UNSPEC, SOCKADDR, SOCKADDR_IN, SOCKADDR_IN6, SOCKADDR_INET};
use windows_sys::Win32::Security::{PSECURITY_DESCRIPTOR, SECURITY_ATTRIBUTES};
use windows_sys::Win32::Storage::FileSystem::{CreateFileW, FILE_FLAG_OVERLAPPED, OPEN_EXISTING};
use windows_sys::Win32::System::Pipes::{GetNamedPipeClientProcessId, GetNamedPipeServerProcessId};
use windows_sys::Win32::System::Rpc::RPC_C_AUTHN_WINNT;
use windows_sys::Win32::System::Threading::{OpenProcess, QueryFullProcessImageNameW, PROCESS_QUERY_LIMITED_INFORMATION};

use crate::client::Connector;
use crate::hotspot::{NeighState, Neighbor, NetworkFacts, WifiFacts};
use crate::ipc::{Peer, PIPE_NAME};
use crate::observe::{default_like, NetSnapshot, Route};
use crate::rules::{wfp_plan, RuleSet, WfpCond, WfpLayer};
use crate::server::Stream;
use crate::service::{Firewall, Integrity, Probe};

pub const SERVICE_NAME: &str = "PhoneProctorNetLock";
pub const SERVICE_DISPLAY: &str = "Phone-Proctor Network Lock";
pub const SERVICE_EXE: &str = "netlock-service.exe";
const PROVIDER_KEY: GUID = GUID::from_u128(0x5b0f3c2e_8a1d_4e47_9d2a_6f1e3c9b7a10);
const SUBLAYER_KEY: GUID = GUID::from_u128(0x5b0f3c2e_8a1d_4e47_9d2a_6f1e3c9b7a11);
const FWP_E_ALREADY_EXISTS: u32 = 0x8032_0009;
const FWP_E_NOT_FOUND: [u32; 3] = [0x8032_0002, 0x8032_0003, 0x8032_0008];
/// SYSTEM: everything. Interactive users: read/write data only (not FILE_APPEND_DATA, which on a
/// pipe means creating another instance of it). Network logons: nothing.
const PIPE_SDDL: &str = "D:P(D;;GA;;;NU)(A;;GA;;;SY)(A;;0x12018b;;;IU)";

fn wide(s: &str) -> Vec<u16> {
    std::ffi::OsStr::new(s).encode_wide().chain(std::iter::once(0)).collect()
}

fn from_wide(p: *const u16) -> String {
    if p.is_null() {
        return String::new();
    }
    unsafe {
        let mut n = 0;
        while *p.add(n) != 0 {
            n += 1;
        }
        String::from_utf16_lossy(std::slice::from_raw_parts(p, n))
    }
}

fn wfp_error(code: u32) -> String {
    format!("wfp_0x{code:08x}")
}

pub fn supported() -> Result<(), String> {
    Ok(())
}

// --------------------------------------------------------------------------------- processes

/// The image path of a process.
pub fn exe_of(pid: u32) -> Option<PathBuf> {
    unsafe {
        let process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if process.is_null() {
            return None;
        }
        let mut buf = vec![0u16; 32_768];
        let mut len = buf.len() as u32;
        let ok = QueryFullProcessImageNameW(process, 0, buf.as_mut_ptr(), &mut len);
        CloseHandle(process);
        (ok != 0).then(|| PathBuf::from(String::from_utf16_lossy(&buf[..len as usize])))
    }
}

/// Whether a file carries a valid Authenticode signature (WinVerifyTrust, no UI, no revocation
/// fetch: the lock may already be blocking the CRL servers).
pub fn signed(path: &Path) -> bool {
    use windows_sys::Win32::Security::WinTrust::*;
    let file = wide(&path.to_string_lossy());
    unsafe {
        let mut info: WINTRUST_FILE_INFO = std::mem::zeroed();
        info.cbStruct = std::mem::size_of::<WINTRUST_FILE_INFO>() as u32;
        info.pcwszFilePath = file.as_ptr();
        let mut data: WINTRUST_DATA = std::mem::zeroed();
        data.cbStruct = std::mem::size_of::<WINTRUST_DATA>() as u32;
        data.dwUIChoice = WTD_UI_NONE;
        data.fdwRevocationChecks = WTD_REVOKE_NONE;
        data.dwUnionChoice = WTD_CHOICE_FILE;
        data.Anonymous.pFile = &mut info;
        data.dwStateAction = WTD_STATEACTION_VERIFY;
        let mut action = WINTRUST_ACTION_GENERIC_VERIFY_V2;
        let result = WinVerifyTrust(INVALID_HANDLE_VALUE as _, &mut action, &mut data as *mut _ as *mut c_void);
        data.dwStateAction = WTD_STATEACTION_CLOSE;
        WinVerifyTrust(INVALID_HANDLE_VALUE as _, &mut action, &mut data as *mut _ as *mut c_void);
        result == 0
    }
}

// ----------------------------------------------------------------------------------- the pipe

struct Sd(PSECURITY_DESCRIPTOR);
unsafe impl Send for Sd {}
unsafe impl Sync for Sd {}
impl Drop for Sd {
    fn drop(&mut self) {
        unsafe { LocalFree(self.0 as _) };
    }
}

fn security_descriptor() -> std::io::Result<Sd> {
    let sddl = wide(PIPE_SDDL);
    let mut sd: PSECURITY_DESCRIPTOR = null_mut();
    let ok = unsafe { windows_sys::Win32::Security::Authorization::ConvertStringSecurityDescriptorToSecurityDescriptorW(sddl.as_ptr(), 1, &mut sd, null_mut()) };
    if ok == 0 {
        return Err(std::io::Error::last_os_error());
    }
    Ok(Sd(sd))
}

pub struct Listener {
    next: Option<NamedPipeServer>,
    sd: Sd,
}

fn create_instance(sd: &Sd, first: bool) -> std::io::Result<NamedPipeServer> {
    let mut sa = SECURITY_ATTRIBUTES { nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32, lpSecurityDescriptor: sd.0, bInheritHandle: 0 };
    unsafe {
        ServerOptions::new()
            // The service must own the name: if another program created it first, refuse to start.
            .first_pipe_instance(first)
            .reject_remote_clients(true)
            .max_instances(8)
            .create_with_security_attributes_raw(PIPE_NAME, &mut sa as *mut _ as *mut c_void)
    }
}

pub fn listen() -> std::io::Result<Listener> {
    let sd = security_descriptor()?;
    let first = create_instance(&sd, true)?;
    Ok(Listener { next: Some(first), sd })
}

impl Listener {
    pub async fn accept(&mut self) -> std::io::Result<(Box<dyn Stream>, Peer)> {
        let server = match self.next.take() {
            Some(s) => s,
            None => create_instance(&self.sd, false)?,
        };
        server.connect().await?;
        self.next = create_instance(&self.sd, false).ok();
        let mut pid = 0u32;
        unsafe { GetNamedPipeClientProcessId(server.as_raw_handle() as HANDLE, &mut pid) };
        let exe = if pid != 0 { exe_of(pid) } else { None };
        let is_signed = exe.as_deref().map(signed);
        Ok((Box::new(server), Peer { pid, exe, signed: is_signed }))
    }
}

/// The app's connector. Opens the pipe with only the rights the DACL grants, then checks that the
/// process serving it is the service installed beside the app.
pub fn connector() -> Connector {
    std::sync::Arc::new(|| {
        Box::pin(async {
            let expected = std::env::current_exe().ok().and_then(|p| p.parent().map(|d| d.join(SERVICE_EXE)));
            // The raw handle is kept as an integer across the awaits (HANDLE is not Send).
            fn open() -> Result<usize, bool> {
                let name = wide(PIPE_NAME);
                // FILE_READ_DATA | FILE_WRITE_DATA | FILE_READ_ATTRIBUTES | SYNCHRONIZE
                let h = unsafe { CreateFileW(name.as_ptr(), 0x0001 | 0x0002 | 0x0080 | 0x0010_0000, 0, null(), OPEN_EXISTING, FILE_FLAG_OVERLAPPED, null_mut()) };
                if h != INVALID_HANDLE_VALUE {
                    return Ok(h as usize);
                }
                Err(std::io::Error::last_os_error().raw_os_error() == Some(ERROR_PIPE_BUSY as i32))
            }
            let mut opened = None;
            for _ in 0..40 {
                match open() {
                    Ok(h) => {
                        opened = Some(h);
                        break;
                    }
                    Err(true) => tokio::time::sleep(std::time::Duration::from_millis(50)).await,
                    Err(false) => return Err("service_missing".to_string()),
                }
            }
            let handle = opened.ok_or_else(|| "service_missing".to_string())? as HANDLE;
            let mut server_pid = 0u32;
            unsafe { GetNamedPipeServerProcessId(handle, &mut server_pid) };
            let server_exe = exe_of(server_pid);
            let trusted = match (&expected, &server_exe) {
                (Some(e), Some(s)) => crate::ipc::same_program(e, s),
                _ => false,
            };
            let client = unsafe { NamedPipeClient::from_raw_handle(handle as _) }.map_err(|_| "service_missing".to_string())?;
            if !trusted {
                log::warn!("network lock pipe served by {server_exe:?}, expected {expected:?}");
                return Err("service_untrusted".to_string());
            }
            Ok(Box::new(client) as Box<dyn Stream>)
        })
    })
}

/// The exam app installed beside the service, plus any listed in `netlock-allowed-apps.txt` beside
/// it (Program Files: administrators only).
pub fn allowed_apps() -> Vec<PathBuf> {
    let list = std::env::current_exe().ok().and_then(|p| p.parent().map(|d| d.join("netlock-allowed-apps.txt"))).unwrap_or_default();
    super::allowed_apps_from("phone-proctor-exam.exe", &list)
}

/// Require a signed app when the service itself is signed (a signed release).
pub fn require_signed() -> bool {
    std::env::current_exe().map(|p| signed(&p)).unwrap_or(false)
}

// ------------------------------------------------------------------------------------------ WFP

struct Engine(HANDLE);
unsafe impl Send for Engine {}

impl Engine {
    fn open(dynamic: bool) -> Result<Engine, String> {
        let name = wide(SERVICE_DISPLAY);
        let mut session: FWPM_SESSION0 = unsafe { std::mem::zeroed() };
        session.displayData.name = name.as_ptr() as *mut u16;
        session.flags = if dynamic { FWPM_SESSION_FLAG_DYNAMIC } else { 0 };
        session.txnWaitTimeoutInMSec = 5_000;
        let mut handle: HANDLE = null_mut();
        let rc = unsafe { FwpmEngineOpen0(null(), RPC_C_AUTHN_WINNT, null(), &session, &mut handle) };
        if rc != 0 {
            return Err(wfp_error(rc));
        }
        Ok(Engine(handle))
    }

    fn txn<T>(&self, f: impl FnOnce() -> Result<T, u32>) -> Result<T, String> {
        let rc = unsafe { FwpmTransactionBegin0(self.0, 0) };
        if rc != 0 {
            return Err(wfp_error(rc));
        }
        match f() {
            Ok(v) => {
                let rc = unsafe { FwpmTransactionCommit0(self.0) };
                if rc != 0 { Err(wfp_error(rc)) } else { Ok(v) }
            }
            Err(rc) => {
                unsafe { FwpmTransactionAbort0(self.0) };
                Err(wfp_error(rc))
            }
        }
    }

    fn ensure_provider_and_sublayer(&self) -> Result<(), String> {
        let pname = wide(SERVICE_DISPLAY);
        let sname = wide("Phone-Proctor exam network lock");
        let svc = wide(SERVICE_NAME);
        self.txn(|| unsafe {
            let mut provider: FWPM_PROVIDER0 = std::mem::zeroed();
            provider.providerKey = PROVIDER_KEY;
            provider.displayData.name = pname.as_ptr() as *mut u16;
            provider.serviceName = svc.as_ptr() as *mut u16;
            let rc = FwpmProviderAdd0(self.0, &provider, null_mut());
            if rc != 0 && rc != FWP_E_ALREADY_EXISTS {
                return Err(rc);
            }
            let mut provider_key = PROVIDER_KEY;
            let mut sublayer: FWPM_SUBLAYER0 = std::mem::zeroed();
            sublayer.subLayerKey = SUBLAYER_KEY;
            sublayer.displayData.name = sname.as_ptr() as *mut u16;
            sublayer.providerKey = &mut provider_key;
            sublayer.weight = 0xFFFF;
            let rc = FwpmSubLayerAdd0(self.0, &sublayer, null_mut());
            if rc != 0 && rc != FWP_E_ALREADY_EXISTS {
                return Err(rc);
            }
            Ok(())
        })
    }

    /// Every filter on the lock's layers: (id, sublayer, permit, hard, weight-sublayer-name…).
    fn filters(&self) -> Result<Vec<FilterInfo>, String> {
        let mut out = Vec::new();
        for layer in WfpLayer::ALL {
            unsafe {
                let mut template: FWPM_FILTER_ENUM_TEMPLATE0 = std::mem::zeroed();
                template.layerKey = layer_key(layer);
                template.enumType = FWP_FILTER_ENUM_OVERLAPPING;
                template.actionMask = 0xFFFF_FFFF;
                let mut handle: HANDLE = null_mut();
                let rc = FwpmFilterCreateEnumHandle0(self.0, &template, &mut handle);
                if rc != 0 {
                    return Err(wfp_error(rc));
                }
                loop {
                    let mut entries: *mut *mut FWPM_FILTER0 = null_mut();
                    let mut n = 0u32;
                    let rc = FwpmFilterEnum0(self.0, handle, 256, &mut entries, &mut n);
                    if rc != 0 {
                        FwpmFilterDestroyEnumHandle0(self.0, handle);
                        return Err(wfp_error(rc));
                    }
                    for i in 0..n as usize {
                        let f = &**entries.add(i);
                        out.push(FilterInfo {
                            id: f.filterId,
                            ours: guid_eq(&f.subLayerKey, &SUBLAYER_KEY),
                            permit: f.action.r#type == FWP_ACTION_PERMIT,
                            hard: f.flags & FWPM_FILTER_FLAG_CLEAR_ACTION_RIGHT != 0,
                            name: from_wide(f.displayData.name),
                        });
                    }
                    if !entries.is_null() {
                        FwpmFreeMemory0(&mut (entries as *mut c_void));
                    }
                    if n < 256 {
                        break;
                    }
                }
                FwpmFilterDestroyEnumHandle0(self.0, handle);
            }
        }
        Ok(out)
    }
}

impl Drop for Engine {
    fn drop(&mut self) {
        unsafe { FwpmEngineClose0(self.0) };
    }
}

#[derive(Debug, Clone)]
struct FilterInfo {
    id: u64,
    ours: bool,
    permit: bool,
    hard: bool,
    name: String,
}

fn guid_eq(a: &GUID, b: &GUID) -> bool {
    a.data1 == b.data1 && a.data2 == b.data2 && a.data3 == b.data3 && a.data4 == b.data4
}

fn layer_key(layer: WfpLayer) -> GUID {
    match layer {
        WfpLayer::ConnectV4 => FWPM_LAYER_ALE_AUTH_CONNECT_V4,
        WfpLayer::ConnectV6 => FWPM_LAYER_ALE_AUTH_CONNECT_V6,
        WfpLayer::RecvAcceptV4 => FWPM_LAYER_ALE_AUTH_RECV_ACCEPT_V4,
        WfpLayer::RecvAcceptV6 => FWPM_LAYER_ALE_AUTH_RECV_ACCEPT_V6,
    }
}

/// Owns the memory the conditions of one filter point into.
#[derive(Default)]
struct CondStore {
    v4: Vec<Box<FWP_V4_ADDR_AND_MASK>>,
    v6: Vec<Box<FWP_V6_ADDR_AND_MASK>>,
    blobs: Vec<*mut FWP_BYTE_BLOB>,
}

impl Drop for CondStore {
    fn drop(&mut self) {
        for blob in self.blobs.drain(..) {
            unsafe { FwpmFreeMemory0(&mut (blob as *mut c_void)) };
        }
    }
}

fn condition(c: &WfpCond, store: &mut CondStore) -> Result<FWPM_FILTER_CONDITION0, u32> {
    let mut out: FWPM_FILTER_CONDITION0 = unsafe { std::mem::zeroed() };
    out.matchType = FWP_MATCH_EQUAL;
    match c {
        WfpCond::Loopback => {
            out.fieldKey = FWPM_CONDITION_FLAGS;
            out.matchType = FWP_MATCH_FLAGS_ALL_SET;
            out.conditionValue.r#type = FWP_UINT32;
            out.conditionValue.Anonymous.uint32 = FWP_CONDITION_FLAG_IS_LOOPBACK;
        }
        WfpCond::Protocol(p) => {
            out.fieldKey = FWPM_CONDITION_IP_PROTOCOL;
            out.conditionValue.r#type = FWP_UINT8;
            out.conditionValue.Anonymous.uint8 = *p;
        }
        WfpCond::LocalPort(p) | WfpCond::RemotePort(p) => {
            out.fieldKey = if matches!(c, WfpCond::LocalPort(_)) { FWPM_CONDITION_IP_LOCAL_PORT } else { FWPM_CONDITION_IP_REMOTE_PORT };
            out.conditionValue.r#type = FWP_UINT16;
            out.conditionValue.Anonymous.uint16 = *p;
        }
        WfpCond::RemoteAddr(IpAddr::V4(v4)) => {
            out.fieldKey = FWPM_CONDITION_IP_REMOTE_ADDRESS;
            let mut m = Box::new(FWP_V4_ADDR_AND_MASK { addr: u32::from(*v4), mask: 0xFFFF_FFFF });
            out.conditionValue.r#type = FWP_V4_ADDR_MASK;
            out.conditionValue.Anonymous.v4AddrMask = &mut *m;
            store.v4.push(m);
        }
        WfpCond::RemoteAddr(IpAddr::V6(v6)) => {
            out.fieldKey = FWPM_CONDITION_IP_REMOTE_ADDRESS;
            let mut m = Box::new(FWP_V6_ADDR_AND_MASK { addr: v6.octets(), prefixLength: 128 });
            out.conditionValue.r#type = FWP_V6_ADDR_MASK;
            out.conditionValue.Anonymous.v6AddrMask = &mut *m;
            store.v6.push(m);
        }
        WfpCond::App(path) => {
            let w = wide(path);
            let mut blob: *mut FWP_BYTE_BLOB = null_mut();
            let rc = unsafe { FwpmGetAppIdFromFileName0(w.as_ptr(), &mut blob) };
            if rc != 0 {
                return Err(rc);
            }
            store.blobs.push(blob);
            out.fieldKey = FWPM_CONDITION_ALE_APP_ID;
            out.conditionValue.r#type = FWP_BYTE_BLOB_TYPE;
            out.conditionValue.Anonymous.byteBlob = blob;
        }
    }
    Ok(out)
}

#[derive(Default)]
pub struct PlatformFirewall {
    engine: Option<Engine>,
    ids: Vec<u64>,
    /// Hard permits other programs had on the lock's layers when it engaged.
    foreign_baseline: Option<BTreeSet<u64>>,
}

impl PlatformFirewall {
    pub fn new() -> Self {
        Self::default()
    }

    fn add_plan(&self, engine: &Engine, rules: &RuleSet) -> Result<Vec<u64>, u32> {
        let mut ids = Vec::new();
        let mut provider_key = PROVIDER_KEY;
        for spec in wfp_plan(rules) {
            let mut store = CondStore::default();
            let mut conds = Vec::with_capacity(spec.conds.len());
            for c in &spec.conds {
                conds.push(condition(c, &mut store)?);
            }
            let name = wide(&spec.name);
            let mut f: FWPM_FILTER0 = unsafe { std::mem::zeroed() };
            f.displayData.name = name.as_ptr() as *mut u16;
            f.providerKey = &mut provider_key;
            f.layerKey = layer_key(spec.layer);
            f.subLayerKey = SUBLAYER_KEY;
            f.weight.r#type = FWP_UINT8;
            f.weight.Anonymous.uint8 = spec.weight;
            f.numFilterConditions = conds.len() as u32;
            f.filterCondition = if conds.is_empty() { null_mut() } else { conds.as_mut_ptr() };
            f.action.r#type = if spec.permit { FWP_ACTION_PERMIT } else { FWP_ACTION_BLOCK };
            let mut id = 0u64;
            let rc = unsafe { FwpmFilterAdd0(engine.0, &f, null_mut(), &mut id) };
            if rc != 0 {
                return Err(rc);
            }
            ids.push(id);
        }
        Ok(ids)
    }
}

impl Firewall for PlatformFirewall {
    fn apply(&mut self, rules: &RuleSet) -> Result<usize, String> {
        if self.engine.is_none() {
            let engine = Engine::open(true)?;
            engine.ensure_provider_and_sublayer()?;
            self.engine = Some(engine);
        }
        let engine = self.engine.as_ref().unwrap();
        // New filters first, then the old ones go, in one transaction: never a gap.
        let old = self.ids.clone();
        let new = engine.txn(|| {
            let ids = self.add_plan(engine, rules)?;
            for id in &old {
                let rc = unsafe { FwpmFilterDeleteById0(engine.0, *id) };
                if rc != 0 && !FWP_E_NOT_FOUND.contains(&rc) {
                    return Err(rc);
                }
            }
            Ok(ids)
        })?;
        self.ids = new;
        if self.foreign_baseline.is_none() {
            self.foreign_baseline = engine.filters().ok().map(|all| all.iter().filter(|f| !f.ours && f.permit && f.hard).map(|f| f.id).collect());
        }
        Ok(self.ids.len())
    }

    fn remove(&mut self) -> Result<(), String> {
        if let Some(engine) = self.engine.take() {
            let ids = std::mem::take(&mut self.ids);
            let result = engine.txn(|| {
                for id in &ids {
                    let rc = unsafe { FwpmFilterDeleteById0(engine.0, *id) };
                    if rc != 0 && !FWP_E_NOT_FOUND.contains(&rc) {
                        return Err(rc);
                    }
                }
                Ok(())
            });
            drop(engine); // the dynamic session ends: Windows removes anything left
            result?;
        }
        self.ids.clear();
        self.foreign_baseline = None;
        Ok(())
    }

    fn verify(&mut self, _rules: &RuleSet) -> Integrity {
        let Some(engine) = self.engine.as_ref() else { return Integrity::Missing(json!({"engine": "closed"})) };
        let all = match engine.filters() {
            Ok(all) => all,
            Err(e) => return Integrity::Missing(json!({"enumerate": e})),
        };
        let ours: BTreeSet<u64> = self.ids.iter().copied().collect();
        let present: BTreeSet<u64> = all.iter().filter(|f| f.ours).map(|f| f.id).collect();
        let missing = ours.difference(&present).count();
        let intruders: Vec<&FilterInfo> = all.iter().filter(|f| f.ours && !ours.contains(&f.id)).collect();
        if !intruders.is_empty() {
            // Someone added filters inside the lock's own sublayer: delete them, then re-apply.
            let names: Vec<String> = intruders.iter().map(|f| f.name.chars().take(60).collect()).collect();
            let _ = engine.txn(|| {
                for f in &intruders {
                    unsafe { FwpmFilterDeleteById0(engine.0, f.id) };
                }
                Ok(())
            });
            return Integrity::Modified(json!({"expected": ours.len(), "present": present.len(), "added": names, "modified": true}));
        }
        if missing > 0 {
            return Integrity::Missing(json!({"expected": ours.len(), "present": ours.len() - missing}));
        }
        let baseline = self.foreign_baseline.clone().unwrap_or_default();
        let foreign: Vec<String> = all.iter().filter(|f| !f.ours && f.permit && f.hard && !baseline.contains(&f.id)).map(|f| f.name.chars().take(60).collect()).collect();
        if !foreign.is_empty() {
            return Integrity::Foreign(json!({"hard_permits": foreign}));
        }
        Integrity::Intact
    }
}

/// `--release`: delete every filter in the lock's sublayer, then the sublayer and provider, even
/// when the service is not running (network-lock-spec §1, recovery).
pub fn cleanup() -> Result<(), String> {
    let engine = Engine::open(false)?;
    let ours: Vec<u64> = engine.filters()?.into_iter().filter(|f| f.ours).map(|f| f.id).collect();
    engine.txn(|| {
        for id in &ours {
            unsafe { FwpmFilterDeleteById0(engine.0, *id) };
        }
        let rc = unsafe { FwpmSubLayerDeleteByKey0(engine.0, &SUBLAYER_KEY) };
        if rc != 0 && !FWP_E_NOT_FOUND.contains(&rc) && rc != 0x8032_0007 {
            log::warn!("sublayer delete: 0x{rc:08x}");
        }
        let rc = unsafe { FwpmProviderDeleteByKey0(engine.0, &PROVIDER_KEY) };
        if rc != 0 && !FWP_E_NOT_FOUND.contains(&rc) && rc != 0x8032_0007 {
            log::warn!("provider delete: 0x{rc:08x}");
        }
        Ok(())
    })
}

// --------------------------------------------------------------------------------- IP helper

fn sockaddr_ip(sa: *const SOCKADDR) -> Option<IpAddr> {
    if sa.is_null() {
        return None;
    }
    unsafe {
        match (*sa).sa_family {
            AF_INET => {
                let v4 = &*(sa as *const SOCKADDR_IN);
                Some(IpAddr::V4(Ipv4Addr::from(u32::from_be(v4.sin_addr.S_un.S_addr))))
            }
            AF_INET6 => {
                let v6 = &*(sa as *const SOCKADDR_IN6);
                Some(IpAddr::V6(Ipv6Addr::from(v6.sin6_addr.u.Byte)))
            }
            _ => None,
        }
    }
}

fn inet_ip(sa: &SOCKADDR_INET) -> Option<IpAddr> {
    sockaddr_ip(sa as *const SOCKADDR_INET as *const SOCKADDR)
}

struct Adapter {
    index: u32,
    name: String,
    up: bool,
    loopback: bool,
    wifi: bool,
    dns: Vec<IpAddr>,
    v4: Option<(Ipv4Addr, u8)>,
    gateway_v4: Option<Ipv4Addr>,
}

fn adapters() -> Vec<Adapter> {
    let mut out = Vec::new();
    let mut size: u32 = 32 * 1024;
    let flags = GAA_FLAG_SKIP_ANYCAST | GAA_FLAG_SKIP_MULTICAST | GAA_FLAG_INCLUDE_GATEWAYS;
    let mut buf: Vec<u64> = Vec::new();
    for _ in 0..3 {
        buf = vec![0u64; size as usize / 8 + 1];
        let rc = unsafe { GetAdaptersAddresses(AF_UNSPEC as u32, flags, null(), buf.as_mut_ptr() as *mut IP_ADAPTER_ADDRESSES_LH, &mut size) };
        if rc == 0 {
            break;
        }
        if rc != 111 {
            return out; // not ERROR_BUFFER_OVERFLOW
        }
    }
    unsafe {
        let mut cur = buf.as_ptr() as *const IP_ADAPTER_ADDRESSES_LH;
        while !cur.is_null() {
            let a = &*cur;
            let mut dns = Vec::new();
            let mut d = a.FirstDnsServerAddress;
            while !d.is_null() {
                if let Some(ip) = sockaddr_ip((*d).Address.lpSockaddr) {
                    dns.push(ip);
                }
                d = (*d).Next;
            }
            let mut v4 = None;
            let mut u = a.FirstUnicastAddress;
            while !u.is_null() {
                if let Some(IpAddr::V4(ip)) = sockaddr_ip((*u).Address.lpSockaddr) {
                    v4.get_or_insert((ip, (*u).OnLinkPrefixLength));
                }
                u = (*u).Next;
            }
            let mut gateway_v4 = None;
            let mut g = a.FirstGatewayAddress;
            while !g.is_null() {
                if let Some(IpAddr::V4(ip)) = sockaddr_ip((*g).Address.lpSockaddr) {
                    gateway_v4.get_or_insert(ip);
                }
                g = (*g).Next;
            }
            out.push(Adapter {
                index: a.Anonymous1.Anonymous.IfIndex,
                name: from_wide(a.FriendlyName),
                up: a.OperStatus == IfOperStatusUp,
                loopback: a.IfType == IF_TYPE_SOFTWARE_LOOPBACK,
                wifi: a.IfType == IF_TYPE_IEEE80211,
                dns,
                v4,
                gateway_v4,
            });
            cur = a.Next;
        }
    }
    out
}

fn routes(names: &BTreeMap<u32, String>) -> Vec<Route> {
    let mut out = Vec::new();
    unsafe {
        let mut table: *mut MIB_IPFORWARD_TABLE2 = null_mut();
        if GetIpForwardTable2(AF_UNSPEC, &mut table) != 0 || table.is_null() {
            return out;
        }
        let rows = std::slice::from_raw_parts((*table).Table.as_ptr(), (*table).NumEntries as usize);
        for row in rows {
            let Some(dest) = inet_ip(&row.DestinationPrefix.Prefix) else { continue };
            let prefix = format!("{dest}/{}", row.DestinationPrefix.PrefixLength);
            if !default_like(&prefix) {
                continue;
            }
            let gateway = inet_ip(&row.NextHop).filter(|g| !g.is_unspecified()).map(|g| g.to_string());
            let interface = names.get(&row.InterfaceIndex).cloned().unwrap_or_else(|| row.InterfaceIndex.to_string());
            out.push(Route { prefix, gateway, interface });
        }
        FreeMibTable(table as *const c_void);
    }
    out
}

fn neighbors(index: u32) -> Vec<Neighbor> {
    let mut out = Vec::new();
    unsafe {
        let mut table: *mut MIB_IPNET_TABLE2 = null_mut();
        if GetIpNetTable2(AF_INET, &mut table) != 0 || table.is_null() {
            return out;
        }
        let rows = std::slice::from_raw_parts((*table).Table.as_ptr(), (*table).NumEntries as usize);
        for row in rows.iter().filter(|r| r.InterfaceIndex == index) {
            let Some(ip) = inet_ip(&row.Address) else { continue };
            use windows_sys::Win32::Networking::WinSock::{NlnsDelay, NlnsPermanent, NlnsProbe, NlnsReachable, NlnsStale};
            let state = match row.State {
                s if s == NlnsReachable || s == NlnsDelay || s == NlnsProbe => NeighState::Reachable,
                s if s == NlnsStale => NeighState::Stale,
                s if s == NlnsPermanent => NeighState::Permanent,
                _ => NeighState::Unreachable,
            };
            out.push(Neighbor { ip, interface: index.to_string(), state });
        }
        FreeMibTable(table as *const c_void);
    }
    out
}

fn if_octets(index: u32) -> (u64, u64) {
    unsafe {
        let mut row: MIB_IF_ROW2 = std::mem::zeroed();
        row.InterfaceIndex = index;
        if GetIfEntry2(&mut row) == 0 { (row.InOctets, row.OutOctets) } else { (0, 0) }
    }
}

/// The WLAN API, loaded at run time: `wlanapi.dll` exists only where the Wireless LAN service is
/// installed (not on Windows Server by default), and a static import would stop the service and
/// the app from starting at all there.
struct Wlan {
    open: unsafe extern "system" fn(u32, *const c_void, *mut u32, *mut HANDLE) -> u32,
    close: unsafe extern "system" fn(HANDLE, *const c_void) -> u32,
    enumerate: unsafe extern "system" fn(HANDLE, *const c_void, *mut *mut WLAN_INTERFACE_INFO_LIST) -> u32,
    query: unsafe extern "system" fn(HANDLE, *const GUID, WLAN_INTF_OPCODE, *const c_void, *mut u32, *mut *mut c_void, *mut WLAN_OPCODE_VALUE_TYPE) -> u32,
    free: unsafe extern "system" fn(*const c_void),
}

fn load_wlan() -> Option<Wlan> {
    use windows_sys::Win32::System::LibraryLoader::{GetProcAddress, LoadLibraryExW, LOAD_LIBRARY_SEARCH_SYSTEM32};
    unsafe {
        let module = LoadLibraryExW(wide("wlanapi.dll").as_ptr(), null_mut(), LOAD_LIBRARY_SEARCH_SYSTEM32);
        if module.is_null() {
            return None;
        }
        let f = |name: &[u8]| GetProcAddress(module, name.as_ptr());
        Some(Wlan {
            open: std::mem::transmute(f(b"WlanOpenHandle ")?),
            close: std::mem::transmute(f(b"WlanCloseHandle ")?),
            enumerate: std::mem::transmute(f(b"WlanEnumInterfaces ")?),
            query: std::mem::transmute(f(b"WlanQueryInterface ")?),
            free: std::mem::transmute(f(b"WlanFreeMemory ")?),
        })
    }
}

/// SSID and BSSID of the connected Wi-Fi interface (WLAN API; never `netsh`, whose output follows
/// the system language).
fn wlan() -> Option<(String, String)> {
    let api = load_wlan()?;
    unsafe {
        let mut version = 0u32;
        let mut client: HANDLE = null_mut();
        if (api.open)(2, null(), &mut version, &mut client) != 0 {
            return None;
        }
        let mut result = None;
        let mut list: *mut WLAN_INTERFACE_INFO_LIST = null_mut();
        if (api.enumerate)(client, null(), &mut list) == 0 && !list.is_null() {
            let infos = std::slice::from_raw_parts((*list).InterfaceInfo.as_ptr(), (*list).dwNumberOfItems as usize);
            for info in infos {
                if info.isState != wlan_interface_state_connected {
                    continue;
                }
                let mut size = 0u32;
                let mut data: *mut c_void = null_mut();
                let rc = (api.query)(client, &info.InterfaceGuid, wlan_intf_opcode_current_connection, null(), &mut size, &mut data, null_mut());
                if rc == 0 && !data.is_null() {
                    let attrs = &*(data as *const WLAN_CONNECTION_ATTRIBUTES);
                    let assoc = &attrs.wlanAssociationAttributes;
                    let len = (assoc.dot11Ssid.uSSIDLength as usize).min(32);
                    let ssid = String::from_utf8_lossy(&assoc.dot11Ssid.ucSSID[..len]).into_owned();
                    let b = assoc.dot11Bssid;
                    let bssid = format!("{:02x}:{:02x}:{:02x}:{:02x}:{:02x}:{:02x}", b[0], b[1], b[2], b[3], b[4], b[5]);
                    result = Some((ssid, bssid));
                    (api.free)(data);
                    break;
                }
            }
            (api.free)(list as *const c_void);
        }
        (api.close)(client, null());
        result
    }
}

pub struct PlatformProbe;

impl Probe for PlatformProbe {
    fn dns_servers(&self) -> Vec<IpAddr> {
        let mut all: Vec<IpAddr> = adapters().into_iter().filter(|a| a.up && !a.loopback).flat_map(|a| a.dns).collect();
        all.sort();
        all.dedup();
        all
    }

    /// Port 53 only for the DNS Client service host (svchost.exe): every program resolves through
    /// it, so nothing else needs the resolvers directly.
    fn dns_app(&self) -> Option<String> {
        let root = std::env::var("SystemRoot").unwrap_or_else(|_| r"C:\Windows".into());
        let path = format!(r"{root}\System32\svchost.exe");
        Path::new(&path).exists().then_some(path)
    }

    fn snapshot(&self) -> NetSnapshot {
        let list = adapters();
        let names: BTreeMap<u32, String> = list.iter().map(|a| (a.index, a.name.clone())).collect();
        NetSnapshot {
            interfaces: list.iter().filter(|a| a.up && !a.loopback).map(|a| a.name.clone()).collect(),
            routes: routes(&names).into_iter().collect(),
        }
    }

    fn network_facts(&self) -> NetworkFacts {
        let list = adapters();
        let mut facts = NetworkFacts::default();
        match list.iter().find(|a| a.wifi && a.up) {
            Some(w) => {
                let (ssid, bssid) = wlan().map(|(s, b)| (Some(s), Some(b))).unwrap_or((None, None));
                facts.wifi = WifiFacts {
                    connected: ssid.is_some(),
                    ssid,
                    bssid,
                    gateway: w.gateway_v4.map(|g| g.to_string()),
                    interface: Some(w.index.to_string()),
                    address: w.v4,
                };
                facts.neighbors = neighbors(w.index);
                (facts.rx_bytes, facts.tx_bytes) = if_octets(w.index);
            }
            None => {
                for a in list.iter().filter(|a| a.up && !a.loopback) {
                    let (rx, tx) = if_octets(a.index);
                    facts.rx_bytes += rx;
                    facts.tx_bytes += tx;
                }
            }
        }
        facts
    }
}

// ------------------------------------------------------------------------------------ service

pub fn install(exe: &Path) -> Result<(), String> {
    use windows_service::service::{ServiceAccess, ServiceErrorControl, ServiceInfo, ServiceStartType, ServiceType};
    use windows_service::service_manager::{ServiceManager, ServiceManagerAccess};
    let manager = ServiceManager::local_computer(None::<&str>, ServiceManagerAccess::CONNECT | ServiceManagerAccess::CREATE_SERVICE).map_err(|e| e.to_string())?;
    let info = ServiceInfo {
        name: SERVICE_NAME.into(),
        display_name: SERVICE_DISPLAY.into(),
        service_type: ServiceType::OWN_PROCESS,
        start_type: ServiceStartType::AutoStart,
        error_control: ServiceErrorControl::Normal,
        executable_path: exe.to_path_buf(),
        launch_arguments: vec!["--service".into()],
        dependencies: vec![windows_service::service::ServiceDependency::Service("BFE".into())],
        account_name: None, // LocalSystem
        account_password: None,
    };
    let access = ServiceAccess::QUERY_STATUS | ServiceAccess::START | ServiceAccess::CHANGE_CONFIG;
    let service = match manager.create_service(&info, access) {
        Ok(s) => s,
        Err(_) => {
            let s = manager.open_service(SERVICE_NAME, access).map_err(|e| e.to_string())?;
            s.change_config(&info).map_err(|e| e.to_string())?;
            s
        }
    };
    let _ = service.set_description("Blocks other internet access on this laptop while a Phone-Proctor exam runs. Removes its rules when the exam ends or the app closes.");
    use windows_service::service::{ServiceAction, ServiceActionType, ServiceFailureActions, ServiceFailureResetPeriod};
    let restart = ServiceAction { action_type: ServiceActionType::Restart, delay: std::time::Duration::from_secs(2) };
    let _ = service.update_failure_actions(ServiceFailureActions {
        reset_period: ServiceFailureResetPeriod::After(std::time::Duration::from_secs(86_400)),
        reboot_msg: None,
        command: None,
        actions: Some(vec![restart.clone(), restart.clone(), restart]),
    });
    service.start::<&str>(&[]).or_else(|e| if e.to_string().contains("1056") { Ok(()) } else { Err(e) }).map_err(|e| e.to_string())?;
    Ok(())
}

pub fn uninstall() -> Result<(), String> {
    use windows_service::service::ServiceAccess;
    use windows_service::service_manager::{ServiceManager, ServiceManagerAccess};
    if let Ok(manager) = ServiceManager::local_computer(None::<&str>, ServiceManagerAccess::CONNECT) {
        if let Ok(service) = manager.open_service(SERVICE_NAME, ServiceAccess::STOP | ServiceAccess::DELETE | ServiceAccess::QUERY_STATUS) {
            let _ = service.stop();
            let _ = service.delete();
        }
    }
    cleanup()
}

