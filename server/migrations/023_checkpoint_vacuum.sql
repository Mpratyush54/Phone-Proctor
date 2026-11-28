-- 023 Vacuum the checkpoint tables as fast as they are rewritten.
-- (Written as 022 on loadtest/capacity against 09ac805, before #91 added 022_control_state.)
--
-- control_checkpoint: on 09ac805 every group commit wrote the whole sealed state (MBs of
-- incompressible ciphertext) into this one row, so each batch left the previous body behind as
-- dead TOAST chunks. With the default autovacuum thresholds (20 % of a one-row table,
-- cost-limited) they were never reclaimed in time: in the ap-south-1 load test at 100 candidates
-- the table grew 4.6 GB in 5 minutes and filled the 16 GB volume in 6.5 minutes, after which every
-- write failed (docs/capacity-and-cost.md, F2). Since #91 the row holds only the manifest and the
-- liveness heartbeat, but it is still rewritten on every commit and every heartbeat: vacuum it
-- after every rewrite, unthrottled.
ALTER TABLE control_checkpoint SET (
  autovacuum_vacuum_threshold = 1,
  autovacuum_vacuum_scale_factor = 0,
  autovacuum_vacuum_cost_delay = 0,
  toast.autovacuum_vacuum_threshold = 1000,
  toast.autovacuum_vacuum_scale_factor = 0,
  toast.autovacuum_vacuum_cost_delay = 0
);

-- control_state (#91): one sealed row per map entry or array chunk, rewritten in place whenever
-- that entry changes, so hot rows (sessions, signal chunks, outbox) are updated many times a
-- minute. The default trigger (50 rows + 20 % of the table) lets dead versions pile up as the
-- table grows over an exam. Vacuum on a fixed count of dead rows, unthrottled, and leave page room
-- for HOT updates (the primary key never changes) so most rewrites stay on their page and do not
-- touch the index. Bodies over ~2 kB go to TOAST, where every rewrite leaves dead chunks.
ALTER TABLE control_state SET (
  fillfactor = 70,
  autovacuum_vacuum_threshold = 200,
  autovacuum_vacuum_scale_factor = 0,
  autovacuum_vacuum_insert_threshold = 1000,
  autovacuum_vacuum_cost_delay = 0,
  autovacuum_analyze_threshold = 500,
  autovacuum_analyze_scale_factor = 0.05,
  toast.autovacuum_vacuum_threshold = 1000,
  toast.autovacuum_vacuum_scale_factor = 0,
  toast.autovacuum_vacuum_cost_delay = 0
);
-- The database-wide autovacuum_naptime (default 1 min) still bounds how soon a pass starts: set it
-- to 5-10 s on the control plane's database server (docs/capacity-and-cost.md).
