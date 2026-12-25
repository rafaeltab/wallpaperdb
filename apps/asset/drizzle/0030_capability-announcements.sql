CREATE TABLE "capability_announcements" (
	"id" text PRIMARY KEY DEFAULT 'capabilities_' || gen_random_uuid() NOT NULL,
	"asset_id" text NOT NULL,
	"application_id" text NOT NULL,
	"revision" text NOT NULL,
	"snapshot" jsonb NOT NULL,
	"context" jsonb,
	"announced_at" timestamp with time zone DEFAULT now() NOT NULL,
	"position" bigint GENERATED ALWAYS AS IDENTITY (sequence name "capability_announcements_position_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"status" text DEFAULT 'pending' NOT NULL,
	"available_at" timestamp with time zone DEFAULT now() NOT NULL,
	"notified_at" timestamp with time zone,
	"notification_id" text DEFAULT gen_random_uuid()::text NOT NULL,
	CONSTRAINT "capability_announcements_status" CHECK ("capability_announcements"."status" IN ('pending', 'published', 'quarantined'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX "capability_announcements_revision" ON "capability_announcements" USING btree ("asset_id","revision");--> statement-breakpoint
CREATE INDEX "capability_announcements_pending" ON "capability_announcements" USING btree ("position") WHERE "capability_announcements"."status" = 'pending';--> statement-breakpoint
CREATE INDEX "capability_announcements_settled" ON "capability_announcements" USING btree ("status","available_at");--> statement-breakpoint
-- Every deletion so far waited for this outbox to announce it.
INSERT INTO "capability_announcements" ("asset_id", "application_id", "revision", "snapshot")
SELECT asset."id", asset."application_id", deletion."delivery_revision",
	jsonb_build_object('assetId', asset."id", 'revision', deletion."delivery_revision", 'terminal', true,
		'nativeCoverage', '[]'::jsonb, 'limits', '[]'::jsonb, 'capabilities', '[]'::jsonb)
FROM "asset_deletions" deletion JOIN "owned_assets" asset ON asset."id" = deletion."asset_id"
WHERE deletion."capabilities_pending" ORDER BY deletion."deleted_at";--> statement-breakpoint
ALTER TABLE "asset_deletions" DROP COLUMN "capabilities_pending";