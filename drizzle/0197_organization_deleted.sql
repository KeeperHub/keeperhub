ALTER TABLE "organization" ADD COLUMN "deleted_at" timestamp;--> statement-breakpoint
ALTER TABLE "organization" ADD COLUMN "erased_at" timestamp;--> statement-breakpoint
ALTER TABLE "organization" ADD CONSTRAINT "organization_deleted_is_deactivated" CHECK ("organization"."deleted_at" IS NULL OR "organization"."deactivated_at" IS NOT NULL);--> statement-breakpoint
ALTER TABLE "organization" ADD CONSTRAINT "organization_erased_is_deleted" CHECK ("organization"."erased_at" IS NULL OR "organization"."deleted_at" IS NOT NULL);