ALTER TABLE "profile_erasures" ADD COLUMN "started_at" timestamp with time zone DEFAULT now() NOT NULL;--> statement-breakpoint
ALTER TABLE "profile_erasures" ADD COLUMN "ledger_due_at" timestamp with time zone DEFAULT now();--> statement-breakpoint
ALTER TABLE "profile_erasures" ADD COLUMN "recorded_at" timestamp with time zone;--> statement-breakpoint
-- A fence holds for 14 days after the identity was deleted, so these erasures started at least that long before it ends.
UPDATE "profile_erasures" SET "started_at" = "expires_at" - interval '14 days' WHERE "expires_at" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "profile_erasures_ledger_idx" ON "profile_erasures" USING btree ("ledger_due_at");