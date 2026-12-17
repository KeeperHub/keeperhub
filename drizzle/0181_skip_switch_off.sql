-- @requires-db-prep
-- drizzle-kit runs every pending file in one transaction, so a lock taken here is held until the last
-- file commits. On staging and prod an operator runs the prep statements (PR body, specs/bundle-sends-operations.md)
-- before merge; the catalog check below then skips the DDL and takes no lock on workflow_executions.
-- Dev and PR-environment databases run the DDL here.
-- True on a run of a workflow that asked to skip while running, dispatched while the skip_if_running switch
-- was off: such a run that ends Skipped in flight or Wallet is busy, sending nothing, is not billed.
-- Nullable, no default: a metadata-only add (no table rewrite).
SET LOCAL lock_timeout = '3s';
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_attribute
    WHERE attrelid = to_regclass('public.workflow_executions') AND attname = 'skip_switch_off' AND NOT attisdropped
  ) THEN
    ALTER TABLE "workflow_executions" ADD COLUMN "skip_switch_off" boolean;
  END IF;
END $$;
--> statement-breakpoint
SET LOCAL lock_timeout = DEFAULT;
