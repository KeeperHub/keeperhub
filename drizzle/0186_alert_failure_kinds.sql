-- @requires-db-prep
-- An operator creates the trigger and both indexes before merge (PR body); the catalog checks then skip them
-- and take no lock on workflow_executions. Dev and PR-environment databases run them here.
-- Alerts now count System errors (new trigger) and unrecognised errors (the _v2 indexes no longer leave them out).
SET LOCAL lock_timeout = '3s';
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgrelid = to_regclass('public.workflow_executions') AND tgname = 'queue_alert_check_system_error'
  ) THEN
    CREATE TRIGGER queue_alert_check_system_error
      AFTER INSERT OR UPDATE OF status ON workflow_executions
      FOR EACH ROW
      WHEN (NEW.status = 'system_error')
      EXECUTE FUNCTION public.queue_alert_check();
  END IF;
END $$;
--> statement-breakpoint
DO $$
BEGIN
  IF to_regclass('public.idx_workflow_executions_workflow_started_counted_v2') IS NULL THEN
    CREATE INDEX "idx_workflow_executions_workflow_started_counted_v2" ON "workflow_executions" USING btree ("workflow_id",(CASE WHEN "status" <> 'skipped' THEN "started_at" END) DESC) WHERE ("workflow_executions"."status" <> 'skipped' AND "workflow_executions"."completed_at" IS NOT NULL AND "workflow_executions"."deleted_at" IS NULL
      AND ("workflow_executions"."status" <> 'error' OR "workflow_executions"."error_category" IS DISTINCT FROM 'billing' OR "workflow_executions"."billable"));
  ELSIF NOT (SELECT indisvalid FROM pg_index WHERE indexrelid = to_regclass('public.idx_workflow_executions_workflow_started_counted_v2')) THEN
    RAISE EXCEPTION 'idx_workflow_executions_workflow_started_counted_v2 is INVALID: DROP INDEX CONCURRENTLY it, then create it again';
  END IF;
END $$;
--> statement-breakpoint
DO $$
BEGIN
  IF to_regclass('public.idx_workflow_executions_workflow_started_landed_v2') IS NULL THEN
    CREATE INDEX "idx_workflow_executions_workflow_started_landed_v2" ON "workflow_executions" USING btree ("workflow_id",(CASE WHEN "status" <> 'skipped' THEN "started_at" END) DESC) WHERE ("workflow_executions"."status" <> 'skipped' AND "workflow_executions"."completed_at" IS NOT NULL AND "workflow_executions"."deleted_at" IS NULL
      AND ("workflow_executions"."status" <> 'error' OR "workflow_executions"."error_category" IS DISTINCT FROM 'billing' OR "workflow_executions"."billable")) AND "workflow_executions"."status" <> 'not_landed';
  ELSIF NOT (SELECT indisvalid FROM pg_index WHERE indexrelid = to_regclass('public.idx_workflow_executions_workflow_started_landed_v2')) THEN
    RAISE EXCEPTION 'idx_workflow_executions_workflow_started_landed_v2 is INVALID: DROP INDEX CONCURRENTLY it, then create it again';
  END IF;
END $$;
--> statement-breakpoint
ALTER TABLE "alert_settings" ADD COLUMN "count_external" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "alert_settings" ADD COLUMN "count_system" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "alert_settings" ADD COLUMN "kinds_counted_since" timestamp DEFAULT now() NOT NULL;--> statement-breakpoint
ALTER TABLE "alert_overrides" ADD COLUMN "count_external" boolean;--> statement-breakpoint
ALTER TABLE "alert_overrides" ADD COLUMN "count_system" boolean;--> statement-breakpoint
SET LOCAL lock_timeout = DEFAULT;
