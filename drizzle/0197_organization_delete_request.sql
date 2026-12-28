SET LOCAL lock_timeout = '3s';
--> statement-breakpoint
CREATE TABLE "organization_delete_request" (
	"id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"requested_by" text NOT NULL,
	"requester_name" text NOT NULL,
	"status" text DEFAULT 'open' NOT NULL,
	"emails" jsonb NOT NULL,
	"accepted" jsonb NOT NULL,
	"cancel_token_hash" text NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"told_at" timestamp,
	"delete_after" timestamp NOT NULL,
	"reminded_at" timestamp,
	"first_tried_at" timestamp,
	"next_try_at" timestamp,
	"blocked_told_at" timestamp,
	"halted_at" timestamp,
	"halt_started_at" timestamp,
	"claimed_until" timestamp,
	"ended_at" timestamp,
	CONSTRAINT "organization_delete_request_cancel_token_hash_unique" UNIQUE("cancel_token_hash")
);
--> statement-breakpoint
ALTER TABLE "organization" ADD COLUMN "delete_blocked_at" timestamp;--> statement-breakpoint
ALTER TABLE "organization_delete_request" ADD CONSTRAINT "organization_delete_request_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "organization_delete_request" ADD CONSTRAINT "organization_delete_request_requested_by_users_id_fk" FOREIGN KEY ("requested_by") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "organization_delete_request_one_open" ON "organization_delete_request" USING btree ("organization_id") WHERE "organization_delete_request"."status" = 'open';--> statement-breakpoint
CREATE INDEX "idx_organization_delete_request_requested_by" ON "organization_delete_request" USING btree ("requested_by");--> statement-breakpoint
-- While a delete is asked for, its Owner stays the Owner, so somebody who got
-- into the account cannot first take away the way to cancel. The app refuses
-- these changes by name (lib/org/delete-lock.ts); this holds for every path.
CREATE OR REPLACE FUNCTION public.org_delete_request_keeps_owner()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM public.organization_delete_request r
    WHERE r.organization_id = OLD.organization_id AND r.status = 'open'
  ) THEN
    RAISE EXCEPTION USING
      MESSAGE = 'A delete of this organization is asked for',
      ERRCODE = '23514',
      CONSTRAINT = 'org_delete_request_open';
  END IF;
  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER org_delete_request_keeps_owner
  BEFORE UPDATE OF role, user_id, organization_id OR DELETE ON public.member
  FOR EACH ROW
  WHEN ('owner' = ANY (string_to_array(replace(OLD.role, ' ', ''), ',')))
  EXECUTE FUNCTION public.org_delete_request_keeps_owner();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.org_delete_request_keeps_email()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF (NEW.email IS DISTINCT FROM OLD.email
      OR NEW.step_up_email IS DISTINCT FROM OLD.step_up_email)
    AND EXISTS (
      SELECT 1 FROM public.organization_delete_request r
      WHERE r.requested_by = OLD.id AND r.status = 'open'
    )
  THEN
    RAISE EXCEPTION USING
      MESSAGE = 'This account asked for a delete of an organization',
      ERRCODE = '23514',
      CONSTRAINT = 'org_delete_request_open';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER org_delete_request_keeps_email
  BEFORE UPDATE OF email, step_up_email ON public.users
  FOR EACH ROW
  EXECUTE FUNCTION public.org_delete_request_keeps_email();
--> statement-breakpoint
SET LOCAL lock_timeout = DEFAULT;
