-- @requires-db-prep
SELECT set_config('keeperhub.prev_lock_timeout', current_setting('lock_timeout'), true);--> statement-breakpoint
SET LOCAL lock_timeout = '3s';--> statement-breakpoint
-- Each signing step's wallet. Apply before merge, in one transaction (-1, for SET LOCAL):
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -1 -f drizzle/0190_signing_wallet.sql
-- Catalog-only and checked first; on a lock timeout, re-run.
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = 'workflow_execution_logs'::regclass AND attname = 'signing_wallet' AND NOT attisdropped) THEN
    ALTER TABLE "workflow_execution_logs" ADD COLUMN "signing_wallet" jsonb;
  END IF;
END $$;--> statement-breakpoint
SELECT set_config('lock_timeout', current_setting('keeperhub.prev_lock_timeout'), true);
