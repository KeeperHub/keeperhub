-- Builder block shares, one row per chain, written by the daily builder-coverage
-- job (GET /api/chains reads measured_at and shares). A new empty table.
CREATE TABLE "builder_coverage" (
	"chain_id" integer PRIMARY KEY NOT NULL,
	"measured_at" timestamp,
	"from_block" bigint,
	"to_block" bigint,
	"blocks_read" integer,
	"shares" jsonb,
	"coverage" real,
	"unattributed" integer,
	"tag_only" jsonb,
	"top_unattributed" jsonb,
	"last_run_at" timestamp NOT NULL,
	"last_status" text NOT NULL,
	"last_error" text,
	"run_state" text,
	"coverage_state" text DEFAULT 'ok' NOT NULL,
	"low_runs" integer DEFAULT 0 NOT NULL,
	"state_changed_at" timestamp
);
