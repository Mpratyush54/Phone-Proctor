-- 013 Tamper-evident answers and audit log (#77).
-- answer_revision: one append-only row per accepted answer save, hash-chained per attempt.
CREATE TABLE IF NOT EXISTS answer_revision (
  id BIGSERIAL PRIMARY KEY,
  org_id UUID NOT NULL,
  exam_id UUID NOT NULL,
  enrollment_id UUID NOT NULL,
  attempt_id UUID NOT NULL,
  question_index INTEGER NOT NULL CHECK (question_index >= 0),
  version INTEGER NOT NULL CHECK (version > 0),
  recorded_at TIMESTAMPTZ NOT NULL,
  value_sha256 TEXT NOT NULL CHECK (value_sha256 ~ '^[0-9a-f]{64}$'),
  prev_hash TEXT NOT NULL CHECK (prev_hash ~ '^[0-9a-f]{64}$'),
  entry_hash TEXT NOT NULL CHECK (entry_hash ~ '^[0-9a-f]{64}$'),
  UNIQUE (attempt_id, version)
);
CREATE INDEX IF NOT EXISTS answer_revision_enrollment ON answer_revision (enrollment_id, version);

DROP TRIGGER IF EXISTS answer_revision_append_only ON answer_revision;
CREATE TRIGGER answer_revision_append_only
  BEFORE UPDATE OR DELETE ON answer_revision
  FOR EACH ROW EXECUTE FUNCTION audit_append_only();

ALTER TABLE answer_revision ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON answer_revision;
CREATE POLICY tenant_isolation ON answer_revision USING (org_id = app_org_id()) WITH CHECK (org_id = app_org_id());

-- audit_action: per-organisation hash chain. Rows written before this migration keep NULLs;
-- each organisation's chain starts at its first row written afterwards.
ALTER TABLE audit_action ADD COLUMN IF NOT EXISTS chain_seq BIGINT;
ALTER TABLE audit_action ADD COLUMN IF NOT EXISTS prev_hash TEXT;
ALTER TABLE audit_action ADD COLUMN IF NOT EXISTS entry_hash TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS audit_action_chain ON audit_action (org_id, chain_seq) WHERE chain_seq IS NOT NULL;
