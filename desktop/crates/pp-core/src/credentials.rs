//! The laptop's device credential, kept in the OS keystore (never plaintext on disk).

use serde::{Deserialize, Serialize};
use zeroize::Zeroizing;

use crate::keystore::SecretStore;

#[derive(Clone, Serialize, Deserialize)]
pub struct DeviceCredential {
    pub session_id: String,
    pub device_credential_id: String,
    #[serde(with = "secret_string")]
    pub refresh_token: Zeroizing<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub family_id: Option<String>,
    /// The endpoints this credential belongs to: a credential is never sent anywhere else.
    #[serde(default)]
    pub api_origin: String,
    #[serde(default)]
    pub gateway_url: String,
    /// Signed in with User ID and password (can mint exam-page handoffs).
    #[serde(default)]
    pub sign_in: bool,
}

impl std::fmt::Debug for DeviceCredential {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("DeviceCredential").field("session_id", &self.session_id).field("device_credential_id", &self.device_credential_id).finish_non_exhaustive()
    }
}

mod secret_string {
    use serde::{Deserialize, Deserializer, Serializer};
    use zeroize::Zeroizing;
    pub fn serialize<S: Serializer>(value: &Zeroizing<String>, s: S) -> Result<S::Ok, S::Error> {
        s.serialize_str(value)
    }
    pub fn deserialize<'de, D: Deserializer<'de>>(d: D) -> Result<Zeroizing<String>, D::Error> {
        Ok(Zeroizing::new(String::deserialize(d)?))
    }
}

fn uuid_like(value: &str) -> bool {
    uuid::Uuid::parse_str(value).is_ok()
}

impl DeviceCredential {
    pub fn new(session_id: &str, device_credential_id: &str, refresh_token: &str) -> Self {
        DeviceCredential {
            session_id: session_id.into(),
            device_credential_id: device_credential_id.into(),
            refresh_token: Zeroizing::new(refresh_token.into()),
            family_id: None,
            api_origin: String::new(),
            gateway_url: String::new(),
            sign_in: false,
        }
    }

    pub fn valid(&self) -> bool {
        uuid_like(&self.session_id) && uuid_like(&self.device_credential_id) && !self.refresh_token.is_empty() && self.refresh_token.len() <= 256
    }
}

/// Keystore names: one credential per local enrollment folder.
pub fn credential_key(folder: &str) -> String {
    format!("credential:{folder}")
}

pub fn journal_key_name(folder: &str) -> String {
    format!("journal-key:{folder}")
}

pub fn load(store: &dyn SecretStore, folder: &str) -> Option<DeviceCredential> {
    let bytes = store.get(&credential_key(folder)).ok()??;
    let credential: DeviceCredential = serde_json::from_slice(&bytes).ok()?;
    credential.valid().then_some(credential)
}

pub fn save(store: &dyn SecretStore, folder: &str, credential: &DeviceCredential) -> Result<(), String> {
    if !credential.valid() {
        return Err("The device credential from the server is incomplete.".into());
    }
    let bytes = Zeroizing::new(serde_json::to_vec(credential).map_err(|e| e.to_string())?);
    store.set(&credential_key(folder), &bytes)
}

/// The 32-byte journal HMAC key for a folder, created on first use.
pub fn journal_key(store: &dyn SecretStore, folder: &str) -> Result<[u8; 32], String> {
    let name = journal_key_name(folder);
    if let Some(bytes) = store.get(&name)? {
        if bytes.len() == 32 {
            let mut key = [0u8; 32];
            key.copy_from_slice(&bytes);
            return Ok(key);
        }
    }
    let mut key = [0u8; 32];
    rand::Rng::fill(&mut rand::rngs::OsRng, &mut key[..]);
    store.set(&name, &key)?;
    Ok(key)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::keystore::MemoryStore;

    #[test]
    fn round_trip_and_validation() {
        let store = MemoryStore::default();
        let mut credential = DeviceCredential::new("11111111-1111-1111-1111-111111111111", "22222222-2222-2222-2222-222222222222", "tok");
        credential.api_origin = "https://exam.example".into();
        save(&store, "f", &credential).unwrap();
        let loaded = load(&store, "f").unwrap();
        assert_eq!(loaded.refresh_token.as_str(), "tok");
        assert_eq!(loaded.api_origin, "https://exam.example");
        assert!(!format!("{loaded:?}").contains("tok"), "Debug never prints the secret");
        let bad = DeviceCredential::new("not-a-uuid", "x", "");
        assert!(save(&store, "g", &bad).is_err());
        let key = journal_key(&store, "f").unwrap();
        assert_eq!(journal_key(&store, "f").unwrap(), key, "the key is stable");
    }
}
