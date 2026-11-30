-- LOCAL and reset at the end: drizzle-kit runs all pending files in one transaction,
-- so this timeout covers only this file's statements.
SET LOCAL lock_timeout = '3s';
--> statement-breakpoint
ALTER TABLE "chains" ADD COLUMN "broadcast_rpc_urls" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
SET LOCAL lock_timeout = DEFAULT;
