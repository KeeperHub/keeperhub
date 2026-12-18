-- @requires-db-prep
-- One address, one organization. A signing request that names a sender two
-- organizations claim cannot be judged, so the duplicate is kept out at the
-- schema. Personal rows carry no organization and name no owner, so they are
-- left out of the constraint.
--
-- Before preparing an environment, confirm no address is already shared:
--   SELECT lower(wallet_address), count(DISTINCT organization_id)
--   FROM organization_wallets WHERE organization_id IS NOT NULL
--   GROUP BY 1 HAVING count(DISTINCT organization_id) > 1;
-- The unique index cannot be built while any such row exists.
CREATE UNIQUE INDEX IF NOT EXISTS "organization_wallets_address_unique" ON "organization_wallets" (lower("wallet_address")) WHERE "organization_id" IS NOT NULL;
--> statement-breakpoint
-- Both read on every signature that names a sender. A Safe holds the funds, so
-- its address has to be attributable to an organization as cheaply as the EOA.
CREATE INDEX IF NOT EXISTS "organization_wallets_solana_idx" ON "organization_wallets" ("solana_address");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "safe_wallets_address_idx" ON "safe_wallets" (lower("safe_address"));
