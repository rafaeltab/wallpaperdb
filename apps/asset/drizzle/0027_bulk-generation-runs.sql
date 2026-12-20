CREATE TABLE "bulk_generation_run_files" (
	"run_id" text NOT NULL,
	"asset_id" text NOT NULL,
	"application_id" text NOT NULL,
	"generation" integer NOT NULL,
	"status" text DEFAULT 'running' NOT NULL,
	"failure" jsonb,
	"dispatched_at" timestamp with time zone DEFAULT now() NOT NULL,
	"settled_at" timestamp with time zone,
	"notified_at" timestamp with time zone,
	"notification_id" text DEFAULT gen_random_uuid()::text NOT NULL,
	CONSTRAINT "bulk_generation_run_files_run_id_asset_id_pk" PRIMARY KEY("run_id","asset_id"),
	CONSTRAINT "bulk_generation_run_files_status" CHECK ("bulk_generation_run_files"."status" IN ('running', 'completed', 'failed')),
	CONSTRAINT "bulk_generation_run_files_failure" CHECK (("bulk_generation_run_files"."status" = 'failed') = ("bulk_generation_run_files"."failure" IS NOT NULL))
);
--> statement-breakpoint
CREATE TABLE "bulk_generation_runs" (
	"id" text PRIMARY KEY NOT NULL,
	"plan_id" text NOT NULL,
	"revision" text NOT NULL,
	"scope" jsonb NOT NULL,
	"high_water_mark" bigint NOT NULL,
	"state" text DEFAULT 'planned' NOT NULL,
	"cursor" bigint DEFAULT 0 NOT NULL,
	"exhausted" boolean DEFAULT false NOT NULL,
	"assets" integer NOT NULL,
	"dispatched" integer DEFAULT 0 NOT NULL,
	"skipped" integer DEFAULT 0 NOT NULL,
	"completed" integer DEFAULT 0 NOT NULL,
	"failed" integer DEFAULT 0 NOT NULL,
	"lease_id" text,
	"available_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone,
	CONSTRAINT "bulk_generation_runs_state" CHECK ("bulk_generation_runs"."state" IN ('planned', 'running', 'completed', 'completed-with-failures')),
	CONSTRAINT "bulk_generation_runs_cursor" CHECK ("bulk_generation_runs"."cursor" <= "bulk_generation_runs"."high_water_mark"),
	CONSTRAINT "bulk_generation_runs_settled" CHECK ("bulk_generation_runs"."completed" + "bulk_generation_runs"."failed" <= "bulk_generation_runs"."dispatched")
);
--> statement-breakpoint
ALTER TABLE "bulk_generation_run_files" ADD CONSTRAINT "bulk_generation_run_files_run_id_bulk_generation_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."bulk_generation_runs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bulk_generation_runs" ADD CONSTRAINT "bulk_generation_runs_plan_id_bulk_generation_plans_id_fk" FOREIGN KEY ("plan_id") REFERENCES "public"."bulk_generation_plans"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "bulk_generation_run_files_status" ON "bulk_generation_run_files" USING btree ("run_id","status","dispatched_at");--> statement-breakpoint
CREATE INDEX "bulk_generation_run_files_unnotified" ON "bulk_generation_run_files" USING btree ("settled_at") WHERE "bulk_generation_run_files"."status" = 'failed' AND "bulk_generation_run_files"."notified_at" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "bulk_generation_runs_plan" ON "bulk_generation_runs" USING btree ("plan_id");--> statement-breakpoint
CREATE INDEX "bulk_generation_runs_ready" ON "bulk_generation_runs" USING btree ("state","available_at");