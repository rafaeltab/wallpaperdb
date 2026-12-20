CREATE TABLE "materialization_jobs" (
	"asset_id" text PRIMARY KEY NOT NULL,
	"application_id" text NOT NULL,
	"context" jsonb,
	"status" text DEFAULT 'pending' NOT NULL,
	"generation" integer DEFAULT 1 NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"available_at" timestamp with time zone DEFAULT now() NOT NULL,
	"lease_id" text,
	"revision" text,
	"notified_at" timestamp with time zone,
	"notification_id" text DEFAULT gen_random_uuid()::text NOT NULL,
	CONSTRAINT "materialization_jobs_status" CHECK ("materialization_jobs"."status" IN ('pending', 'running', 'completed', 'quarantined', 'obsolete')),
	CONSTRAINT "materialization_jobs_attempts" CHECK ("materialization_jobs"."attempts" >= 0),
	CONSTRAINT "materialization_jobs_generation" CHECK ("materialization_jobs"."generation" >= 1)
);
--> statement-breakpoint
CREATE TABLE "materialization_outcomes" (
	"asset_id" text NOT NULL,
	"target" text NOT NULL,
	"revision" text NOT NULL,
	"kind" text NOT NULL,
	"reason" text,
	"source_id" text,
	"materialized_id" text,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "materialization_outcomes_asset_id_target_pk" PRIMARY KEY("asset_id","target"),
	CONSTRAINT "materialization_outcomes_kind" CHECK ("materialization_outcomes"."kind" IN ('materialized', 'source', 'inapplicable', 'unqualified', 'failed'))
);
--> statement-breakpoint
CREATE TABLE "materialization_writes" (
	"asset_id" text NOT NULL,
	"materialized_id" text NOT NULL,
	"source_id" text NOT NULL,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "materialization_writes_asset_id_materialized_id_pk" PRIMARY KEY("asset_id","materialized_id")
);
--> statement-breakpoint
ALTER TABLE "materialized_renditions" ADD COLUMN "provenance" jsonb;--> statement-breakpoint
CREATE INDEX "materialization_jobs_ready" ON "materialization_jobs" USING btree ("status","available_at");