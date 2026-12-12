-- @requires-db-prep
SELECT set_config('keeperhub.prev_lock_timeout', current_setting('lock_timeout'), true);--> statement-breakpoint
SET LOCAL lock_timeout = '3s';--> statement-breakpoint
-- A workflow's wallet and fallback, the wallet each run signs with, and the
-- open shortfalls behind fallback alerts.
--
-- On staging and prod apply this whole file in one transaction before merge
-- (runbook in the PR), so executor pods never read columns or tables that do
-- not exist yet. Safe with the old app running: two new tables, and nullable
-- columns with no default on workflow_executions (catalog-only, no rewrite).
--
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -1 -f drizzle/0188_org_wallets_workflow.sql
--
-- -1 is required: SET LOCAL above only works inside a transaction. Every
-- statement checks first, so the deploy run on a prepped database takes no
-- table lock. A 3s lock timeout fails fast; re-run the same command.
CREATE TABLE IF NOT EXISTS "workflow_wallets" (
	"workflow_id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"wallet_id" text NOT NULL,
	"fallback_wallet_id" text,
	"set_by_user_id" text,
	"set_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "workflow_wallets_fallback_differs" CHECK ("workflow_wallets"."fallback_wallet_id" is null or "workflow_wallets"."fallback_wallet_id" <> "workflow_wallets"."wallet_id"),
	CONSTRAINT "workflow_wallets_workflow_id_workflows_id_fk" FOREIGN KEY ("workflow_id") REFERENCES "public"."workflows"("id") ON DELETE cascade ON UPDATE no action,
	CONSTRAINT "workflow_wallets_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action,
	CONSTRAINT "workflow_wallets_wallet_id_organization_wallets_id_fk" FOREIGN KEY ("wallet_id") REFERENCES "public"."organization_wallets"("id") ON DELETE no action ON UPDATE no action,
	CONSTRAINT "workflow_wallets_fallback_wallet_id_organization_wallets_id_fk" FOREIGN KEY ("fallback_wallet_id") REFERENCES "public"."organization_wallets"("id") ON DELETE no action ON UPDATE no action,
	CONSTRAINT "workflow_wallets_set_by_user_id_users_id_fk" FOREIGN KEY ("set_by_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action
);--> statement-breakpoint
DO $$ BEGIN
  IF to_regclass('workflow_wallets_wallet_idx') IS NULL THEN
    CREATE INDEX "workflow_wallets_wallet_idx" ON "workflow_wallets" USING btree ("wallet_id");
  END IF;
END $$;--> statement-breakpoint
DO $$ BEGIN
  IF to_regclass('workflow_wallets_fallback_idx') IS NULL THEN
    CREATE INDEX "workflow_wallets_fallback_idx" ON "workflow_wallets" USING btree ("fallback_wallet_id");
  END IF;
END $$;--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "wallet_shortfalls" (
	"id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"wallet_id" text NOT NULL,
	"chain_id" integer NOT NULL,
	"asset_key" text NOT NULL,
	"asset" text NOT NULL,
	"asset_symbol" text NOT NULL,
	"asset_decimals" integer NOT NULL,
	"needed_wei" numeric NOT NULL,
	"balance_wei" numeric NOT NULL,
	"workflows" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"short_since" timestamp DEFAULT now() NOT NULL,
	"last_moved_at" timestamp DEFAULT now() NOT NULL,
	"alerted_at" timestamp,
	"funded_at" timestamp,
	CONSTRAINT "wallet_shortfalls_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action,
	CONSTRAINT "wallet_shortfalls_wallet_id_organization_wallets_id_fk" FOREIGN KEY ("wallet_id") REFERENCES "public"."organization_wallets"("id") ON DELETE cascade ON UPDATE no action
);--> statement-breakpoint
DO $$ BEGIN
  IF to_regclass('wallet_shortfalls_open_unique') IS NULL THEN
    CREATE UNIQUE INDEX "wallet_shortfalls_open_unique" ON "wallet_shortfalls" USING btree ("wallet_id","chain_id","asset_key") WHERE "wallet_shortfalls"."funded_at" is null;
  END IF;
END $$;--> statement-breakpoint
DO $$ BEGIN
  IF to_regclass('wallet_shortfalls_org_idx') IS NULL THEN
    CREATE INDEX "wallet_shortfalls_org_idx" ON "wallet_shortfalls" USING btree ("organization_id");
  END IF;
END $$;--> statement-breakpoint
-- ADD COLUMN IF NOT EXISTS still locks the table; checking the catalog first
-- keeps the deploy run off workflow_executions once prepped.
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = 'workflow_executions'::regclass AND attname = 'wallet_id' AND NOT attisdropped) THEN
    ALTER TABLE "workflow_executions" ADD COLUMN "wallet_id" text;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = 'workflow_executions'::regclass AND attname = 'wallet_address' AND NOT attisdropped) THEN
    ALTER TABLE "workflow_executions" ADD COLUMN "wallet_address" text;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = 'workflow_executions'::regclass AND attname = 'fallback_wallet_id' AND NOT attisdropped) THEN
    ALTER TABLE "workflow_executions" ADD COLUMN "fallback_wallet_id" text;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = 'workflow_executions'::regclass AND attname = 'fallback_wallet_address' AND NOT attisdropped) THEN
    ALTER TABLE "workflow_executions" ADD COLUMN "fallback_wallet_address" text;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = 'workflow_executions'::regclass AND attname = 'wallet_fallback_chain_ids' AND NOT attisdropped) THEN
    ALTER TABLE "workflow_executions" ADD COLUMN "wallet_fallback_chain_ids" integer[];
  END IF;
END $$;--> statement-breakpoint
SELECT set_config('lock_timeout', current_setting('keeperhub.prev_lock_timeout'), true);
