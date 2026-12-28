-- @requires-db-prep
-- drizzle-kit runs every pending file in one transaction, so a lock taken here is held until the last
-- file commits. On staging and prod an operator runs the prep lines below before merge; the
-- catalog checks below then skip the DDL and take no lock on either table.
-- Dev and PR-environment databases run the DDL here.
-- When a run was caused, picked up and started, and how (lib/workflow/run-times.ts), and the
-- run_times switch that stops recording it. Nullable, no default: a metadata-only add.
-- Prep:
-- SET lock_timeout = '3s'; ALTER TABLE workflow_executions ADD COLUMN IF NOT EXISTS source_at timestamp, ADD COLUMN IF NOT EXISTS picked_up_at timestamp, ADD COLUMN IF NOT EXISTS execution_started_at timestamp, ADD COLUMN IF NOT EXISTS start_type text, ADD COLUMN IF NOT EXISTS start_fallback_reason text, ADD COLUMN IF NOT EXISTS low_latency_setting boolean; RESET lock_timeout
-- SET lock_timeout = '3s'; ALTER TABLE IF EXISTS platform_switches DROP CONSTRAINT IF EXISTS platform_switches_name_check, ADD CONSTRAINT platform_switches_name_check CHECK (name IN ('bundle_send', 'skip_if_running', 'missed_slot_runs', 'run_times')); RESET lock_timeout
SET LOCAL lock_timeout = '3s';
--> statement-breakpoint
DO $$
BEGIN
  IF (
    SELECT count(*) FROM pg_attribute
    WHERE attrelid = to_regclass('public.workflow_executions') AND NOT attisdropped
      AND attname IN ('source_at', 'picked_up_at', 'execution_started_at', 'start_type', 'start_fallback_reason', 'low_latency_setting')
  ) < 6 THEN
    ALTER TABLE "workflow_executions"
      ADD COLUMN IF NOT EXISTS "source_at" timestamp,
      ADD COLUMN IF NOT EXISTS "picked_up_at" timestamp,
      ADD COLUMN IF NOT EXISTS "execution_started_at" timestamp,
      ADD COLUMN IF NOT EXISTS "start_type" text,
      ADD COLUMN IF NOT EXISTS "start_fallback_reason" text,
      ADD COLUMN IF NOT EXISTS "low_latency_setting" boolean;
  END IF;
END $$;
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = to_regclass('public.platform_switches') AND conname = 'platform_switches_name_check'
      AND pg_get_constraintdef(oid) LIKE '%run_times%'
  ) THEN
    ALTER TABLE "platform_switches"
      DROP CONSTRAINT IF EXISTS "platform_switches_name_check",
      ADD CONSTRAINT "platform_switches_name_check" CHECK ("platform_switches"."name" IN ('bundle_send', 'skip_if_running', 'missed_slot_runs', 'run_times'));
  END IF;
END $$;
--> statement-breakpoint
SET LOCAL lock_timeout = DEFAULT;
