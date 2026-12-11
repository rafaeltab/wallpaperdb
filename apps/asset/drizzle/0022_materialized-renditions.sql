CREATE TABLE "materialized_renditions" (
	"id" text PRIMARY KEY NOT NULL,
	"asset_id" text NOT NULL,
	"source_id" text NOT NULL,
	"source_digest" text NOT NULL,
	"profile_revision" text NOT NULL,
	"facts" jsonb NOT NULL,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "materialized_renditions_id" CHECK ("materialized_renditions"."id" ~ '^[a-f0-9]{64}$')
);
--> statement-breakpoint
CREATE INDEX "materialized_renditions_asset" ON "materialized_renditions" USING btree ("asset_id");