CREATE TABLE "erased_owners" (
	"owner_namespace" text NOT NULL,
	"owner_subject" text NOT NULL,
	"application_id" text NOT NULL,
	"command_id" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "erased_owners_owner_namespace_owner_subject_pk" PRIMARY KEY("owner_namespace","owner_subject")
);
--> statement-breakpoint
CREATE UNIQUE INDEX "erased_owners_command" ON "erased_owners" USING btree ("application_id","command_id");--> statement-breakpoint
CREATE INDEX "erased_owners_expiry" ON "erased_owners" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "source_cleanup_owner" ON "source_cleanup" USING btree ("owner_subject") WHERE "source_cleanup"."owner_subject" IS NOT NULL;
--> statement-breakpoint
-- Rejected creations no longer record their owner.
UPDATE "asset_commands" SET "owner_subject" = NULL WHERE "owner_subject" IS NOT NULL AND "result"->>'outcome' = 'rejected';
