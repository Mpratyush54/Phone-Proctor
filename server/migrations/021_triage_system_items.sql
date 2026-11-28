-- 021 Exam-wide triage items (#118): an alarm about the whole exam, such as the AI worker going
-- silent, has no candidate session. kind 'system' rows carry a NULL session_id; every other kind
-- still names its session.
ALTER TABLE triage_item ALTER COLUMN session_id DROP NOT NULL;
ALTER TABLE triage_item DROP CONSTRAINT IF EXISTS triage_item_kind_check;
ALTER TABLE triage_item ADD CONSTRAINT triage_item_kind_check CHECK (kind IN ('alert', 'spot_check', 'system'));
ALTER TABLE triage_item DROP CONSTRAINT IF EXISTS triage_item_session_by_kind;
ALTER TABLE triage_item ADD CONSTRAINT triage_item_session_by_kind CHECK ((kind = 'system') = (session_id IS NULL));
