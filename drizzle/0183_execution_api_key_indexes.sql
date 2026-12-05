-- @requires-db-prep
-- drizzle-kit runs every pending file in one transaction, so a lock taken here is held until the last
-- file commits. On staging and prod an operator runs the prep statements below before merge; the catalog
-- checks then skip the DDL and take no lock on workflow_executions. Dev and PR-environment databases run
-- the DDL here.
-- Back the two api-key foreign keys on workflow_executions. Both are ON DELETE SET NULL, so deleting an
-- api key (directly, or through the user deactivation cascade) looks up every run that references it,
-- and without an index that lookup scans the whole table. Almost every run has neither column set, so
-- the indexes are partial on the non-null rows.
-- Prep, one statement at a time, outside a transaction, with no lock or statement timeout:
--   CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_workflow_executions_triggered_by_user_api_key_id ON workflow_executions USING btree (triggered_by_user_api_key_id) WHERE triggered_by_user_api_key_id IS NOT NULL;
--   CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_workflow_executions_triggered_by_org_api_key_id ON workflow_executions USING btree (triggered_by_org_api_key_id) WHERE triggered_by_org_api_key_id IS NOT NULL;
-- Then confirm both are valid before setting the db-prepped label:
--   SELECT indexrelid::regclass::text, indisvalid FROM pg_index WHERE indexrelid::regclass::text LIKE 'idx_workflow_executions_triggered_by_%';
SET LOCAL lock_timeout = '3s';
--> statement-breakpoint
DO $$
BEGIN
  IF to_regclass('public.idx_workflow_executions_triggered_by_user_api_key_id') IS NULL THEN
    CREATE INDEX "idx_workflow_executions_triggered_by_user_api_key_id" ON "workflow_executions" USING btree ("triggered_by_user_api_key_id") WHERE "workflow_executions"."triggered_by_user_api_key_id" IS NOT NULL;
  ELSIF NOT (SELECT indisvalid FROM pg_index WHERE indexrelid = to_regclass('public.idx_workflow_executions_triggered_by_user_api_key_id')) THEN
    RAISE EXCEPTION 'idx_workflow_executions_triggered_by_user_api_key_id is INVALID: DROP INDEX CONCURRENTLY it, then create it again';
  END IF;
END $$;
--> statement-breakpoint
DO $$
BEGIN
  IF to_regclass('public.idx_workflow_executions_triggered_by_org_api_key_id') IS NULL THEN
    CREATE INDEX "idx_workflow_executions_triggered_by_org_api_key_id" ON "workflow_executions" USING btree ("triggered_by_org_api_key_id") WHERE "workflow_executions"."triggered_by_org_api_key_id" IS NOT NULL;
  ELSIF NOT (SELECT indisvalid FROM pg_index WHERE indexrelid = to_regclass('public.idx_workflow_executions_triggered_by_org_api_key_id')) THEN
    RAISE EXCEPTION 'idx_workflow_executions_triggered_by_org_api_key_id is INVALID: DROP INDEX CONCURRENTLY it, then create it again';
  END IF;
END $$;
--> statement-breakpoint
SET LOCAL lock_timeout = DEFAULT;
