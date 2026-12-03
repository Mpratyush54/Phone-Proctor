-- 019 Reopen a released result (#113).
-- Reopening withdraws the candidate's release so marks can change; the result is then
-- released again. result_release therefore keeps one row per release, not per candidate:
-- the newest release with no later withdrawal is the one the candidate sees.
ALTER TABLE result_release DROP CONSTRAINT IF EXISTS result_release_enrollment_id_key;
CREATE INDEX IF NOT EXISTS result_release_enrollment ON result_release (enrollment_id, released_at);

-- result_withdrawal: one row per reopened release, with who reopened it and why.
CREATE TABLE IF NOT EXISTS result_withdrawal (
  id BIGSERIAL PRIMARY KEY,
  org_id UUID NOT NULL,
  exam_id UUID NOT NULL,
  enrollment_id UUID NOT NULL,
  released_at TIMESTAMPTZ NOT NULL,
  points NUMERIC(8, 2) NOT NULL,
  total NUMERIC(8, 2) NOT NULL,
  reason TEXT NOT NULL CHECK (length(reason) > 0),
  withdrawn_by UUID NOT NULL,
  withdrawn_at TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS result_withdrawal_exam ON result_withdrawal (exam_id, enrollment_id);

DROP TRIGGER IF EXISTS result_withdrawal_append_only ON result_withdrawal;
CREATE TRIGGER result_withdrawal_append_only
  BEFORE UPDATE OR DELETE ON result_withdrawal
  FOR EACH ROW EXECUTE FUNCTION audit_append_only();

ALTER TABLE result_withdrawal ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON result_withdrawal;
CREATE POLICY tenant_isolation ON result_withdrawal USING (org_id = app_org_id()) WITH CHECK (org_id = app_org_id());
