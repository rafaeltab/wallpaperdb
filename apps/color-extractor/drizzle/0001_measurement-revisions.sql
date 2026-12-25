ALTER TABLE "color_measurements" ADD COLUMN "revision" integer;--> statement-breakpoint
UPDATE "color_measurements" AS measurement SET "revision" = numbered."revision"
FROM (
	SELECT "asset_id", "source_id", "algorithm_revision",
		row_number() OVER (PARTITION BY "asset_id" ORDER BY "measured_at", "source_id", "algorithm_revision") AS "revision"
	FROM "color_measurements"
) AS numbered
WHERE measurement."asset_id" = numbered."asset_id"
	AND measurement."source_id" = numbered."source_id"
	AND measurement."algorithm_revision" = numbered."algorithm_revision";--> statement-breakpoint
ALTER TABLE "color_measurements" ALTER COLUMN "revision" SET NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "color_measurements_revision" ON "color_measurements" USING btree ("asset_id","revision");--> statement-breakpoint
ALTER TABLE "color_measurements" ADD CONSTRAINT "color_measurements_revision_positive" CHECK ("color_measurements"."revision" > 0);
