CREATE TABLE "profile_erasures" (
	"profile_id" text PRIMARY KEY NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "picture_attachment_intents" ALTER COLUMN "profile_id" DROP NOT NULL;--> statement-breakpoint
CREATE INDEX "profile_erasures_due_idx" ON "profile_erasures" USING btree ("next_attempt_at") WHERE "profile_erasures"."expires_at" is null;--> statement-breakpoint
CREATE INDEX "profile_erasures_expiry_idx" ON "profile_erasures" USING btree ("expires_at");