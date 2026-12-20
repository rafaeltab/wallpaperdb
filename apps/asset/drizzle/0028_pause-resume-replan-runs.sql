ALTER TABLE "bulk_generation_runs" DROP CONSTRAINT "bulk_generation_runs_state";--> statement-breakpoint
ALTER TABLE "bulk_generation_runs" ADD CONSTRAINT "bulk_generation_runs_state" CHECK ("bulk_generation_runs"."state" IN ('planned', 'running', 'pausing', 'paused', 'needs-replan', 'completed', 'completed-with-failures'));--> statement-breakpoint
-- Runs stranded by an earlier activation of another revision stop blocking overlapping starts.
UPDATE "bulk_generation_runs" SET "state" = 'needs-replan'
WHERE "state" IN ('planned', 'running')
  AND "revision" IS DISTINCT FROM (SELECT "materialization_revision" FROM "asset_configuration" WHERE "id" = 1);
