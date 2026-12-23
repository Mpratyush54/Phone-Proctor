//! Deployment settings (`desktop-deployment.json` beside the executable, as the Qt app's frozen
//! build). Release builds take no command-line overrides: a candidate cannot point the app at
//! another server without editing the install, and the file's SHA-256 is reported to the server
//! with the app's integrity report.

use serde::Deserialize;
use url::Url;

#[derive(Debug, Clone, Deserialize, PartialEq)]
pub struct Deployment {
    /// API origin, e.g. `https://exam.example`.
    pub api: String,
    /// Gateway URL, e.g. `wss://exam.example/agent`.
    pub gateway: String,
    /// Loopback development: plaintext http/ws allowed (only to 127.0.0.1/localhost/::1).
    #[serde(default)]
    pub development: bool,
    /// Folder with `device.crt` + `device.key` (institution-issued client certificate, managed laptops).
    #[serde(default)]
    pub cert_dir: Option<String>,
    /// SHA-256 pins (base64) of the server's SubjectPublicKeyInfo. When set, any other key is refused,
    /// even one signed by a CA the candidate installed.
    #[serde(default)]
    pub spki_sha256: Vec<String>,
    /// Also trust the operating system's root store (institution TLS inspection). Off by default:
    /// only the bundled Mozilla roots are trusted, so a root CA a candidate adds cannot intercept.
    #[serde(default)]
    pub trust_os_roots: bool,
    /// Require the client certificate (product mode on managed laptops).
    #[serde(default)]
    pub require_client_certificate: bool,
}

pub const ADDRESS_MISMATCH_TEXT: &str = "This laptop's Phone-Proctor app isn't set up correctly for your institution, so it can't connect. Ask your invigilator or IT support to check the app's settings.";

fn loopback(host: &str) -> bool {
    matches!(host, "127.0.0.1" | "localhost" | "::1" | "[::1]")
}

impl Deployment {
    pub fn origin(&self) -> String {
        self.api.trim_end_matches('/').to_owned()
    }

    /// remote.validate_endpoints + the desktop client's host check.
    pub fn validate(&self) -> Result<(), String> {
        let api = Url::parse(&self.api).map_err(|_| ADDRESS_MISMATCH_TEXT.to_string())?;
        let gateway = Url::parse(&self.gateway).map_err(|_| ADDRESS_MISMATCH_TEXT.to_string())?;
        let secure = !self.development;
        for (url, allowed) in [(&api, if secure { &["https"][..] } else { &["http", "https"][..] }), (&gateway, if secure { &["wss"][..] } else { &["ws", "wss"][..] })] {
            let host = url.host_str().unwrap_or_default();
            if !allowed.contains(&url.scheme()) || host.is_empty() || !url.username().is_empty() || url.password().is_some() || url.fragment().is_some() || url.query().is_some() {
                return Err(ADDRESS_MISMATCH_TEXT.into());
            }
            if matches!(url.scheme(), "http" | "ws") && !loopback(host) {
                return Err(ADDRESS_MISMATCH_TEXT.into());
            }
        }
        if !matches!(api.path(), "" | "/") {
            return Err(ADDRESS_MISMATCH_TEXT.into());
        }
        if secure && api.host_str() != gateway.host_str() {
            return Err(ADDRESS_MISMATCH_TEXT.into());
        }
        for pin in &self.spki_sha256 {
            use base64::Engine;
            match base64::engine::general_purpose::STANDARD.decode(pin) {
                Ok(bytes) if bytes.len() == 32 => {}
                _ => return Err(ADDRESS_MISMATCH_TEXT.into()),
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn d(api: &str, gateway: &str, development: bool) -> Deployment {
        Deployment { api: api.into(), gateway: gateway.into(), development, cert_dir: None, spki_sha256: vec![], trust_os_roots: false, require_client_certificate: false }
    }

    #[test]
    fn product_mode_needs_tls_and_one_host() {
        assert!(d("https://exam.example", "wss://exam.example/agent", false).validate().is_ok());
        assert!(d("http://exam.example", "wss://exam.example/agent", false).validate().is_err());
        assert!(d("https://exam.example", "wss://evil.example/agent", false).validate().is_err());
        assert!(d("https://u:p@exam.example", "wss://exam.example/agent", false).validate().is_err());
        assert!(d("https://exam.example/api", "wss://exam.example/agent", false).validate().is_err());
    }

    #[test]
    fn plaintext_only_on_loopback() {
        assert!(d("http://127.0.0.1:18180", "ws://127.0.0.1:18181/agent", true).validate().is_ok());
        assert!(d("http://10.0.0.5:8080", "ws://10.0.0.5:8081/agent", true).validate().is_err());
    }

    #[test]
    fn pins_must_be_sha256() {
        let mut deployment = d("https://exam.example", "wss://exam.example/agent", false);
        deployment.spki_sha256 = vec!["AAAA".into()];
        assert!(deployment.validate().is_err());
        deployment.spki_sha256 = vec!["47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU=".into()];
        assert!(deployment.validate().is_ok());
    }
}
