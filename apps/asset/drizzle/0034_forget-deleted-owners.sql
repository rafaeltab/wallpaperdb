ALTER TABLE "owned_assets" ALTER COLUMN "owner_subject" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "asset_commands" ADD COLUMN "owner_subject" text;--> statement-breakpoint
ALTER TABLE "asset_commands" ADD COLUMN "completed_at" timestamp with time zone DEFAULT now() NOT NULL;--> statement-breakpoint
ALTER TABLE "source_cleanup" ADD COLUMN "owner_subject" text;--> statement-breakpoint
-- The owner was the last string of a well-formed creation's canonical text; it moves to its own column.
UPDATE "asset_commands" SET
  "canonical" = regexp_replace("canonical", ',"(?:[^"\\]|\\.)*"\]$', ']'),
  -- PostgreSQL text cannot hold these escapes, which only a rejected creation could contain.
  "owner_subject" = CASE WHEN "canonical" !~ '\\u(0000|d[89a-f])'
    THEN (substring("canonical" FROM ',("(?:[^"\\]|\\.)*")\]$'))::json #>> '{}' END
WHERE "canonical" LIKE '["create",%' AND "result"->>'reason' IS DISTINCT FROM 'malformed-command';--> statement-breakpoint
-- Every command recorded its first result in the same transaction.
UPDATE "asset_commands" SET "completed_at" = "recorded"."occurred_at"
FROM (
  SELECT "application_id", "command_id", min("occurred_at") AS "occurred_at"
  FROM "asset_result_outbox" GROUP BY "application_id", "command_id"
) AS "recorded"
WHERE "asset_commands"."application_id" = "recorded"."application_id"
  AND "asset_commands"."command_id" = "recorded"."command_id";--> statement-breakpoint
-- Assets deleted before this migration keep their owner only on cleanup that is still unfinished.
UPDATE "source_cleanup" SET "owner_subject" = "owned_assets"."owner_subject" FROM "owned_assets"
WHERE "owned_assets"."id" = "source_cleanup"."asset_id" AND "owned_assets"."deleted_at" IS NOT NULL
  AND "source_cleanup"."status" <> 'completed';--> statement-breakpoint
UPDATE "asset_commands" SET "owner_subject" = NULL FROM "owned_assets"
WHERE "owned_assets"."id" = "asset_commands"."result"->>'assetId'
  AND "owned_assets"."deleted_at" IS NOT NULL;--> statement-breakpoint
UPDATE "asset_source_state" SET "state" = jsonb_set("state", '{asset,owner,subject}', 'null') FROM "owned_assets"
WHERE "owned_assets"."id" = "asset_source_state"."asset_id" AND "owned_assets"."deleted_at" IS NOT NULL;--> statement-breakpoint
UPDATE "owned_assets" SET "owner_subject" = NULL WHERE "deleted_at" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "asset_commands_owned_asset" ON "asset_commands" USING btree (("result"->>'assetId')) WHERE "asset_commands"."owner_subject" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "asset_commands_completed" ON "asset_commands" USING btree ("completed_at");--> statement-breakpoint
ALTER TABLE "owned_assets" ADD CONSTRAINT "owned_assets_live_owner" CHECK (("owned_assets"."deleted_at" IS NULL) = ("owned_assets"."owner_subject" IS NOT NULL));--> statement-breakpoint
ALTER TABLE "source_cleanup" ADD CONSTRAINT "source_cleanup_reclaimed_owner" CHECK ("source_cleanup"."status" <> 'completed' OR "source_cleanup"."owner_subject" IS NULL);
