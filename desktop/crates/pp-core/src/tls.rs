//! TLS for every exam connection (API, gateway, candidate API).
//!
//! - Trust: the bundled Mozilla roots (webpki-roots) only, unless the deployment opts into the OS
//!   store. A root CA the candidate installs (to read or alter exam traffic through a proxy such as
//!   mitmproxy/Fiddler) is therefore not trusted.
//! - Pinning: with `spki_sha256` pins configured, the server's end-entity key must match one of
//!   them, in addition to a valid chain.
//! - Proxies: the HTTP client is built with `no_proxy()`, and the WebSocket connects directly, so
//!   system proxy settings (HTTP_PROXY, WinINet/PAC) never route exam traffic.
//! - Client certificate: managed laptops present the institution-issued `device.crt`/`device.key`.

use base64::Engine;
use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::pki_types::{CertificateDer, PrivateKeyDer, ServerName, UnixTime};
use rustls::{ClientConfig, DigitallySignedStruct, RootCertStore, SignatureScheme};
use sha2::{Digest, Sha256};
use std::path::Path;
use std::sync::Arc;

use crate::config::Deployment;

/// SHA-256 of the certificate's SubjectPublicKeyInfo, base64 (the `openssl ... | base64` pin form).
pub fn spki_sha256(cert_der: &[u8]) -> Option<String> {
    let (_, cert) = x509_parser::parse_x509_certificate(cert_der).ok()?;
    Some(base64::engine::general_purpose::STANDARD.encode(Sha256::digest(cert.tbs_certificate.subject_pki.raw)))
}

pub fn pin_matches(cert_der: &[u8], pins: &[String]) -> bool {
    pins.is_empty() || spki_sha256(cert_der).is_some_and(|spki| pins.iter().any(|pin| pin == &spki))
}

#[derive(Debug)]
struct PinnedVerifier {
    inner: Arc<dyn ServerCertVerifier>,
    pins: Vec<String>,
}

impl ServerCertVerifier for PinnedVerifier {
    fn verify_server_cert(
        &self,
        end_entity: &CertificateDer<'_>,
        intermediates: &[CertificateDer<'_>],
        server_name: &ServerName<'_>,
        ocsp: &[u8],
        now: UnixTime,
    ) -> Result<ServerCertVerified, rustls::Error> {
        self.inner.verify_server_cert(end_entity, intermediates, server_name, ocsp, now)?;
        if !pin_matches(end_entity.as_ref(), &self.pins) {
            return Err(rustls::Error::General("server key does not match the pinned key".into()));
        }
        Ok(ServerCertVerified::assertion())
    }
    fn verify_tls12_signature(&self, message: &[u8], cert: &CertificateDer<'_>, dss: &DigitallySignedStruct) -> Result<HandshakeSignatureValid, rustls::Error> {
        self.inner.verify_tls12_signature(message, cert, dss)
    }
    fn verify_tls13_signature(&self, message: &[u8], cert: &CertificateDer<'_>, dss: &DigitallySignedStruct) -> Result<HandshakeSignatureValid, rustls::Error> {
        self.inner.verify_tls13_signature(message, cert, dss)
    }
    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.inner.supported_verify_schemes()
    }
}

pub struct ClientIdentity {
    pub chain: Vec<CertificateDer<'static>>,
    pub key: PrivateKeyDer<'static>,
    pub pem: Vec<u8>,
}

/// Load `device.crt` + `device.key` from the deployment's certificate folder.
pub fn load_identity(dir: &Path) -> Result<ClientIdentity, String> {
    const MISSING: &str = "An institution-issued desktop certificate must be installed first.";
    let cert_pem = std::fs::read(dir.join("device.crt")).map_err(|_| MISSING.to_string())?;
    let key_pem = std::fs::read(dir.join("device.key")).map_err(|_| MISSING.to_string())?;
    let chain: Vec<CertificateDer<'static>> = rustls_pemfile::certs(&mut cert_pem.as_slice()).filter_map(Result::ok).collect();
    let key = rustls_pemfile::private_key(&mut key_pem.as_slice()).ok().flatten().ok_or_else(|| MISSING.to_string())?;
    if chain.is_empty() {
        return Err(MISSING.into());
    }
    let mut pem = cert_pem.clone();
    pem.push(b'\n');
    pem.extend_from_slice(&key_pem);
    Ok(ClientIdentity { chain, key, pem })
}

/// The process-wide rustls provider (ring). Every client is built after this, including plaintext
/// development clients, which otherwise panic ("No provider set"). Idempotent.
pub fn install_default_provider() {
    let _ = rustls::crypto::ring::default_provider().install_default();
}

pub fn client_config(deployment: &Deployment, identity: Option<&ClientIdentity>) -> Result<ClientConfig, String> {
    let provider = Arc::new(rustls::crypto::ring::default_provider());
    let mut roots = RootCertStore::empty();
    roots.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
    if deployment.trust_os_roots {
        for cert in rustls_native_certs::load_native_certs().certs {
            let _ = roots.add(cert);
        }
    }
    let inner = rustls::client::WebPkiServerVerifier::builder_with_provider(Arc::new(roots), provider.clone())
        .build()
        .map_err(|e| e.to_string())?;
    let verifier = Arc::new(PinnedVerifier { inner, pins: deployment.spki_sha256.clone() });
    let builder = ClientConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .map_err(|e| e.to_string())?
        .dangerous()
        .with_custom_certificate_verifier(verifier);
    let mut config = match identity {
        Some(identity) => builder.with_client_auth_cert(identity.chain.clone(), identity.key.clone_key()).map_err(|e| e.to_string())?,
        None => builder.with_no_client_auth(),
    };
    config.alpn_protocols = vec![b"http/1.1".to_vec()];
    Ok(config)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pins_compare_the_public_key() {
        let key = rcgen::KeyPair::generate().unwrap();
        let cert = rcgen::CertificateParams::new(vec!["exam.example".into()]).unwrap().self_signed(&key).unwrap();
        let der = cert.der().to_vec();
        let expected = base64::engine::general_purpose::STANDARD.encode(Sha256::digest(key.public_key_der()));
        assert_eq!(spki_sha256(&der).unwrap(), expected, "the pin is SHA-256 over the SubjectPublicKeyInfo");
        assert!(pin_matches(&der, &[expected.clone()]));
        assert!(!pin_matches(&der, &["47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU=".into()]));
        // Same name, another key (what a candidate's MITM proxy presents): refused.
        let other = rcgen::KeyPair::generate().unwrap();
        let forged = rcgen::CertificateParams::new(vec!["exam.example".into()]).unwrap().self_signed(&other).unwrap();
        assert!(!pin_matches(forged.der(), &[expected]));
        assert!(pin_matches(b"anything", &[]), "no pins configured: chain validation only");
        assert!(!pin_matches(b"not a certificate", &["x".into()]), "an unparseable certificate never matches a pin");
    }

    #[test]
    fn config_builds_without_os_roots() {
        let deployment = Deployment {
            api: "https://exam.example".into(),
            gateway: "wss://exam.example/agent".into(),
            development: false,
            cert_dir: None,
            spki_sha256: vec![],
            trust_os_roots: false,
            require_client_certificate: false,
        };
        let config = client_config(&deployment, None).unwrap();
        assert_eq!(config.alpn_protocols, vec![b"http/1.1".to_vec()]);
    }
}
