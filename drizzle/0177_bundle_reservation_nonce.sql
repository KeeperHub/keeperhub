-- @requires-db-prep
-- drizzle-kit runs every pending file in one transaction, so a lock taken here is held until the last
-- file commits. On staging and prod an operator runs the prep statements (PR body, specs/bundle-sends-operations.md)
-- before merge; the catalog checks below then skip the DDL and take no lock on org_value_reservations.
-- Dev and PR-environment databases run the DDL here.
-- Send as Bundle: the (chain, wallet, nonce) a bundle step's value reservation
-- was recorded at, so the daily value cap counts the reservation by that
-- pending_transactions row (pending or dropped: once per nonce; confirmed with
-- one of its run's hashes: counted; nonce used by another transaction: 0)
-- instead of by its age. Null for every other reservation.
--
-- Nullable, no default: metadata-only adds (no table rewrite). No index: the cap
-- query already narrows to the org's rows of today (idx_org_value_reservations_org_created),
-- and the lookup into pending_transactions uses its primary key.
SET LOCAL lock_timeout = '3s';
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_attribute
    WHERE attrelid = to_regclass('public.org_value_reservations') AND attname = 'bundle_chain_id' AND NOT attisdropped
  ) THEN
    ALTER TABLE "org_value_reservations" ADD COLUMN "bundle_chain_id" integer;
  END IF;
END $$;
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_attribute
    WHERE attrelid = to_regclass('public.org_value_reservations') AND attname = 'bundle_wallet_address' AND NOT attisdropped
  ) THEN
    ALTER TABLE "org_value_reservations" ADD COLUMN "bundle_wallet_address" text;
  END IF;
END $$;
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_attribute
    WHERE attrelid = to_regclass('public.org_value_reservations') AND attname = 'bundle_nonce' AND NOT attisdropped
  ) THEN
    ALTER TABLE "org_value_reservations" ADD COLUMN "bundle_nonce" integer;
  END IF;
END $$;
--> statement-breakpoint
SET LOCAL lock_timeout = DEFAULT;
