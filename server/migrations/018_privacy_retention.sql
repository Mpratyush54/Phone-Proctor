-- 018 Privacy, consent and retention (#104).
-- retention_policy: one row per organisation (the data fiduciary's choice, within platform bounds).
CREATE TABLE IF NOT EXISTS retention_policy (
  org_id UUID PRIMARY KEY,
  body JSONB NOT NULL,
  updated_by UUID,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE retention_policy ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON retention_policy;
CREATE POLICY tenant_isolation ON retention_policy USING (org_id = app_org_id()) WITH CHECK (org_id = app_org_id());

-- consent_record (003) gains tenant and session columns; rows are append-only like the audit log.
ALTER TABLE consent_record ADD COLUMN IF NOT EXISTS org_id UUID;
ALTER TABLE consent_record ADD COLUMN IF NOT EXISTS session_id UUID;
CREATE INDEX IF NOT EXISTS consent_record_enrollment ON consent_record (enrollment_id, created_at);
DROP TRIGGER IF EXISTS consent_record_append_only ON consent_record;
CREATE TRIGGER consent_record_append_only
  BEFORE UPDATE OR DELETE ON consent_record
  FOR EACH ROW EXECUTE FUNCTION audit_append_only();

-- AI findings are reports, never edited: only the retention job (app.retention_job = '1') may delete them.
DROP TRIGGER IF EXISTS ai_finding_append_only ON ai_finding;
CREATE TRIGGER ai_finding_append_only
  BEFORE UPDATE OR DELETE ON ai_finding
  FOR EACH ROW EXECUTE FUNCTION audit_append_only();

-- Keyset paging of the access log per organisation, and age-based pruning.
CREATE INDEX IF NOT EXISTS audit_action_org_id ON audit_action (org_id, id);
CREATE INDEX IF NOT EXISTS audit_action_org_created ON audit_action (org_id, created_at);
