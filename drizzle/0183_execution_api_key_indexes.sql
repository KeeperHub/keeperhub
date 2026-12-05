-- @requires-db-prep
SELECT set_config('keeperhub.prev_lock_timeout', current_setting('lock_timeout'), true);--> statement-breakpoint
SET LOCAL lock_timeout = '3s';--> statement-breakpoint
-- Back the two api-key foreign keys on workflow_executions. Both are
-- ON DELETE SET NULL, so deleting an api key (directly, or through the user
-- deactivation cascade) looks up every run that references it. Without an
-- index that lookup scans the whole table. Almost every run has neither
-- column set, so the indexes are partial on the non-null rows.
--
-- On staging and prod apply out-of-band before merge (see the
-- @requires-db-prep runbook). workflow_executions is the largest table, so
-- use the lock-free form there, one statement at a time:
--
--   CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_workflow_executions_triggered_by_user_api_key_id
--     ON workflow_executions USING btree (triggered_by_user_api_key_id)
--     WHERE triggered_by_user_api_key_id IS NOT NULL;
--   CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_workflow_executions_triggered_by_org_api_key_id
--     ON workflow_executions USING btree (triggered_by_org_api_key_id)
--     WHERE triggered_by_org_api_key_id IS NOT NULL;
--
-- The 3s lock_timeout above makes a deploy queued behind a long transaction
-- fail fast instead of waiting out the migrator's; retry the deploy. All
-- pending migrations share one transaction, so the last statement restores the
-- previous lock_timeout for the migrations that follow.
--
-- Confirm both indexes are valid before setting the db-prepped label:
--   SELECT indexrelid::regclass::text, indisvalid FROM pg_index
--   WHERE indexrelid::regclass::text LIKE 'idx_workflow_executions_triggered_by_%';

CREATE INDEX IF NOT EXISTS "idx_workflow_executions_triggered_by_user_api_key_id"
  ON "workflow_executions" USING btree ("triggered_by_user_api_key_id")
  WHERE "triggered_by_user_api_key_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_workflow_executions_triggered_by_org_api_key_id"
  ON "workflow_executions" USING btree ("triggered_by_org_api_key_id")
  WHERE "triggered_by_org_api_key_id" IS NOT NULL;--> statement-breakpoint
SELECT set_config('lock_timeout', current_setting('keeperhub.prev_lock_timeout'), true);
