-- 022 Incremental control-plane checkpoint (#91). One sealed row per map entry, per chunk of an
-- array and per other top-level field of the in-memory state; a write rewrites only the rows it
-- changed. control_checkpoint keeps the sealed manifest (format, array bounds, insertion counter),
-- the commit stamp (updated_at) and the liveness heartbeat (alive_at). Rows and manifest commit in
-- the same transaction. Ciphertext is authenticated by the application (checkpoint key purpose).
CREATE TABLE IF NOT EXISTS control_state (
  collection TEXT NOT NULL,
  key TEXT NOT NULL,
  -- Insertion order of a map entry, or the chunk number of an array.
  seq BIGINT NOT NULL,
  body TEXT NOT NULL,
  PRIMARY KEY (collection, key)
);
