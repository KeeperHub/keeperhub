-- Platform switches operators flip in SQL (bundle_send, skip_if_running,
-- missed_slot_runs); the app reads them with a short cache. A new empty table;
-- any other name is refused, so a typo fails instead of doing nothing.
-- builder_coverage gets the first claim time and the last stale-shares alert time.
-- wallet_locks gets a partial index on its waiter rows (the wallet queue reads them on every lock take).
-- LOCAL and reset at the end: drizzle-kit runs all pending files in one transaction,
-- so this timeout covers only this file's statements.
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
CREATE INDEX "idx_wallet_locks_waiters" ON "wallet_locks" USING btree ("chain_id","wallet_address" text_pattern_ops) WHERE "wallet_locks"."wallet_address" LIKE '%#wait#%';--> statement-breakpoint
SET LOCAL lock_timeout = DEFAULT;
