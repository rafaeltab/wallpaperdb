CREATE TABLE "source_inspections" (
	"source_id" text PRIMARY KEY NOT NULL,
	"asset_id" text NOT NULL,
	"application_id" text NOT NULL,
	"context" jsonb,
	"status" text DEFAULT 'pending' NOT NULL,
	"facts" jsonb,
	"attempts" integer DEFAULT 0 NOT NULL,
	"available_at" timestamp with time zone DEFAULT now() NOT NULL,
	"lease_id" text,
	"notified_at" timestamp with time zone,
	"notification_id" text DEFAULT gen_random_uuid()::text NOT NULL,
	CONSTRAINT "source_inspections_status" CHECK ("source_inspections"."status" IN ('pending', 'inspecting', 'inspected', 'uninspectable', 'quarantined', 'obsolete')),
	CONSTRAINT "source_inspections_attempts" CHECK ("source_inspections"."attempts" >= 0)
);
--> statement-breakpoint
CREATE INDEX "source_inspections_ready" ON "source_inspections" USING btree ("status","available_at");--> statement-breakpoint
CREATE INDEX "source_inspections_asset" ON "source_inspections" USING btree ("asset_id");