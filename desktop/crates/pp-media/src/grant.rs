//! The publish-only media grant from `POST /api/v1/desktop/{session}/media/token` (server/src/media.ts).

use serde_json::Value;

/// A laptop track source, named as LiveKit and the server name it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub enum Source {
    Camera,
    Screen,
    Microphone,
}

impl Source {
    pub const ALL: [Source; 3] = [Source::Camera, Source::Screen, Source::Microphone];

    /// The LiveKit track source name (`sources` in the grant).
    pub fn track(self) -> &'static str {
        match self {
            Source::Camera => "camera",
            Source::Screen => "screen_share",
            Source::Microphone => "microphone",
        }
    }

    /// The journal capability name for the same sensor (`allowed_capabilities`, OBSERVATION_UNAVAILABLE).
    pub fn capability(self) -> &'static str {
        match self {
            Source::Camera => "camera",
            Source::Screen => "screen",
            Source::Microphone => "microphone",
        }
    }

    pub fn from_track(name: &str) -> Option<Source> {
        Source::ALL.into_iter().find(|s| s.track() == name)
    }

    pub fn from_capability(name: &str) -> Option<Source> {
        Source::ALL.into_iter().find(|s| s.capability() == name)
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct Grant {
    pub url: String,
    pub token: String,
    pub sources: Vec<Source>,
}

#[derive(Debug, Clone, PartialEq, thiserror::Error)]
pub enum GrantError {
    #[error("media token response is malformed")]
    Malformed,
    #[error("live media requires a wss:// media server")]
    Insecure,
}

/// Read and check a grant. `development` allows plaintext `ws://` (loopback test deployments);
/// otherwise the media server must be `wss://`.
pub fn parse_grant(body: &Value, development: bool) -> Result<Grant, GrantError> {
    let url = body["url"].as_str().ok_or(GrantError::Malformed)?;
    let token = body["token"].as_str().filter(|t| !t.is_empty() && t.len() <= 8192).ok_or(GrantError::Malformed)?;
    let sources = body["sources"].as_array().ok_or(GrantError::Malformed)?;
    let parsed = url::Url::parse(url).map_err(|_| GrantError::Malformed)?;
    match parsed.scheme() {
        "wss" => {}
        "ws" if development => {}
        "ws" => return Err(GrantError::Insecure),
        _ => return Err(GrantError::Malformed),
    }
    if parsed.host_str().is_none() || !parsed.username().is_empty() || parsed.password().is_some() {
        return Err(GrantError::Malformed);
    }
    let mut out: Vec<Source> = sources.iter().filter_map(|s| s.as_str().and_then(Source::from_track)).collect();
    out.sort();
    out.dedup();
    Ok(Grant { url: url.to_owned(), token: token.to_owned(), sources: out })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn grants_are_checked() {
        let ok = parse_grant(&json!({"url": "wss://media.example", "token": "t", "sources": ["camera", "screen_share", "phone_magic", "camera"], "room": "r"}), false).unwrap();
        assert_eq!(ok.sources, vec![Source::Camera, Source::Screen]);
        assert_eq!(parse_grant(&json!({"url": "ws://127.0.0.1:7880", "token": "t", "sources": []}), false), Err(GrantError::Insecure));
        assert!(parse_grant(&json!({"url": "ws://127.0.0.1:7880", "token": "t", "sources": []}), true).is_ok());
        assert_eq!(parse_grant(&json!({"url": "https://media.example", "token": "t", "sources": []}), true), Err(GrantError::Malformed));
        assert_eq!(parse_grant(&json!({"url": "wss://media.example", "token": "", "sources": []}), false), Err(GrantError::Malformed));
        assert_eq!(parse_grant(&json!({"url": "wss://u:p@media.example", "token": "t", "sources": []}), false), Err(GrantError::Malformed));
        assert_eq!(parse_grant(&json!({"url": "wss://media.example", "token": "t"}), false), Err(GrantError::Malformed));
    }

    #[test]
    fn names_match_the_server_and_the_journal() {
        assert_eq!(Source::from_track("screen_share"), Some(Source::Screen));
        assert_eq!(Source::Screen.capability(), "screen");
        assert_eq!(Source::from_capability("microphone"), Some(Source::Microphone));
        assert_eq!(Source::from_track("screen"), None);
    }
}
