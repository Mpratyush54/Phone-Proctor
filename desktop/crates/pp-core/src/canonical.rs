//! Canonical JSON (sorted keys, no whitespace) and digests, as agent/wal.py and remote.wire_event.

use serde_json::Value;
use sha2::{Digest, Sha256};

/// Compact JSON with object keys sorted. `serde_json::Map` is a BTreeMap (no `preserve_order`), so
/// serialising a `Value` already sorts keys at every level.
pub fn canonical_json(value: &Value) -> String {
    serde_json::to_string(value).expect("a serde_json::Value always serialises")
}

pub fn sha256_hex(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

/// The wire hash of an event payload: SHA-256 of its canonical JSON.
pub fn payload_hash(payload: &Value) -> String {
    sha256_hex(canonical_json(payload).as_bytes())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn keys_are_sorted_at_every_level() {
        let value = json!({"b": 1, "a": {"d": [1, {"z": 0, "y": 1}], "c": null}});
        assert_eq!(canonical_json(&value), r#"{"a":{"c":null,"d":[1,{"y":1,"z":0}]},"b":1}"#);
    }

    #[test]
    fn hash_matches_python_for_ascii_payloads() {
        // hashlib.sha256(json.dumps({"event_type":"LIFECYCLE","x":1}, sort_keys=True, separators=(",",":")).encode()).hexdigest()
        let digest = payload_hash(&json!({"x": 1, "event_type": "LIFECYCLE"}));
        assert_eq!(digest, sha256_hex(br#"{"event_type":"LIFECYCLE","x":1}"#));
        assert_eq!(digest.len(), 64);
    }
}
