-- 017 Pre-exam checks (#101, docs/prechecks-contract.md).
-- One row per session, step and attempt: the state of that attempt, its evidence window
-- (server receive times) and who decided it. A redo starts a new attempt row, so earlier
-- attempts stay on record. Stills (ID card, placement) live in encrypted evidence storage;
-- only their media_asset id is kept here. Device notes are kept, never logged.
CREATE TABLE IF NOT EXISTS precheck_step (
  org_id UUID NOT NULL,
  exam_id UUID NOT NULL,
  session_id UUID NOT NULL REFERENCES session(id),
  step TEXT NOT NULL CHECK (step IN ('pair_phone', 'id_face', 'room_scan', 'desk_sweep', 'ear_check', 'placement',
    'gaze_calibration', 'voice_sample', 'beacon_sync')),
  attempt INTEGER NOT NULL CHECK (attempt BETWEEN 1 AND 3),
  state TEXT NOT NULL CHECK (state IN ('pending', 'in_progress', 'submitted', 'passed', 'needs_review', 'failed')),
  started_at TIMESTAMPTZ,
  ended_at TIMESTAMPTZ,
  still_asset_id UUID,
  reasons JSONB NOT NULL DEFAULT '[]'::jsonb,
  decided_via TEXT CHECK (decided_via IN ('server', 'worker', 'staff', 'timeout')),
  decided_by UUID,
  decided_at TIMESTAMPTZ,
  detector_version TEXT,
  message TEXT,
  notes TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (session_id, step, attempt)
);
CREATE INDEX IF NOT EXISTS precheck_step_exam ON precheck_step (exam_id, state);

ALTER TABLE precheck_step ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON precheck_step;
CREATE POLICY tenant_isolation ON precheck_step USING (org_id = app_org_id()) WITH CHECK (org_id = app_org_id());
