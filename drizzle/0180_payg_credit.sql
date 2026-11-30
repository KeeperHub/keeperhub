-- A pay-as-you-go charge can be paid by an owed one (refund_due, from a run KeeperHub's pause made free)
-- of the same organization instead of a new transfer. credited_from_id names the owed row it used; the
-- partial unique index makes sure one owed row pays at most one later charge, whatever the code does.
-- The column is new and empty, so the index build is a scan of payg_payments only.
-- idx_payg_payments_status_created serves the reconciler's repair sweep (settled charges of the last 30 days)
-- and the hourly stranded credit report (refund_due rows); payg_payments holds one row per PAYG charge, so the
-- plain build is short, and it costs one more B-tree write per charge.
-- LOCAL and reset at the end: drizzle-kit runs all pending files in one transaction,
-- so this timeout covers only this file's statements.
SET LOCAL lock_timeout = '3s';
--> statement-breakpoint
ALTER TABLE "payg_payments" ADD COLUMN "credited_from_id" text;--> statement-breakpoint
CREATE UNIQUE INDEX "uq_payg_payments_credited_from" ON "payg_payments" USING btree ("credited_from_id") WHERE "payg_payments"."credited_from_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "idx_payg_payments_status_created" ON "payg_payments" USING btree ("status","created_at");--> statement-breakpoint
SET LOCAL lock_timeout = DEFAULT;
