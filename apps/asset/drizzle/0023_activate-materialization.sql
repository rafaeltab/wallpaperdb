ALTER TABLE "asset_configuration" ADD COLUMN "materialization_revision" text;--> statement-breakpoint
ALTER TABLE "asset_configuration" ADD COLUMN "materialization_targets" jsonb;