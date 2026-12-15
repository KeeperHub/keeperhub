CREATE TABLE IF NOT EXISTS "github_connections" (
	"id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"installation_id" bigint NOT NULL,
	"account_login" text NOT NULL,
	"repository_id" bigint,
	"repository_full_name" text,
	"branch" text,
	"folder" text DEFAULT 'keeperhub' NOT NULL,
	"connected_by_user_id" text,
	"last_sync_sha" text,
	"last_sync_at" timestamp,
	"last_sync_status" text,
	"last_sync_summary" jsonb,
	"sync_lease_id" text,
	"sync_started_at" timestamp,
	"sync_requested" boolean DEFAULT false NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "github_connections_organization_id_unique" UNIQUE("organization_id"),
	CONSTRAINT "github_connections_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action,
	CONSTRAINT "github_connections_connected_by_user_id_users_id_fk" FOREIGN KEY ("connected_by_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_github_connections_installation_repo" ON "github_connections" USING btree ("installation_id","repository_id");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "github_managed_workflows" (
	"workflow_id" text PRIMARY KEY NOT NULL,
	"connection_id" text NOT NULL,
	"path" text NOT NULL,
	"last_sha" text NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "github_managed_workflows_workflow_id_workflows_id_fk" FOREIGN KEY ("workflow_id") REFERENCES "public"."workflows"("id") ON DELETE cascade ON UPDATE no action,
	CONSTRAINT "github_managed_workflows_connection_id_github_connections_id_fk" FOREIGN KEY ("connection_id") REFERENCES "public"."github_connections"("id") ON DELETE cascade ON UPDATE no action
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_github_managed_connection" ON "github_managed_workflows" USING btree ("connection_id");
