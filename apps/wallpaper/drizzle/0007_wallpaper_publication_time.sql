UPDATE "wallpaper_intents" SET "state" = "state" || jsonb_build_object('publishedAt', COALESCE(
	(SELECT "event"->'time' FROM "wallpaper_workflow_outbox" WHERE "wallpaper_workflow_outbox"."id" = 'published:' || "wallpaper_intents"."id"),
	"state"->'createdAt'
)) WHERE "state"->>'state' = 'published';
