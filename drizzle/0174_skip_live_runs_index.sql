-- @requires-db-prep
-- drizzle-kit runs every pending file in one transaction, so a lock taken here is held until the last
-- file commits. On staging and prod an operator runs the prep statements (PR body, specs/bundle-sends-operations.md)
-- before merge; the catalog checks below then skip the DDL and take no lock on workflow_executions.
-- Dev and PR-environment databases run the DDL here.
-- Skip if running: findBlockingRun (lib/workflow/skip-if-running.ts) looks up a
-- workflow's live runs on every dispatch of a skip-flagged workflow. Partial on
-- the same literals the query uses, so a generic plan reads only live rows, not
-- the workflow's whole run history.
SET LOCAL lock_timeout = '3s';
--> statement-breakpoint
DO $$
BEGIN
  IF to_regclass('public.idx_workflow_executions_live_started') IS NULL THEN
    CREATE INDEX "idx_workflow_executions_live_started" ON "workflow_executions" USING btree ("workflow_id","started_at" DESC NULLS LAST) WHERE "workflow_executions"."status" IN ('phantom', 'pending', 'running');
  ELSIF NOT (SELECT indisvalid FROM pg_index WHERE indexrelid = to_regclass('public.idx_workflow_executions_live_started')) THEN
    RAISE EXCEPTION 'idx_workflow_executions_live_started is INVALID: DROP INDEX CONCURRENTLY it, then create it again';
  END IF;
END $$;
--> statement-breakpoint
SET LOCAL lock_timeout = DEFAULT;
