-- @requires-db-prep
SELECT set_config('keeperhub.prev_lock_timeout', current_setting('lock_timeout'), true);--> statement-breakpoint
SET LOCAL lock_timeout = '3s';--> statement-breakpoint
-- Wallet engine schema: primary flag, label, normalized email, creator, and the
-- partial unique indexes over active rows.
--
-- On staging and prod apply this whole file in one transaction before merge
-- (runbook in the PR), so executor pods never read columns that do not exist
-- yet. Safe with the old app running: new columns default to a primary labelled
-- 'Primary', and the one-primary index matches the old one-active one. The
-- table holds about one row per org, so no CONCURRENTLY form:
--
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -1 -f drizzle/0186_org_wallets_primary_label.sql
--
-- -1 is required: SET LOCAL above only works inside a transaction. Every DDL
-- statement checks the catalog first, so on a prepped database the deploy run
-- takes no lock beyond the backfill's row locks. A 3s lock timeout fails fast;
-- re-run the same command (or retry the deploy).
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = 'organization_wallets'::regclass AND attname = 'user_id' AND attnotnull) THEN
    ALTER TABLE "organization_wallets" ALTER COLUMN "user_id" DROP NOT NULL;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = 'organization_wallets'::regclass AND attname = 'created_by_user_id' AND NOT attisdropped) THEN
    ALTER TABLE "organization_wallets" ADD COLUMN "created_by_user_id" text;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = 'organization_wallets'::regclass AND attname = 'email_normalized' AND NOT attisdropped) THEN
    ALTER TABLE "organization_wallets" ADD COLUMN "email_normalized" text GENERATED ALWAYS AS (lower(regexp_replace(email, '\+[^@]*@', '@'))) STORED NOT NULL;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = 'organization_wallets'::regclass AND attname = 'label' AND NOT attisdropped) THEN
    ALTER TABLE "organization_wallets" ADD COLUMN "label" text DEFAULT 'Primary' NOT NULL;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = 'organization_wallets'::regclass AND attname = 'is_primary' AND NOT attisdropped) THEN
    ALTER TABLE "organization_wallets" ADD COLUMN "is_primary" boolean DEFAULT true NOT NULL;
  END IF;
END $$;--> statement-breakpoint
-- Best effort: user_id is the current export-key holder, which an ownership
-- transfer already moved. The deploy run also fills rows old pods inserted
-- after the prep; rows they insert during the rollout stay null.
UPDATE "organization_wallets" SET "created_by_user_id" = "user_id" WHERE "created_by_user_id" IS NULL AND "user_id" IS NOT NULL;--> statement-breakpoint
DO $$ BEGIN
  IF to_regclass('organization_wallets_org_primary_unique') IS NULL THEN
    CREATE UNIQUE INDEX "organization_wallets_org_primary_unique" ON "organization_wallets" USING btree ("organization_id") WHERE "organization_wallets"."is_active" = true and "organization_wallets"."is_primary" = true;
  END IF;
  -- The old one-active index goes only once its replacement exists, under
  -- either name it has had, so no run leaves the table without the rule.
  DROP INDEX IF EXISTS "organization_wallets_org_active_unique";
  DROP INDEX IF EXISTS "para_wallets_org_active_unique";
  IF to_regclass('organization_wallets_org_email_unique') IS NULL THEN
    CREATE UNIQUE INDEX "organization_wallets_org_email_unique" ON "organization_wallets" USING btree ("organization_id","email_normalized") WHERE "organization_wallets"."is_active" = true;
  END IF;
  IF to_regclass('organization_wallets_org_label_unique') IS NULL THEN
    CREATE UNIQUE INDEX "organization_wallets_org_label_unique" ON "organization_wallets" USING btree ("organization_id","label") WHERE "organization_wallets"."is_active" = true;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'organization_wallets_label_length' AND conrelid = 'organization_wallets'::regclass) THEN
    ALTER TABLE "organization_wallets" ADD CONSTRAINT "organization_wallets_label_length" CHECK (char_length("organization_wallets"."label") between 1 and 40);
  END IF;
END $$;--> statement-breakpoint
-- Foreign keys last: changing one locks "users" until commit. Any other user_id
-- key (one that still cascades, or an older name) is dropped.
DO $$
DECLARE fk record;
BEGIN
  FOR fk IN
    SELECT c.conname FROM pg_constraint c
    JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY (c.conkey)
    WHERE c.conrelid = 'organization_wallets'::regclass AND c.contype = 'f'
      AND c.confrelid = 'users'::regclass AND a.attname = 'user_id'
      AND (c.confdeltype <> 'n' OR c.conname <> 'organization_wallets_user_id_users_id_fk')
  LOOP
    EXECUTE format('ALTER TABLE organization_wallets DROP CONSTRAINT %I', fk.conname);
  END LOOP;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'organization_wallets_user_id_users_id_fk' AND conrelid = 'organization_wallets'::regclass) THEN
    ALTER TABLE "organization_wallets" ADD CONSTRAINT "organization_wallets_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'organization_wallets_created_by_user_id_users_id_fk' AND conrelid = 'organization_wallets'::regclass) THEN
    ALTER TABLE "organization_wallets" ADD CONSTRAINT "organization_wallets_created_by_user_id_users_id_fk" FOREIGN KEY ("created_by_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;
  END IF;
END $$;--> statement-breakpoint
SELECT set_config('lock_timeout', current_setting('keeperhub.prev_lock_timeout'), true);
