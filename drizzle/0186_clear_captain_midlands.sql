CREATE TABLE "paid_request_daily_spend" (
	"organization_id" text NOT NULL,
	"day_utc" date NOT NULL,
	"spent_raw" bigint DEFAULT 0 NOT NULL,
	CONSTRAINT "paid_request_daily_spend_organization_id_day_utc_pk" PRIMARY KEY("organization_id","day_utc")
);
--> statement-breakpoint
ALTER TABLE "paid_request_daily_spend" ADD CONSTRAINT "paid_request_daily_spend_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_paid_request_daily_spend_day" ON "paid_request_daily_spend" USING btree ("day_utc");