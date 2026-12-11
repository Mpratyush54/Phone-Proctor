//! The local journal (port of agent/wal.py plus the supervisor tables of agent/supervisor.py).
//!
//! SQLite, `synchronous=FULL`: an event is durable before it is sent. Ordered by `seq_no`;
//! the server acknowledges a contiguous prefix (`ack_through`). Events the server refused for good
//! (EVENT_CONFLICT / HASH_MISMATCH) are kept, marked `rejected`.
//!
//! Tamper evidence: every event row, every meta value, the supervisor snapshot and each command
//! receipt carry an HMAC-SHA256 under a 32-byte key kept in the OS keystore (never on disk). A
//! candidate who edits or deletes rows in the SQLite file cannot forge the MACs. [`Journal::open`]
//! verifies everything and returns the findings; the app journals them as a `JOURNAL_TAMPERED`
//! event so the server sees it. Rows that fail verification are quarantined (never sent as if
//! genuine). The server stays the authority: the journal is evidence, not a decision.

use hmac::{Hmac, Mac};
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};
use sha2::Sha256;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use crate::canonical::{canonical_json, payload_hash};
use crate::clock;

pub const SCHEMA_VERSION: i64 = 1;
pub const EVENT_QUOTA_BYTES: i64 = 512 * 1024 * 1024;
const PROTECTED: [&str; 4] = ["VIOLATION", "COMMAND_RESULT", "RECEIPT", "NACK"];

#[derive(Debug, thiserror::Error)]
pub enum JournalError {
    #[error("journal database error: {0}")]
    Db(#[from] rusqlite::Error),
    #[error("event journal quota exceeded")]
    Quota,
    #[error("{0}")]
    Binding(String),
}

pub type Result<T> = std::result::Result<T, JournalError>;

#[derive(Debug, Clone, PartialEq)]
pub struct Row {
    pub seq_no: i64,
    pub batch_id: String,
    pub event_type: String,
    pub payload: Value,
    pub payload_hash: String,
    pub priority: String,
}

impl Row {
    /// The gateway `event` envelope (remote.wire_event).
    pub fn wire(&self) -> Value {
        json!({"v": 1, "type": "event", "seq_no": self.seq_no, "batch_id": self.batch_id,
               "payload_hash": self.payload_hash, "payload": self.payload})
    }
}

/// What the previous run of the app left behind (abnormal-exit detection).
#[derive(Debug, Clone, PartialEq)]
pub struct PreviousRun {
    pub pid: i64,
    pub started_at: f64,
    pub clean: bool,
}

pub struct Journal {
    conn: Mutex<Connection>,
    key: [u8; 32],
    path: PathBuf,
}

type HmacSha256 = Hmac<Sha256>;

impl Journal {
    /// Open (or create) the journal and verify it. Returns the journal and the tamper findings.
    pub fn open(path: &Path, key: [u8; 32]) -> Result<(Journal, Vec<String>)> {
        if let Some(parent) = path.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        let conn = Connection::open(path)?;
        conn.pragma_update(None, "journal_mode", "WAL")?;
        conn.pragma_update(None, "synchronous", "FULL")?;
        conn.execute_batch(
            "CREATE TABLE IF NOT EXISTS wal_event (
                seq_no INTEGER PRIMARY KEY, batch_id TEXT NOT NULL, schema_version INTEGER NOT NULL,
                event_type TEXT NOT NULL, payload_json TEXT NOT NULL, payload_hash TEXT NOT NULL,
                status TEXT NOT NULL CHECK (status IN ('pending','acked','rejected')),
                priority TEXT NOT NULL, bytes INTEGER NOT NULL, created_at REAL NOT NULL, mac TEXT NOT NULL);
             CREATE TABLE IF NOT EXISTS wal_meta (k TEXT PRIMARY KEY, v TEXT NOT NULL, mac TEXT NOT NULL);
             CREATE TABLE IF NOT EXISTS wal_rejection (seq_no INTEGER PRIMARY KEY, reason TEXT NOT NULL, rejected_at REAL NOT NULL);
             CREATE TABLE IF NOT EXISTS supervisor_receipt (idempotency_key TEXT PRIMARY KEY, command TEXT NOT NULL, result TEXT, mac TEXT NOT NULL);",
        )?;
        let journal = Journal { conn: Mutex::new(conn), key, path: path.to_path_buf() };
        let mut findings = Vec::new();
        {
            let conn = journal.conn.lock().unwrap();
            for (k, v) in [("next_seq", "1"), ("acked_through", "0")] {
                let exists: Option<String> = conn.query_row("SELECT v FROM wal_meta WHERE k=?", [k], |r| r.get(0)).optional()?;
                if exists.is_none() {
                    let count: i64 = conn.query_row("SELECT count(*) FROM wal_event", [], |r| r.get(0))?;
                    if count > 0 {
                        findings.push(format!("meta {k} missing"));
                    }
                    conn.execute("INSERT INTO wal_meta(k,v,mac) VALUES(?,?,?)", params![k, v, journal.mac(&["meta", k, v])])?;
                }
            }
        }
        findings.extend(journal.verify()?);
        Ok((journal, findings))
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    fn mac(&self, parts: &[&str]) -> String {
        let mut mac = HmacSha256::new_from_slice(&self.key).expect("HMAC accepts any key length");
        for part in parts {
            mac.update(&(part.len() as u64).to_be_bytes());
            mac.update(part.as_bytes());
        }
        hex::encode(mac.finalize().into_bytes())
    }

    fn event_mac(&self, seq: i64, batch: &str, etype: &str, hash: &str, created_at: f64) -> String {
        self.mac(&["event", &seq.to_string(), batch, etype, hash, &format!("{created_at:.6}")])
    }

    /// Check every MAC, the payload hashes and that the journal has no holes. Rows that fail are
    /// quarantined (status `rejected`, reason `local_tamper`). Never panics on a bad file.
    pub fn verify(&self) -> Result<Vec<String>> {
        let conn = self.conn.lock().unwrap();
        let mut findings = Vec::new();
        let mut meta: std::collections::HashMap<String, String> = Default::default();
        {
            let mut stmt = conn.prepare("SELECT k, v, mac FROM wal_meta")?;
            let rows = stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?)))?;
            for row in rows {
                let (k, v, mac) = row?;
                if self.mac(&["meta", &k, &v]) != mac {
                    findings.push(format!("meta {k} edited"));
                } else {
                    meta.insert(k, v);
                }
            }
        }
        let next_seq: i64 = meta.get("next_seq").and_then(|v| v.parse().ok()).unwrap_or(1);
        let acked: i64 = meta.get("acked_through").and_then(|v| v.parse().ok()).unwrap_or(0);
        let mut bad = Vec::new();
        let mut present = std::collections::BTreeSet::new();
        {
            let mut stmt = conn.prepare("SELECT seq_no, batch_id, event_type, payload_json, payload_hash, created_at, mac, status FROM wal_event")?;
            let rows = stmt.query_map([], |r| {
                Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?, r.get::<_, String>(3)?,
                    r.get::<_, String>(4)?, r.get::<_, f64>(5)?, r.get::<_, String>(6)?, r.get::<_, String>(7)?))
            })?;
            for row in rows {
                let (seq, batch, etype, payload, hash, created, mac, status) = row?;
                present.insert(seq);
                let payload_ok = serde_json::from_str::<Value>(&payload).map(|p| payload_hash(&p) == hash).unwrap_or(false);
                if self.event_mac(seq, &batch, &etype, &hash, created) != mac || !payload_ok {
                    if status != "rejected" {
                        bad.push(seq);
                    }
                    findings.push(format!("event {seq} edited"));
                }
                if seq >= next_seq {
                    findings.push(format!("event {seq} beyond next_seq"));
                }
            }
        }
        // Pending events after the acknowledged prefix must all still be there.
        let missing = (acked + 1..next_seq).filter(|seq| !present.contains(seq)).count();
        if missing > 0 {
            findings.push(format!("{missing} unacknowledged events deleted"));
        }
        {
            let mut stmt = conn.prepare("SELECT idempotency_key, command, result, mac FROM supervisor_receipt")?;
            let rows = stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, Option<String>>(2)?, r.get::<_, String>(3)?)))?;
            for row in rows {
                let (key, command, result, mac) = row?;
                if self.mac(&["receipt", &key, &command, result.as_deref().unwrap_or("")]) != mac {
                    findings.push("command receipt edited".into());
                }
            }
        }
        for seq in bad {
            conn.execute("UPDATE wal_event SET status='rejected' WHERE seq_no=?", [seq])?;
            conn.execute("INSERT OR REPLACE INTO wal_rejection(seq_no, reason, rejected_at) VALUES (?, 'local_tamper', ?)", params![seq, clock::now_s()])?;
        }
        findings.sort();
        findings.dedup();
        Ok(findings)
    }

    fn meta_get_locked(&self, conn: &Connection, k: &str) -> Result<Option<String>> {
        let row: Option<(String, String)> = conn.query_row("SELECT v, mac FROM wal_meta WHERE k=?", [k], |r| Ok((r.get(0)?, r.get(1)?))).optional()?;
        Ok(row.filter(|(v, mac)| self.mac(&["meta", k, v]) == *mac).map(|(v, _)| v))
    }

    fn meta_set_locked(&self, conn: &Connection, k: &str, v: &str) -> Result<()> {
        conn.execute(
            "INSERT INTO wal_meta(k,v,mac) VALUES(?,?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v, mac=excluded.mac",
            params![k, v, self.mac(&["meta", k, v])],
        )?;
        Ok(())
    }

    /// A verified meta value (None if absent or edited).
    pub fn meta_get(&self, k: &str) -> Result<Option<String>> {
        let conn = self.conn.lock().unwrap();
        self.meta_get_locked(&conn, k)
    }

    pub fn meta_set(&self, k: &str, v: &str) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        self.meta_set_locked(&conn, k, v)
    }

    fn int_meta(&self, conn: &Connection, k: &str, default: i64) -> Result<i64> {
        Ok(self.meta_get_locked(conn, k)?.and_then(|v| v.parse().ok()).unwrap_or(default))
    }

    /// Append one event; durable when this returns. `event_type` is upper-cased and set in the payload.
    pub fn append(&self, event_type: &str, mut payload: Value, priority: &str) -> Result<i64> {
        let etype = event_type.to_uppercase();
        if let Some(map) = payload.as_object_mut() {
            map.entry("event_type").or_insert(json!(etype));
        } else {
            payload = json!({"event_type": etype, "value": payload});
        }
        let blob = canonical_json(&payload);
        let hash = payload_hash(&payload);
        let size = blob.len() as i64;
        let priority = if PROTECTED.contains(&etype.as_str()) { "high" } else { priority };
        let conn = self.conn.lock().unwrap();
        let used: i64 = conn.query_row("SELECT COALESCE(SUM(bytes),0) FROM wal_event WHERE status != 'acked'", [], |r| r.get(0))?;
        if used + size > EVENT_QUOTA_BYTES && !PROTECTED.contains(&etype.as_str()) {
            return Err(JournalError::Quota);
        }
        let next: i64 = {
            let from_meta = self.int_meta(&conn, "next_seq", 1)?;
            let max: i64 = conn.query_row("SELECT COALESCE(MAX(seq_no),0) FROM wal_event", [], |r| r.get(0))?;
            from_meta.max(max + 1)
        };
        let batch = uuid::Uuid::new_v4().to_string();
        let created = clock::now_s();
        let tx = conn.unchecked_transaction()?;
        tx.execute(
            "INSERT INTO wal_event (seq_no, batch_id, schema_version, event_type, payload_json, payload_hash, status, priority, bytes, created_at, mac)
             VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?)",
            params![next, batch, SCHEMA_VERSION, etype, blob, hash, priority, size, created, self.event_mac(next, &batch, &etype, &hash, created)],
        )?;
        self.meta_set_locked(&tx, "next_seq", &(next + 1).to_string())?;
        tx.commit()?;
        Ok(next)
    }

    pub fn pending(&self, limit: usize) -> Result<Vec<Row>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare("SELECT seq_no, batch_id, event_type, payload_json, payload_hash, priority FROM wal_event WHERE status='pending' ORDER BY seq_no ASC LIMIT ?")?;
        let rows = stmt.query_map([limit as i64], |r| {
            Ok(Row {
                seq_no: r.get(0)?,
                batch_id: r.get(1)?,
                event_type: r.get(2)?,
                payload: serde_json::from_str(&r.get::<_, String>(3)?).unwrap_or(Value::Null),
                payload_hash: r.get(4)?,
                priority: r.get(5)?,
            })
        })?;
        Ok(rows.collect::<std::result::Result<_, _>>()?)
    }

    /// Cumulative contiguous ACK: marks 1..=seq acked only when every number in the window exists.
    pub fn ack_through(&self, seq: i64) -> Result<i64> {
        let conn = self.conn.lock().unwrap();
        let current = self.int_meta(&conn, "acked_through", 0)?;
        if seq <= current {
            return Ok(current);
        }
        let count: i64 = conn.query_row("SELECT count(*) FROM wal_event WHERE seq_no > ? AND seq_no <= ?", params![current, seq], |r| r.get(0))?;
        if count != seq - current {
            return Ok(current);
        }
        let tx = conn.unchecked_transaction()?;
        tx.execute("UPDATE wal_event SET status='acked' WHERE seq_no > ? AND seq_no <= ? AND status='pending'", params![current, seq])?;
        self.meta_set_locked(&tx, "acked_through", &seq.to_string())?;
        tx.commit()?;
        Ok(seq)
    }

    pub fn highest_seq(&self) -> Result<i64> {
        let conn = self.conn.lock().unwrap();
        Ok(self.int_meta(&conn, "next_seq", 1)? - 1)
    }

    pub fn acked_through(&self) -> Result<i64> {
        let conn = self.conn.lock().unwrap();
        self.int_meta(&conn, "acked_through", 0)
    }

    /// Quarantine a pending event the server refused for good.
    pub fn reject(&self, seq: i64, reason: &str) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        if conn.execute("UPDATE wal_event SET status='rejected' WHERE seq_no=? AND status='pending'", [seq])? > 0 {
            let reason: String = reason.chars().take(200).collect();
            conn.execute("INSERT OR REPLACE INTO wal_rejection(seq_no, reason, rejected_at) VALUES (?, ?, ?)", params![seq, reason, clock::now_s()])?;
        }
        Ok(())
    }

    pub fn rejected(&self) -> Result<Vec<(i64, String)>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare("SELECT e.seq_no, COALESCE(r.reason,'') FROM wal_event e LEFT JOIN wal_rejection r ON r.seq_no=e.seq_no WHERE e.status='rejected' ORDER BY e.seq_no")?;
        let rows = stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?;
        Ok(rows.collect::<std::result::Result<_, _>>()?)
    }

    pub fn compact(&self) -> Result<usize> {
        let conn = self.conn.lock().unwrap();
        Ok(conn.execute("DELETE FROM wal_event WHERE status='acked'", [])?)
    }

    /// Bind the journal to one server session (remote.load_credentials): a journal never replays
    /// into another enrollment.
    pub fn bind_session(&self, session_id: &str) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        match self.meta_get_locked(&conn, "remote_session_id")? {
            Some(bound) if bound != session_id => Err(JournalError::Binding("The local event journal belongs to another session".into())),
            Some(_) => Ok(()),
            None => {
                let count: i64 = conn.query_row("SELECT count(*) FROM wal_event", [], |r| r.get(0))?;
                if count > 0 {
                    return Err(JournalError::Binding("An unbound journal cannot be replayed into this enrollment".into()));
                }
                self.meta_set_locked(&conn, "remote_session_id", session_id)
            }
        }
    }

    // --- supervisor persistence ---------------------------------------------------------------

    pub fn load_snapshot(&self) -> Result<Option<Value>> {
        Ok(self.meta_get("supervisor_snapshot")?.and_then(|s| serde_json::from_str(&s).ok()))
    }

    pub fn save_snapshot(&self, snapshot: &Value) -> Result<()> {
        self.meta_set("supervisor_snapshot", &canonical_json(snapshot))
    }

    /// `Some((command, result))` for a key seen before. `result` None: the outcome was lost in a crash.
    pub fn receipt(&self, key: &str) -> Result<Option<(Value, Option<Value>)>> {
        let conn = self.conn.lock().unwrap();
        let row: Option<(String, Option<String>, String)> = conn
            .query_row("SELECT command, result, mac FROM supervisor_receipt WHERE idempotency_key=?", [key], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
            .optional()?;
        Ok(row.and_then(|(command, result, mac)| {
            if self.mac(&["receipt", key, &command, result.as_deref().unwrap_or("")]) != mac {
                return None;
            }
            let command = serde_json::from_str(&command).ok()?;
            Some((command, result.and_then(|r| serde_json::from_str(&r).ok())))
        }))
    }

    pub fn receipt_begin(&self, key: &str, command: &Value) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        let command = canonical_json(command);
        conn.execute(
            "INSERT OR REPLACE INTO supervisor_receipt(idempotency_key, command, result, mac) VALUES (?, ?, NULL, ?)",
            params![key, command, self.mac(&["receipt", key, &command, ""])],
        )?;
        Ok(())
    }

    /// Store the outcome and the supervisor snapshot in one transaction.
    pub fn receipt_finish(&self, key: &str, result: &Value, snapshot: &Value) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        let command: String = conn.query_row("SELECT command FROM supervisor_receipt WHERE idempotency_key=?", [key], |r| r.get(0))?;
        let result = canonical_json(result);
        let tx = conn.unchecked_transaction()?;
        tx.execute(
            "UPDATE supervisor_receipt SET result=?, mac=? WHERE idempotency_key=?",
            params![result, self.mac(&["receipt", key, &command, &result]), key],
        )?;
        self.meta_set_locked(&tx, "supervisor_snapshot", &canonical_json(snapshot))?;
        tx.commit()?;
        Ok(())
    }

    // --- run marker (abnormal exits) -----------------------------------------------------------

    /// Record that this process is running. Returns what the previous run left (None: first run).
    pub fn mark_running(&self, pid: u32) -> Result<Option<PreviousRun>> {
        let previous = self.meta_get("run_state")?.and_then(|s| serde_json::from_str::<Value>(&s).ok()).map(|v| PreviousRun {
            pid: v["pid"].as_i64().unwrap_or(0),
            started_at: v["started_at"].as_f64().unwrap_or(0.0),
            clean: v["clean"].as_bool().unwrap_or(false),
        });
        self.meta_set("run_state", &canonical_json(&json!({"pid": pid, "started_at": clock::now_s(), "clean": false})))?;
        Ok(previous)
    }

    pub fn mark_clean_exit(&self) -> Result<()> {
        let mut state = self.meta_get("run_state")?.and_then(|s| serde_json::from_str::<Value>(&s).ok()).unwrap_or_else(|| json!({}));
        state["clean"] = json!(true);
        state["ended_at"] = json!(clock::now_s());
        self.meta_set("run_state", &canonical_json(&state))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn open(dir: &tempfile::TempDir) -> (Journal, Vec<String>) {
        Journal::open(&dir.path().join("j.sqlite"), [7u8; 32]).unwrap()
    }

    #[test]
    fn append_ack_and_replay_in_order() {
        let dir = tempfile::tempdir().unwrap();
        let (journal, findings) = open(&dir);
        assert!(findings.is_empty());
        for i in 0..5 {
            assert_eq!(journal.append("lifecycle", json!({"i": i}), "high").unwrap(), i + 1);
        }
        let pending = journal.pending(20).unwrap();
        assert_eq!(pending.iter().map(|r| r.seq_no).collect::<Vec<_>>(), vec![1, 2, 3, 4, 5]);
        assert_eq!(pending[0].payload["event_type"], "LIFECYCLE");
        assert_eq!(pending[0].payload_hash, payload_hash(&pending[0].payload));
        assert_eq!(journal.ack_through(3).unwrap(), 3);
        assert_eq!(journal.ack_through(2).unwrap(), 3, "acks never go backwards");
        assert_eq!(journal.ack_through(9).unwrap(), 3, "an ack past the journal is ignored");
        assert_eq!(journal.pending(20).unwrap().len(), 2);
        assert_eq!(journal.highest_seq().unwrap(), 5);
        drop(journal);
        let (journal, findings) = open(&dir);
        assert!(findings.is_empty(), "{findings:?}");
        assert_eq!(journal.acked_through().unwrap(), 3);
        assert_eq!(journal.append("x", json!({}), "normal").unwrap(), 6, "sequence continues after restart");
    }

    #[test]
    fn rejected_events_are_kept_and_not_resent() {
        let dir = tempfile::tempdir().unwrap();
        let (journal, _) = open(&dir);
        journal.append("a", json!({}), "normal").unwrap();
        journal.append("b", json!({}), "normal").unwrap();
        journal.reject(1, "EVENT_CONFLICT").unwrap();
        assert_eq!(journal.pending(10).unwrap()[0].seq_no, 2);
        assert_eq!(journal.rejected().unwrap(), vec![(1, "EVENT_CONFLICT".to_string())]);
    }

    #[test]
    fn local_edits_are_detected_and_quarantined() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("j.sqlite");
        {
            let (journal, _) = Journal::open(&path, [1u8; 32]).unwrap();
            journal.append("integrity_hint", json!({"hints": {"remote_session": true}}), "normal").unwrap();
            journal.append("lifecycle", json!({"state": "IN_EXAM"}), "high").unwrap();
            journal.append("lifecycle", json!({"state": "PAUSED"}), "high").unwrap();
        }
        // The candidate edits a hint, deletes an event and rewinds the ack cursor with sqlite3.
        let conn = Connection::open(&path).unwrap();
        conn.execute("UPDATE wal_event SET payload_json='{\"event_type\":\"INTEGRITY_HINT\",\"hints\":{\"remote_session\":false}}' WHERE seq_no=1", []).unwrap();
        conn.execute("DELETE FROM wal_event WHERE seq_no=3", []).unwrap();
        conn.execute("UPDATE wal_meta SET v='2' WHERE k='acked_through'", []).unwrap();
        drop(conn);
        let (journal, findings) = Journal::open(&path, [1u8; 32]).unwrap();
        assert!(findings.contains(&"event 1 edited".to_string()), "{findings:?}");
        assert!(findings.contains(&"meta acked_through edited".to_string()), "{findings:?}");
        assert!(findings.iter().any(|f| f.contains("deleted")), "{findings:?}");
        let pending: Vec<i64> = journal.pending(10).unwrap().iter().map(|r| r.seq_no).collect();
        assert_eq!(pending, vec![2], "the edited event is quarantined, never sent as genuine");
        // A wrong key (another laptop, or a copied file) sees every row as forged.
        drop(journal);
        let (_, findings) = Journal::open(&path, [2u8; 32]).unwrap();
        assert!(findings.iter().any(|f| f.starts_with("meta")));
    }

    #[test]
    fn session_binding_and_receipts() {
        let dir = tempfile::tempdir().unwrap();
        let (journal, _) = open(&dir);
        journal.bind_session("s1").unwrap();
        journal.bind_session("s1").unwrap();
        assert!(journal.bind_session("s2").is_err());
        let command = json!({"type": "EXAM_START", "body": {}});
        journal.receipt_begin("k1", &command).unwrap();
        assert_eq!(journal.receipt("k1").unwrap(), Some((command.clone(), None)));
        journal.receipt_finish("k1", &json!({"ok": true}), &json!({"desired_lifecycle_state": "IN_EXAM"})).unwrap();
        assert_eq!(journal.receipt("k1").unwrap().unwrap().1, Some(json!({"ok": true})));
        assert_eq!(journal.load_snapshot().unwrap().unwrap()["desired_lifecycle_state"], "IN_EXAM");
    }

    #[test]
    fn abnormal_exit_is_remembered() {
        let dir = tempfile::tempdir().unwrap();
        let (journal, _) = open(&dir);
        assert_eq!(journal.mark_running(10).unwrap(), None);
        // Killed: no clean mark.
        let previous = journal.mark_running(11).unwrap().unwrap();
        assert!(!previous.clean);
        assert_eq!(previous.pid, 10);
        journal.mark_clean_exit().unwrap();
        assert!(journal.mark_running(12).unwrap().unwrap().clean);
    }
}
