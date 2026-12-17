-- @requires-db-prep
-- drizzle-kit runs every pending file in one transaction, so a lock taken here is held until the last
-- file commits. On staging and prod an operator runs the prep statements (PR body, specs/bundle-sends-operations.md)
-- before merge; the catalog checks below then skip the DDL and take no lock on wallet_locks.
-- Dev and PR-environment databases run the DDL here.
-- Platform switches operators flip in SQL (bundle_send, skip_if_running,
-- missed_slot_runs); the app reads them with a short cache. A new empty table;
-- any other name is refused, so a typo fails instead of doing nothing.
-- builder_coverage gets the first claim time and the last stale-shares alert time.
-- wallet_locks gets a partial index on its waiter rows (the wallet queue reads them on every lock take).
SET LOCAL lock_timeout = '3s';
--> statement-breakpoint
CREATE TABLE "platform_switches" (
	"name" text PRIMARY KEY NOT NULL,
	"off" boolean DEFAULT false NOT NULL,
	"note" text,
	"changed_by" text,
	"changed_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "platform_switches_name_check" CHECK ("platform_switches"."name" IN ('bundle_send', 'skip_if_running', 'missed_slot_runs'))
);
--> statement-breakpoint
ALTER TABLE "builder_coverage" ADD COLUMN "first_run_at" timestamp DEFAULT now() NOT NULL;--> statement-breakpoint
ALTER TABLE "builder_coverage" ADD COLUMN "stale_alerted_at" timestamp;--> statement-breakpoint
DO $$
BEGIN
  IF to_regclass('public.idx_wallet_locks_waiters') IS NULL THEN
    CREATE INDEX "idx_wallet_locks_waiters" ON "wallet_locks" USING btree ("chain_id","wallet_address" text_pattern_ops) WHERE "wallet_locks"."wallet_address" LIKE '%#wait#%';
  ELSIF NOT (SELECT indisvalid FROM pg_index WHERE indexrelid = to_regclass('public.idx_wallet_locks_waiters')) THEN
    RAISE EXCEPTION 'idx_wallet_locks_waiters is INVALID: DROP INDEX CONCURRENTLY it, then create it again';
  END IF;
END $$;
--> statement-breakpoint
SET LOCAL lock_timeout = DEFAULT;
