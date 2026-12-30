-- @requires-db-prep
-- The indexes behind the Startup filter of the runs table and GET /api/analytics/run-times
-- (lib/analytics/startup-filter.ts, lib/analytics/run-times.ts).
--
-- 1. Runs that started, with every column their times are calculated from, so an average over a
--    range is an index-only scan per workflow, the shape 0150 and 0171 give the other counts.
-- 2. Runs that may never have started. current_node_id and completed_steps change at every step
--    and must stay out of every index, or each step's update stops being HOT; they are read from
--    the table for the few rows this index returns.
--
-- Cost: a run's start and its finalize also write these. Measured with
-- scripts/runtime/run-times-measure.ts.
--
-- On staging and prod run the prep lines of 0197_run_times.sql first: these indexes use its
-- columns. Then, still before the merge, create both, each on its own, not in a transaction:
--
--   SET statement_timeout = 0;
--   CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_workflow_executions_started
--     ON workflow_executions USING btree (workflow_id, started_at DESC)
--     INCLUDE (id, status, error_type, duration, completed_at, source_at, picked_up_at, execution_started_at, start_type, start_fallback_reason, trigger_source, triggered_by_credential_type)
--     WHERE deleted_at IS NULL AND execution_started_at IS NOT NULL;
--   CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_workflow_executions_never_started
--     ON workflow_executions USING btree (workflow_id, started_at DESC)
--     WHERE deleted_at IS NULL AND execution_started_at IS NULL AND status IN ('error', 'system_error', 'cancelled');
--
-- Both must be valid before the db-prepped label is set:
--   SELECT indexrelid::regclass::text, indisvalid FROM pg_index
--   WHERE indexrelid::regclass::text IN ('idx_workflow_executions_started', 'idx_workflow_executions_never_started');
--
-- The catalog checks below then skip the DDL and take no lock on workflow_executions, which drizzle-kit
-- would hold until its last pending file commits. Dev and PR-environment databases run the DDL here.
--
-- No meta snapshot, like 0150 and 0171: they live in raw SQL only, not in lib/db/schema.ts.
SET LOCAL lock_timeout = '3s';
--> statement-breakpoint
DO $$
BEGIN
  IF to_regclass('public.idx_workflow_executions_started') IS NULL THEN
    CREATE INDEX "idx_workflow_executions_started"
      ON "workflow_executions" USING btree ("workflow_id", "started_at" DESC)
      INCLUDE ("id", "status", "error_type", "duration", "completed_at", "source_at", "picked_up_at", "execution_started_at", "start_type", "start_fallback_reason", "trigger_source", "triggered_by_credential_type")
      WHERE "deleted_at" IS NULL AND "execution_started_at" IS NOT NULL;
  ELSIF NOT (SELECT indisvalid FROM pg_index WHERE indexrelid = to_regclass('public.idx_workflow_executions_started')) THEN
    RAISE EXCEPTION 'idx_workflow_executions_started is INVALID: DROP INDEX CONCURRENTLY it, then create it again';
  END IF;
END $$;
--> statement-breakpoint
DO $$
BEGIN
  IF to_regclass('public.idx_workflow_executions_never_started') IS NULL THEN
    CREATE INDEX "idx_workflow_executions_never_started"
      ON "workflow_executions" USING btree ("workflow_id", "started_at" DESC)
      WHERE "deleted_at" IS NULL AND "execution_started_at" IS NULL AND "status" IN ('error', 'system_error', 'cancelled');
  ELSIF NOT (SELECT indisvalid FROM pg_index WHERE indexrelid = to_regclass('public.idx_workflow_executions_never_started')) THEN
    RAISE EXCEPTION 'idx_workflow_executions_never_started is INVALID: DROP INDEX CONCURRENTLY it, then create it again';
  END IF;
END $$;
--> statement-breakpoint
SET LOCAL lock_timeout = DEFAULT;
