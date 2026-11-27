-- 016 Grading and results (#88).
-- answer_mark: append-only marking history for written answers. The newest version
-- per (enrollment, question) is the current mark; earlier rows show who changed what.
CREATE TABLE IF NOT EXISTS answer_mark (
  id BIGSERIAL PRIMARY KEY,
  org_id UUID NOT NULL,
  exam_id UUID NOT NULL,
  enrollment_id UUID NOT NULL,
  attempt_id UUID,
  question_index INTEGER NOT NULL CHECK (question_index >= 0),
  version INTEGER NOT NULL CHECK (version > 0),
  points NUMERIC(8, 2) NOT NULL CHECK (points >= 0),
  comment TEXT NOT NULL DEFAULT '',
  marker_id UUID NOT NULL,
  marked_at TIMESTAMPTZ NOT NULL,
  UNIQUE (enrollment_id, question_index, version)
);
CREATE INDEX IF NOT EXISTS answer_mark_exam ON answer_mark (exam_id, enrollment_id);

DROP TRIGGER IF EXISTS answer_mark_append_only ON answer_mark;
CREATE TRIGGER answer_mark_append_only
  BEFORE UPDATE OR DELETE ON answer_mark
  FOR EACH ROW EXECUTE FUNCTION audit_append_only();

ALTER TABLE answer_mark ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON answer_mark;
CREATE POLICY tenant_isolation ON answer_mark USING (org_id = app_org_id()) WITH CHECK (org_id = app_org_id());

-- result_release: one row per candidate whose result was released to them.
CREATE TABLE IF NOT EXISTS result_release (
  id BIGSERIAL PRIMARY KEY,
  org_id UUID NOT NULL,
  exam_id UUID NOT NULL,
  enrollment_id UUID NOT NULL UNIQUE,
  points NUMERIC(8, 2) NOT NULL,
  total NUMERIC(8, 2) NOT NULL,
  released_by UUID NOT NULL,
  released_at TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS result_release_exam ON result_release (exam_id);

DROP TRIGGER IF EXISTS result_release_append_only ON result_release;
CREATE TRIGGER result_release_append_only
  BEFORE UPDATE OR DELETE ON result_release
  FOR EACH ROW EXECUTE FUNCTION audit_append_only();

ALTER TABLE result_release ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON result_release;
CREATE POLICY tenant_isolation ON result_release USING (org_id = app_org_id()) WITH CHECK (org_id = app_org_id());
