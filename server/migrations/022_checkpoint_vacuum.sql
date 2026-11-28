-- 022 Vacuum the checkpoint row as fast as it is rewritten.
-- Every group commit writes the whole sealed state (MBs of incompressible ciphertext) into this
-- one row, so each batch leaves the previous body behind as dead TOAST chunks. With the default
-- autovacuum thresholds (20 % of a one-row table, cost-limited) they were never reclaimed in time:
-- in the ap-south-1 load test at 100 candidates the table grew 4.6 GB in 5 minutes and filled the
-- 16 GB volume in 6.5 minutes, after which every write failed (docs/capacity-and-cost.md, F2).
-- Vacuum after every rewrite, unthrottled; with these settings the table stayed at 0.2-0.3 GB.
-- The database-wide autovacuum_naptime (default 1 min) still bounds how soon a pass starts:
-- set it to 5-10 s on the control plane's database server.
ALTER TABLE control_checkpoint SET (
  autovacuum_vacuum_threshold = 1,
  autovacuum_vacuum_scale_factor = 0,
  autovacuum_vacuum_cost_delay = 0,
  toast.autovacuum_vacuum_threshold = 1000,
  toast.autovacuum_vacuum_scale_factor = 0,
  toast.autovacuum_vacuum_cost_delay = 0
);
