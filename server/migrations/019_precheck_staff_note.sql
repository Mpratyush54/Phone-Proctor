-- 019 Staff approval notes on pre-exam checks (#114).
-- The free-text note a staff member adds when approving a check is personal data about the
-- candidate. It is kept here, on the check attempt, and erased with it; the audit log only
-- records its sha256 and length.
ALTER TABLE precheck_step ADD COLUMN IF NOT EXISTS staff_note TEXT;
