CREATE TABLE "bulk_generation_plan_targets" (
	"plan_id" text NOT NULL,
	"asset_type" text NOT NULL,
	"target" text NOT NULL,
	"configured" boolean NOT NULL,
	"applicable" integer DEFAULT 0 NOT NULL,
	"new" integer DEFAULT 0 NOT NULL,
	"unchanged" integer DEFAULT 0 NOT NULL,
	"retired" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "bulk_generation_plan_targets_plan_id_asset_type_target_pk" PRIMARY KEY("plan_id","asset_type","target"),
	CONSTRAINT "bulk_generation_plan_targets_applicable" CHECK ("bulk_generation_plan_targets"."applicable" = "bulk_generation_plan_targets"."new" + "bulk_generation_plan_targets"."unchanged")
);
--> statement-breakpoint
CREATE TABLE "bulk_generation_plans" (
	"id" text PRIMARY KEY NOT NULL,
	"revision" text NOT NULL,
	"scope" jsonb NOT NULL,
	"high_water_mark" bigint NOT NULL,
	"state" text DEFAULT 'planning' NOT NULL,
	"cursor" bigint DEFAULT 0 NOT NULL,
	"assets" integer DEFAULT 0 NOT NULL,
	"lease_id" text,
	"available_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"planned_at" timestamp with time zone,
	CONSTRAINT "bulk_generation_plans_state" CHECK ("bulk_generation_plans"."state" IN ('planning', 'planned')),
	CONSTRAINT "bulk_generation_plans_cursor" CHECK ("bulk_generation_plans"."cursor" <= "bulk_generation_plans"."high_water_mark")
);
--> statement-breakpoint
CREATE TABLE "bulk_generation_requests" (
	"idempotency_key" text PRIMARY KEY NOT NULL,
	"request" text NOT NULL,
	"resource_id" text NOT NULL,
	CONSTRAINT "bulk_generation_requests_key" CHECK (octet_length("bulk_generation_requests"."idempotency_key") BETWEEN 1 AND 128)
);
--> statement-breakpoint
ALTER TABLE "owned_assets" ADD COLUMN "position" bigint NOT NULL GENERATED ALWAYS AS IDENTITY (sequence name "owned_assets_position_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1);--> statement-breakpoint
ALTER TABLE "bulk_generation_plan_targets" ADD CONSTRAINT "bulk_generation_plan_targets_plan_id_bulk_generation_plans_id_fk" FOREIGN KEY ("plan_id") REFERENCES "public"."bulk_generation_plans"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "bulk_generation_plans_ready" ON "bulk_generation_plans" USING btree ("state","available_at");--> statement-breakpoint
CREATE UNIQUE INDEX "owned_assets_position" ON "owned_assets" USING btree ("position");--> statement-breakpoint
CREATE INDEX "owned_assets_type_position" ON "owned_assets" USING btree ("asset_type","position");