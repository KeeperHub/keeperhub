CREATE TABLE "wallet_creation_requests" (
	"id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"owner_user_id" text NOT NULL,
	"label" text NOT NULL,
	"email" text NOT NULL,
	"email_code_hash" text NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"resends" integer DEFAULT 0 NOT NULL,
	"code_expires_at" timestamp NOT NULL,
	"expires_at" timestamp NOT NULL,
	"consumed_at" timestamp,
	"cancelled_at" timestamp,
	"wallet_id" text,
	"turnkey_unanswered_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "two_factor" ADD COLUMN "last_step_up_step" bigint;--> statement-breakpoint
ALTER TABLE "wallet_creation_requests" ADD CONSTRAINT "wallet_creation_requests_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "wallet_creation_requests" ADD CONSTRAINT "wallet_creation_requests_owner_user_id_users_id_fk" FOREIGN KEY ("owner_user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "wallet_creation_requests" ADD CONSTRAINT "wallet_creation_requests_wallet_id_organization_wallets_id_fk" FOREIGN KEY ("wallet_id") REFERENCES "public"."organization_wallets"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "wallet_creation_requests_org_pending_unique" ON "wallet_creation_requests" USING btree ("organization_id") WHERE "wallet_creation_requests"."consumed_at" is null and "wallet_creation_requests"."cancelled_at" is null;--> statement-breakpoint
CREATE INDEX "wallet_creation_requests_org_created_idx" ON "wallet_creation_requests" USING btree ("organization_id","created_at");