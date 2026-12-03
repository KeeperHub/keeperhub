-- @requires-db-prep
-- drizzle-kit runs every pending file in one transaction, so a lock taken here is held until the last
-- file commits. On staging and prod an operator runs the prep statements (PR body, specs/bundle-sends-operations.md)
-- before merge; the catalog checks below then skip the DDL and take no lock on chains.
-- Dev and PR-environment databases run the DDL here.
SET LOCAL lock_timeout = '3s';
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_attribute
    WHERE attrelid = to_regclass('public.chains') AND attname = 'broadcast_rpc_urls' AND NOT attisdropped
  ) THEN
    ALTER TABLE "chains" ADD COLUMN "broadcast_rpc_urls" jsonb DEFAULT '[]'::jsonb NOT NULL;
  END IF;
END $$;
--> statement-breakpoint
SET LOCAL lock_timeout = DEFAULT;
