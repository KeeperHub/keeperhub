-- @requires-db-prep
-- drizzle-kit runs every pending file in one transaction, so a lock taken here is held until the last
-- file commits. On staging and prod an operator runs the prep statements (PR body, specs/bundle-sends-operations.md)
-- before merge; the catalog checks below then skip the DDL and take no lock on workflow_executions.
-- Dev and PR-environment databases run the DDL here.
-- Skip if running: findSkippedKey (lib/workflow/skip-if-running.ts) looks up a
-- workflow's Skipped rows from the last two minutes on every dispatch made
-- while a run is live. Partial on the same literals the query uses, so only
-- skipped-behind rows are indexed.
SET LOCAL lock_timeout = '3s';
--> statement-breakpoint
DO $$
BEGIN
  IF to_regclass('public.idx_workflow_executions_skipped_behind') IS NULL THEN
    CREATE INDEX "idx_workflow_executions_skipped_behind" ON "workflow_executions" USING btree ("workflow_id","completed_at") WHERE "workflow_executions"."status" = 'skipped' AND "workflow_executions"."dispatch_key" LIKE 'skipped-behind:%';
  ELSIF NOT (SELECT indisvalid FROM pg_index WHERE indexrelid = to_regclass('public.idx_workflow_executions_skipped_behind')) THEN
    RAISE EXCEPTION 'idx_workflow_executions_skipped_behind is INVALID: DROP INDEX CONCURRENTLY it, then create it again';
  END IF;
END $$;
--> statement-breakpoint
SET LOCAL lock_timeout = DEFAULT;
