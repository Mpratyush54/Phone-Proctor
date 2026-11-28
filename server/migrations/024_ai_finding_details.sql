-- 024 Finding details on ai_finding (#142 F3). Each accepted report's details (first_at, away_s,
-- how, reason, ...) are written with its row, in the same write job as the report, so the candidate
-- export reads them from the database rather than from the capped in-memory episodes. The column
-- is part of the row, so erasure and retention, which delete ai_finding rows by session, remove it.
-- Rows written before this migration keep NULL.
ALTER TABLE ai_finding ADD COLUMN IF NOT EXISTS details JSONB;
