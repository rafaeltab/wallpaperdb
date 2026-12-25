CREATE INDEX IF NOT EXISTS "source_inspections_due" ON "source_inspections" USING btree ("available_at","source_id") WHERE "source_inspections"."status" IN ('pending', 'inspecting');
