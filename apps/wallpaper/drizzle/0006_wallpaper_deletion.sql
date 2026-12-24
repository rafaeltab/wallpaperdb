CREATE TABLE "contributor_erasures" (
	"command_id" text PRIMARY KEY NOT NULL,
	"owner_namespace" text NOT NULL,
	"contributor_id" text NOT NULL,
	"occurrence" jsonb NOT NULL,
	"deleted_wallpapers" integer DEFAULT 0 NOT NULL,
	"completed_at" timestamp with time zone,
	"expires_at" timestamp with time zone,
	"result_due_at" timestamp with time zone,
	CONSTRAINT "contributor_erasures_completion" CHECK (("contributor_erasures"."completed_at" IS NULL) = ("contributor_erasures"."expires_at" IS NULL) AND ("contributor_erasures"."completed_at" IS NOT NULL OR "contributor_erasures"."result_due_at" IS NULL))
);
--> statement-breakpoint
ALTER TABLE "wallpaper_intents" ALTER COLUMN "contributor_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "wallpaper_intents" ALTER COLUMN "request_key" DROP NOT NULL;--> statement-breakpoint
CREATE INDEX "contributor_erasures_contributor" ON "contributor_erasures" USING btree ("owner_namespace","contributor_id");--> statement-breakpoint
ALTER TABLE "wallpaper_intents" ADD CONSTRAINT "wallpaper_deleted_scrubbed" CHECK ((("wallpaper_intents"."state"->>'state') = 'deleted') = ("wallpaper_intents"."contributor_id" IS NULL) AND ("wallpaper_intents"."contributor_id" IS NULL) = ("wallpaper_intents"."request_key" IS NULL));--> statement-breakpoint
UPDATE "wallpaper_intents" SET "state" = "state" || jsonb_build_object('version', CASE WHEN "state"->>'state' = 'published' THEN 1 ELSE 0 END);
