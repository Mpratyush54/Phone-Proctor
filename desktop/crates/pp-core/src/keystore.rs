//! OS keystore: Windows Credential Manager, macOS Keychain, Linux Secret Service (via `keyring`).
//!
//! Secrets (device credentials, journal HMAC keys) live only here. When the keystore is
//! unavailable (a Linux desktop without a Secret Service), the app refuses to save rather than
//! falling back to plaintext on disk.

use std::collections::HashMap;
use std::sync::Mutex;

pub const SERVICE: &str = "Phone-Proctor Exam";

pub trait SecretStore: Send + Sync {
    fn get(&self, name: &str) -> Result<Option<Vec<u8>>, String>;
    fn set(&self, name: &str, value: &[u8]) -> Result<(), String>;
    fn delete(&self, name: &str) -> Result<(), String>;
}

pub const KEYSTORE_UNAVAILABLE: &str =
    "This laptop's secure password store isn't available, so the exam app can't keep your sign-in safely. Ask your invigilator or IT support.";

pub struct OsKeystore {
    service: String,
}

impl OsKeystore {
    pub fn new(service: &str) -> Self {
        OsKeystore { service: service.into() }
    }

    fn entry(&self, name: &str) -> Result<keyring::Entry, String> {
        keyring::Entry::new(&self.service, name).map_err(|e| {
            log::warn!("keystore entry unavailable: {e}");
            KEYSTORE_UNAVAILABLE.to_owned()
        })
    }
}

impl SecretStore for OsKeystore {
    fn get(&self, name: &str) -> Result<Option<Vec<u8>>, String> {
        match self.entry(name)?.get_secret() {
            Ok(bytes) => Ok(Some(bytes)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(e) => {
                log::warn!("keystore read failed: {e}");
                Err(KEYSTORE_UNAVAILABLE.to_owned())
            }
        }
    }
    fn set(&self, name: &str, value: &[u8]) -> Result<(), String> {
        self.entry(name)?.set_secret(value).map_err(|e| {
            log::warn!("keystore write failed: {e}");
            KEYSTORE_UNAVAILABLE.to_owned()
        })
    }
    fn delete(&self, name: &str) -> Result<(), String> {
        match self.entry(name)?.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(e) => Err(e.to_string()),
        }
    }
}

/// In-memory store for tests and development runs without a keystore.
#[derive(Default)]
pub struct MemoryStore {
    values: Mutex<HashMap<String, Vec<u8>>>,
}

impl SecretStore for MemoryStore {
    fn get(&self, name: &str) -> Result<Option<Vec<u8>>, String> {
        Ok(self.values.lock().unwrap().get(name).cloned())
    }
    fn set(&self, name: &str, value: &[u8]) -> Result<(), String> {
        self.values.lock().unwrap().insert(name.into(), value.to_vec());
        Ok(())
    }
    fn delete(&self, name: &str) -> Result<(), String> {
        self.values.lock().unwrap().remove(name);
        Ok(())
    }
}
