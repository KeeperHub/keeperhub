-- @requires-db-prep
SET LOCAL lock_timeout = '3s';
-- Optional org-scoped workflow key. The unique index covers live rows only, so
-- a soft-deleted workflow does not hold its key.
--
-- On staging and prod apply out-of-band before merge (see the
-- @requires-db-prep runbook). workflows is a large table, so use the
-- lock-free form there:
--
--   ALTER TABLE workflows ADD COLUMN IF NOT EXISTS key text;
--   CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS idx_workflows_org_key
--     ON workflows USING btree (organization_id, key)
--     WHERE key IS NOT NULL AND deleted_at IS NULL;
--
-- ADD COLUMN IF NOT EXISTS takes ACCESS EXCLUSIVE before checking existence, so
-- the SET LOCAL above makes a deploy queued behind a long transaction fail
-- after 3s instead of the migrator's lock_timeout; retry the deploy.
--
-- Confirm the index is valid before setting the db-prepped label:
--   SELECT indexrelid::regclass::text, indisvalid FROM pg_index
--   WHERE indexrelid::regclass::text = 'idx_workflows_org_key';

ALTER TABLE "workflows" ADD COLUMN IF NOT EXISTS "key" text;--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "idx_workflows_org_key"
  ON "workflows" USING btree ("organization_id", "key")
  WHERE "key" IS NOT NULL AND "deleted_at" IS NULL;
