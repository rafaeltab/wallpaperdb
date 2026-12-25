CREATE TABLE "capability_support" (
	"id" integer PRIMARY KEY NOT NULL,
	"revision" text NOT NULL,
	"renewed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "capability_support_singleton" CHECK ("capability_support"."id" = 1)
);
--> statement-breakpoint
ALTER TABLE "delivery_announcements" DISABLE ROW LEVEL SECURITY;--> statement-breakpoint
DROP TABLE "delivery_announcements" CASCADE;--> statement-breakpoint
ALTER TABLE "asset_source_state" ADD COLUMN "announced_support" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "asset_source_state" ADD COLUMN "announced_content" text;--> statement-breakpoint
CREATE INDEX "asset_source_state_announced_support" ON "asset_source_state" USING btree ("announced_support");--> statement-breakpoint
ALTER TABLE "asset_configuration" DROP COLUMN "support_revision";