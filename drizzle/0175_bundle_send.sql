-- @requires-db-prep
-- drizzle-kit runs every pending file in one transaction, so a lock taken here is held until the last
-- file commits. On staging and prod an operator runs the prep statements (PR body, specs/bundle-sends-operations.md)
-- before merge; the catalog checks below then skip the DDL and take no lock on workflow_executions or pending_transactions.
-- Dev and PR-environment databases run the DDL here.
-- A not_landed run also queues the alert check (it proves the workflow runs). A second trigger, so
-- queue_alert_check is left as it is.
SET LOCAL lock_timeout = '3s';
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgrelid = to_regclass('public.workflow_executions') AND tgname = 'queue_alert_check_not_landed'
  ) THEN
    CREATE TRIGGER queue_alert_check_not_landed
      AFTER INSERT OR UPDATE OF status ON workflow_executions
      FOR EACH ROW
      WHEN (NEW.status = 'not_landed')
      EXECUTE FUNCTION public.queue_alert_check();
  END IF;
END $$;
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_attribute
    WHERE attrelid = to_regclass('public.pending_transactions') AND attname = 'last_target_block' AND NOT attisdropped
  ) THEN
    ALTER TABLE "pending_transactions" ADD COLUMN "last_target_block" bigint;
  END IF;
END $$;
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_attribute
    WHERE attrelid = to_regclass('public.pending_transactions') AND attname = 'bundle_runs' AND NOT attisdropped
  ) THEN
    ALTER TABLE "pending_transactions" ADD COLUMN "bundle_runs" jsonb DEFAULT '[]'::jsonb NOT NULL;
  END IF;
END $$;
--> statement-breakpoint
SET LOCAL lock_timeout = DEFAULT;
