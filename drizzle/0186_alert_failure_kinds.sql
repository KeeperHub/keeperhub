-- @requires-db-prep
-- drizzle-kit runs every pending file in one transaction, so a lock taken here is held until the last
-- file commits. On staging and prod an operator runs the prep statements below before merge; the catalog
-- checks then skip the DDL and take no lock on workflow_executions. Dev and PR-environment databases run it here.
-- Failure alerts count System errors now (the trigger queues their check) and unrecognised errors (status
-- error, type system), which 0169/0176's predicate leaves out: the _v2 indexes replace those two.
-- Prep, one statement at a time, outside a transaction. The trigger with a short lock timeout (retry if it
-- times out; "already exists" on a retry means it was made), then the indexes with no lock or statement timeout:
--   SET lock_timeout = '3s'; CREATE TRIGGER queue_alert_check_system_error AFTER INSERT OR UPDATE OF status ON workflow_executions FOR EACH ROW WHEN (NEW.status = 'system_error') EXECUTE FUNCTION public.queue_alert_check(); RESET lock_timeout;
--   SET statement_timeout = 0;
--   CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_workflow_executions_workflow_started_counted_v2 ON workflow_executions USING btree (workflow_id, (CASE WHEN status <> 'skipped' THEN started_at END) DESC) WHERE (status <> 'skipped' AND completed_at IS NOT NULL AND deleted_at IS NULL AND (status <> 'error' OR error_category IS DISTINCT FROM 'billing' OR billable));
--   CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_workflow_executions_workflow_started_landed_v2 ON workflow_executions USING btree (workflow_id, (CASE WHEN status <> 'skipped' THEN started_at END) DESC) WHERE (status <> 'skipped' AND completed_at IS NOT NULL AND deleted_at IS NULL AND (status <> 'error' OR error_category IS DISTINCT FROM 'billing' OR billable)) AND status <> 'not_landed';
--   RESET lock_timeout; RESET statement_timeout;
-- Then confirm both are valid before setting the db-prepped label:
--   SELECT indexrelid::regclass::text, indisvalid FROM pg_index WHERE indexrelid::regclass::text LIKE 'idx_workflow_executions_workflow_started_%_v2';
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
-- System counting is opt-in for orgs that exist now: their rows (and a new row for each org without one) start
-- with it off; orgs created later get the true default. A row with no counting_since acts as no row until stamped.
ALTER TABLE "alert_settings" ADD COLUMN "count_system" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "alert_settings" ALTER COLUMN "count_system" SET DEFAULT true;--> statement-breakpoint
ALTER TABLE "alert_settings" ADD COLUMN "kinds_counted_since" timestamp DEFAULT now() NOT NULL;--> statement-breakpoint
ALTER TABLE "alert_overrides" ADD COLUMN "count_external" boolean;--> statement-breakpoint
ALTER TABLE "alert_overrides" ADD COLUMN "count_system" boolean;--> statement-breakpoint
SET LOCAL lock_timeout = DEFAULT;--> statement-breakpoint
-- After the reset: its foreign key check waits for a busy organization row rather than failing the deploy.
INSERT INTO "alert_settings" ("organization_id", "count_system") SELECT "id", false FROM "organization" ON CONFLICT ("organization_id") DO NOTHING;
