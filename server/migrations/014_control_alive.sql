-- 014 Last moment the control plane was known alive (application clock).
-- After a restart, exam time is credited only from this moment, not from the
-- last exam-clock check, which may be much older on an idle healthy server.
ALTER TABLE control_checkpoint ADD COLUMN IF NOT EXISTS alive_at TIMESTAMPTZ;
