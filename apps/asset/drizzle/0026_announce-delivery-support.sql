CREATE TABLE "delivery_announcements" (
	"id" integer PRIMARY KEY NOT NULL,
	"support_revision" text NOT NULL,
	"after" text DEFAULT '' NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	CONSTRAINT "delivery_announcements_singleton" CHECK ("delivery_announcements"."id" = 1),
	CONSTRAINT "delivery_announcements_status" CHECK ("delivery_announcements"."status" IN ('pending', 'announced'))
);
--> statement-breakpoint
ALTER TABLE "asset_configuration" ADD COLUMN "support_revision" text;