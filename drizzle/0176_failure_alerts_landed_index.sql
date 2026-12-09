-- @requires-db-prep
-- drizzle-kit runs every pending file in one transaction, so a lock taken here is held until the last
-- file commits. On staging and prod an operator runs the prep statements (PR body, specs/bundle-sends-operations.md)
-- before merge; the catalog checks below then skip the DDL and take no lock on workflow_executions.
-- Dev and PR-environment databases run the DDL here.
-- Failure alerts: loadStreakRuns (failure streak, without notLanded) reads a
-- workflow's newest counted runs but leaves out not_landed ones. On 0169's index
-- that is a heap filter, so a workflow whose bundles keep missing re-reads its
-- whole not_landed tail on every run end. Same key and predicate as 0169, plus
-- the status <> 'not_landed' the query repeats verbatim.
-- Write cost: one more B-tree entry per counted run insert and per non-HOT
-- finalize on workflow_executions, as 0169's near-copy already costs.
SET LOCAL lock_timeout = '3s';
--> statement-breakpoint
DO $$
BEGIN
  IF to_regclass('public.idx_workflow_executions_workflow_started_landed') IS NULL THEN
    CREATE INDEX "idx_workflow_executions_workflow_started_landed" ON "workflow_executions" USING btree ("workflow_id",(CASE WHEN "status" <> 'skipped' THEN "started_at" END) DESC) WHERE ("workflow_executions"."status" <> 'skipped' AND "workflow_executions"."completed_at" IS NOT NULL AND "workflow_executions"."deleted_at" IS NULL
      AND ("workflow_executions"."status" <> 'error' OR ("workflow_executions"."error_type" IS DISTINCT FROM 'system'
        AND ("workflow_executions"."error_category" IS DISTINCT FROM 'billing' OR "workflow_executions"."billable")))) AND "workflow_executions"."status" <> 'not_landed';
  ELSIF NOT (SELECT indisvalid FROM pg_index WHERE indexrelid = to_regclass('public.idx_workflow_executions_workflow_started_landed')) THEN
    RAISE EXCEPTION 'idx_workflow_executions_workflow_started_landed is INVALID: DROP INDEX CONCURRENTLY it, then create it again';
  END IF;
END $$;
--> statement-breakpoint
SET LOCAL lock_timeout = DEFAULT;
