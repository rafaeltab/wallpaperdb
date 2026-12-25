CREATE TABLE "deleted_wallpapers" (
	"wallpaper_id" text PRIMARY KEY NOT NULL,
	"deleted_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "erasure_commands" (
	"id" text PRIMARY KEY NOT NULL,
	"profile_id" text NOT NULL,
	"target" text NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone NOT NULL,
	"trace_parent" text,
	"trace_state" text,
	CONSTRAINT "erasure_commands_target" CHECK ("erasure_commands"."target" IN ('wallpapers','assets'))
);
--> statement-breakpoint
CREATE TABLE "erasure_receipt_tokens" (
	"hash" text PRIMARY KEY NOT NULL,
	"receipt_id" uuid NOT NULL,
	"sequence" bigserial NOT NULL
);
--> statement-breakpoint
CREATE TABLE "erasure_receipts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"deleted_wallpapers" integer,
	"assets_withdrawn" boolean DEFAULT false NOT NULL,
	"identity_deleted" boolean DEFAULT false NOT NULL,
	"completed_at" timestamp with time zone
);
--> statement-breakpoint
DROP INDEX "profile_erasures_due_idx";--> statement-breakpoint
ALTER TABLE "profile_erasures" ADD COLUMN "receipt_id" uuid;--> statement-breakpoint
-- Erasures from before the saga never asked Wallpaper and Asset to delete anything.
UPDATE "profile_erasures" SET "receipt_id" = gen_random_uuid();--> statement-breakpoint
INSERT INTO "erasure_receipts" ("id", "identity_deleted")
SELECT "receipt_id", "expires_at" IS NOT NULL FROM "profile_erasures";--> statement-breakpoint
INSERT INTO "erasure_commands" ("id", "profile_id", "target", "next_attempt_at")
SELECT 'erase_' || gen_random_uuid(), "profile_id", "target", now()
FROM "profile_erasures" CROSS JOIN (VALUES ('wallpapers'), ('assets')) AS "targets" ("target");--> statement-breakpoint
ALTER TABLE "profile_erasures" ALTER COLUMN "receipt_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "erasure_commands" ADD CONSTRAINT "erasure_commands_profile_id_profile_erasures_profile_id_fk" FOREIGN KEY ("profile_id") REFERENCES "public"."profile_erasures"("profile_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "erasure_receipt_tokens" ADD CONSTRAINT "erasure_receipt_tokens_receipt_id_erasure_receipts_id_fk" FOREIGN KEY ("receipt_id") REFERENCES "public"."erasure_receipts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "deleted_wallpapers_deleted_idx" ON "deleted_wallpapers" USING btree ("deleted_at");--> statement-breakpoint
CREATE INDEX "erasure_commands_due_idx" ON "erasure_commands" USING btree ("next_attempt_at");--> statement-breakpoint
CREATE INDEX "erasure_commands_profile_idx" ON "erasure_commands" USING btree ("profile_id");--> statement-breakpoint
CREATE INDEX "erasure_receipt_tokens_receipt_idx" ON "erasure_receipt_tokens" USING btree ("receipt_id","sequence");--> statement-breakpoint
CREATE INDEX "erasure_receipts_completed_idx" ON "erasure_receipts" USING btree ("completed_at");--> statement-breakpoint
ALTER TABLE "profile_erasures" ADD CONSTRAINT "profile_erasures_receipt_id_erasure_receipts_id_fk" FOREIGN KEY ("receipt_id") REFERENCES "public"."erasure_receipts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "profile_erasures_receipt_idx" ON "profile_erasures" USING btree ("receipt_id");--> statement-breakpoint
CREATE INDEX "profile_erasures_due_idx" ON "profile_erasures" USING btree ("next_attempt_at");