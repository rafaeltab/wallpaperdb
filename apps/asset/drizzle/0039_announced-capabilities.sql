CREATE TABLE "announced_capabilities" (
	"asset_id" text PRIMARY KEY NOT NULL,
	"snapshot" jsonb NOT NULL,
	"announced_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
INSERT INTO "announced_capabilities" ("asset_id", "snapshot", "announced_at")
SELECT "asset_id", jsonb_build_object('assetId', "asset_id", 'revision', "delivery_revision", 'terminal', true,
	'nativeCoverage', '[]'::jsonb, 'limits', '[]'::jsonb, 'capabilities', '[]'::jsonb), "deleted_at"
FROM "asset_deletions";--> statement-breakpoint
INSERT INTO "announced_capabilities" ("asset_id", "snapshot", "announced_at")
SELECT DISTINCT ON ("asset_id") "asset_id", "snapshot", "announced_at"
FROM "capability_announcements" ORDER BY "asset_id", "position" DESC
ON CONFLICT ("asset_id") DO NOTHING;--> statement-breakpoint
-- Announces an Asset again when its newest announcement was pruned or never made.
UPDATE "asset_source_state" source SET "announced_support" = '', "announced_content" = NULL
FROM "owned_assets" asset
WHERE asset."id" = source."asset_id" AND asset."deleted_at" IS NULL AND source."state"->>'deliveryRevision' <> '0'
	AND NOT EXISTS (SELECT 1 FROM "announced_capabilities" announced WHERE announced."asset_id" = source."asset_id");
