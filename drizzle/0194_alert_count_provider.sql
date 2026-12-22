-- Provider failures counted as System until now: every org and workflow starts with its System choice, so
-- nothing changes until someone edits it. Both tables hold one row per org or customised workflow.
SET LOCAL lock_timeout = '3s';
--> statement-breakpoint
ALTER TABLE "alert_settings" ADD COLUMN "count_provider" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "alert_overrides" ADD COLUMN "count_provider" boolean;--> statement-breakpoint
UPDATE "alert_settings" SET "count_provider" = "count_system" WHERE "count_provider" IS DISTINCT FROM "count_system";--> statement-breakpoint
UPDATE "alert_overrides" SET "count_provider" = "count_system" WHERE "count_system" IS NOT NULL;--> statement-breakpoint
SET LOCAL lock_timeout = DEFAULT;
