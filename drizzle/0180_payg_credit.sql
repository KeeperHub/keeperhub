-- @requires-db-prep
-- drizzle-kit runs every pending file in one transaction, so a lock taken here is held until the last
-- file commits. On staging and prod an operator runs the prep statements (PR body, specs/bundle-sends-operations.md)
-- before merge; the catalog checks below then skip the DDL and take no lock on payg_payments.
-- Dev and PR-environment databases run the DDL here.
-- A pay-as-you-go charge can be paid by an owed one (refund_due, from a run KeeperHub's pause made free)
-- of the same organization instead of a new transfer. credited_from_id names the owed row it used; the
-- partial unique index makes sure one owed row pays at most one later charge, whatever the code does.
-- The column is new and empty, so the index build is a scan of payg_payments only.
-- idx_payg_payments_status_created serves the reconciler's repair sweep (settled charges of the last 4 days)
-- and the hourly stranded credit report (refund_due rows); payg_payments holds one row per PAYG charge, so the
-- plain build is short, and it costs one more B-tree write per charge.
SET LOCAL lock_timeout = '3s';
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_attribute
    WHERE attrelid = to_regclass('public.payg_payments') AND attname = 'credited_from_id' AND NOT attisdropped
  ) THEN
    ALTER TABLE "payg_payments" ADD COLUMN "credited_from_id" text;
  END IF;
END $$;--> statement-breakpoint
DO $$
BEGIN
  IF to_regclass('public.uq_payg_payments_credited_from') IS NULL THEN
    CREATE UNIQUE INDEX "uq_payg_payments_credited_from" ON "payg_payments" USING btree ("credited_from_id") WHERE "payg_payments"."credited_from_id" IS NOT NULL;
  ELSIF NOT (SELECT indisvalid FROM pg_index WHERE indexrelid = to_regclass('public.uq_payg_payments_credited_from')) THEN
    RAISE EXCEPTION 'uq_payg_payments_credited_from is INVALID: DROP INDEX CONCURRENTLY it, then create it again';
  END IF;
END $$;--> statement-breakpoint
DO $$
BEGIN
  IF to_regclass('public.idx_payg_payments_status_created') IS NULL THEN
    CREATE INDEX "idx_payg_payments_status_created" ON "payg_payments" USING btree ("status","created_at");
  ELSIF NOT (SELECT indisvalid FROM pg_index WHERE indexrelid = to_regclass('public.idx_payg_payments_status_created')) THEN
    RAISE EXCEPTION 'idx_payg_payments_status_created is INVALID: DROP INDEX CONCURRENTLY it, then create it again';
  END IF;
END $$;--> statement-breakpoint
SET LOCAL lock_timeout = DEFAULT;
