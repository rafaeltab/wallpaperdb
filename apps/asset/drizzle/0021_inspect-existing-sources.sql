-- Custom SQL migration file, put your code below! --
-- Sources accepted before supplementary Inspection existed start pending, like new acceptances.
INSERT INTO "source_inspections" ("source_id", "asset_id", "application_id")
SELECT "active"."source"->>'sourceId', "state"."asset_id", "owned"."application_id"
FROM "asset_source_state" AS "state"
JOIN "owned_assets" AS "owned" ON "owned"."id" = "state"."asset_id" AND "owned"."deleted_at" IS NULL
CROSS JOIN LATERAL jsonb_array_elements("state"."state"->'sources') AS "active"("source")
ON CONFLICT DO NOTHING;
