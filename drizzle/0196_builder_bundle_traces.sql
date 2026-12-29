CREATE TABLE "builder_bundle_traces" (
	"builder" text NOT NULL,
	"bundle_hash" text NOT NULL,
	"chain_id" integer NOT NULL,
	"tx_hash" text NOT NULL,
	"target_block" bigint NOT NULL,
	"sent_at" timestamp DEFAULT now() NOT NULL,
	"checked_at" timestamp,
	"attempts" integer DEFAULT 0 NOT NULL,
	"status" text,
	"error" text,
	CONSTRAINT "builder_bundle_traces_builder_bundle_hash_pk" PRIMARY KEY("builder","bundle_hash")
);
--> statement-breakpoint
CREATE INDEX "idx_builder_bundle_traces_pending" ON "builder_bundle_traces" USING btree ("sent_at") WHERE "builder_bundle_traces"."checked_at" IS NULL;--> statement-breakpoint
CREATE INDEX "idx_builder_bundle_traces_tx" ON "builder_bundle_traces" USING btree ("tx_hash");