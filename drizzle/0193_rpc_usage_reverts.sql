ALTER TABLE "organization_rpc_usage_hourly" ADD COLUMN IF NOT EXISTS "reverts" integer DEFAULT 0 NOT NULL;
