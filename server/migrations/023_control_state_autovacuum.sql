-- 023 Autovacuum for the incremental checkpoint (#131). Every write batch rewrites a few
-- control_state rows (the tail chunk of each growing log, the entities it touched) and the single
-- control_checkpoint row (manifest, commit stamp), and the liveness heartbeat updates that row
-- every few seconds. The default thresholds (20 % of the table dead before a vacuum) let a busy exam
-- bloat both tables with dead row versions and their TOAST chunks. Vacuum after a fixed number of
-- dead rows instead, and leave room on each page so most rewrites stay heap-only (HOT) updates.
-- (Number picked against migrations 001-022; renumber at merge if another branch took 023.)
ALTER TABLE control_state SET (
  autovacuum_vacuum_scale_factor = 0,
  autovacuum_vacuum_threshold = 2000,
  autovacuum_analyze_scale_factor = 0.05,
  autovacuum_vacuum_cost_delay = 0,
  toast.autovacuum_vacuum_scale_factor = 0,
  toast.autovacuum_vacuum_threshold = 2000,
  fillfactor = 70
);
ALTER TABLE control_checkpoint SET (
  autovacuum_vacuum_scale_factor = 0,
  autovacuum_vacuum_threshold = 200,
  autovacuum_vacuum_cost_delay = 0,
  toast.autovacuum_vacuum_scale_factor = 0,
  toast.autovacuum_vacuum_threshold = 200,
  fillfactor = 50
);
