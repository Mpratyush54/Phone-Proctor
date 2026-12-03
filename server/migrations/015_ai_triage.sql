-- 015 AI findings and the invigilator triage queue (#99, #102).
-- ai_finding: one row per finding report from the server-side AI worker (start, end or instant).
-- The worker only raises flags with evidence; triage_item rows record what a person decided.
CREATE TABLE IF NOT EXISTS ai_finding (
  id UUID PRIMARY KEY,
  org_id UUID NOT NULL,
  exam_id UUID NOT NULL,
  session_id UUID NOT NULL REFERENCES session(id),
  finding_key TEXT NOT NULL,
  episode_id TEXT NOT NULL,
  finding_type TEXT NOT NULL,
  phase TEXT NOT NULL CHECK (phase IN ('start', 'end', 'instant')),
  confidence DOUBLE PRECISION NOT NULL CHECK (confidence >= 0 AND confidence <= 1),
  started_at TIMESTAMPTZ NOT NULL,
  ended_at TIMESTAMPTZ,
  evidence JSONB NOT NULL DEFAULT '[]'::jsonb,
  detector TEXT NOT NULL,
  detector_version TEXT NOT NULL,
  received_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (session_id, finding_key)
);
CREATE INDEX IF NOT EXISTS ai_finding_session ON ai_finding (session_id, started_at);
CREATE INDEX IF NOT EXISTS ai_finding_exam ON ai_finding (exam_id, received_at);

CREATE TABLE IF NOT EXISTS triage_item (
  id UUID PRIMARY KEY,
  org_id UUID NOT NULL,
  exam_id UUID NOT NULL,
  session_id UUID NOT NULL REFERENCES session(id),
  kind TEXT NOT NULL CHECK (kind IN ('alert', 'spot_check')),
  severity TEXT NOT NULL CHECK (severity IN ('high', 'medium', 'low')),
  reason TEXT NOT NULL,
  finding_types JSONB NOT NULL DEFAULT '[]'::jsonb,
  episode_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
  evidence JSONB NOT NULL DEFAULT '[]'::jsonb,
  risk_at_creation DOUBLE PRECISION NOT NULL DEFAULT 0,
  status TEXT NOT NULL CHECK (status IN ('open', 'resolved')),
  escalated BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL,
  claimed_by UUID,
  claim_until TIMESTAMPTZ,
  resolved_by UUID,
  resolved_at TIMESTAMPTZ,
  action TEXT,
  note TEXT
);
CREATE INDEX IF NOT EXISTS triage_item_exam_open ON triage_item (exam_id, status, severity, created_at);
CREATE INDEX IF NOT EXISTS triage_item_session ON triage_item (session_id, created_at);

ALTER TABLE ai_finding ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON ai_finding;
CREATE POLICY tenant_isolation ON ai_finding USING (org_id = app_org_id()) WITH CHECK (org_id = app_org_id());

ALTER TABLE triage_item ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON triage_item;
CREATE POLICY tenant_isolation ON triage_item USING (org_id = app_org_id()) WITH CHECK (org_id = app_org_id());
