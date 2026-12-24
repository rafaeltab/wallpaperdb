import { jsonb, pgTable, primaryKey, text, timestamp } from 'drizzle-orm/pg-core';

/** The first measurement of each Source, which outlives the measured bytes. */
export const colorMeasurements = pgTable(
  'color_measurements',
  {
    assetId: text('asset_id').notNull(),
    sourceId: text('source_id').notNull(),
    algorithmRevision: text('algorithm_revision').notNull(),
    originalSha256: text('original_sha256').notNull(),
    measurements: jsonb('measurements').notNull(),
    measuredAt: timestamp('measured_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [primaryKey({ columns: [table.assetId, table.sourceId, table.algorithmRevision] })]
);
