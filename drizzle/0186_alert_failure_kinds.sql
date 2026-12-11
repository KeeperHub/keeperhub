-- @requires-db-prep
-- drizzle-kit runs every pending file in one transaction, so a lock taken here is held until the last
-- file commits. On staging and prod an operator creates the trigger below before merge (PR body); the
-- catalog check then skips it and takes no lock on workflow_executions. Dev and PR-environment databases run it here.
-- KeeperHub's own errors (system_error) can count toward alerts now, so they queue the alert check too.
-- A second trigger, so queue_alert_check is left as it is.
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
ALTER TABLE "alert_settings" ADD COLUMN "count_external" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "alert_settings" ADD COLUMN "count_system" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "alert_overrides" ADD COLUMN "count_external" boolean;--> statement-breakpoint
ALTER TABLE "alert_overrides" ADD COLUMN "count_system" boolean;
