CREATE TABLE "analysis_inputs" (
	"id" text PRIMARY KEY NOT NULL,
	"asset_id" text NOT NULL,
	"source_id" text NOT NULL,
	"purpose" text NOT NULL,
	"context" jsonb NOT NULL,
	"accepted_at" timestamp with time zone DEFAULT now() NOT NULL,
	"published_at" timestamp with time zone
);
--> statement-breakpoint
CREATE UNIQUE INDEX "analysis_inputs_asset" ON "analysis_inputs" USING btree ("asset_id");--> statement-breakpoint
CREATE INDEX "analysis_inputs_unpublished" ON "analysis_inputs" USING btree ("accepted_at") WHERE "analysis_inputs"."published_at" IS NULL;