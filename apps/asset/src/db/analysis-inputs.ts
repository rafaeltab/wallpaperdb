import { sql } from 'drizzle-orm';
import { index, jsonb, pgTable, text, timestamp, uniqueIndex } from 'drizzle-orm/pg-core';

/** The one Source each wallpaper Asset offered for color analysis, and its own publication
 * outbox. The row outlives the bytes, so a late reader learns why they are gone. */
export const analysisInputs = pgTable(
  'analysis_inputs',
  {
    id: text('id').primaryKey(),
    assetId: text('asset_id').notNull(),
    sourceId: text('source_id').notNull(),
    purpose: text('purpose')
      .notNull()
      .$type<import('../capabilities/sources/index.js').AnalysisPurpose>(),
    context: jsonb('context')
      .notNull()
      .$type<import('../capabilities/lifecycle/index.js').CommandContext>(),
    acceptedAt: timestamp('accepted_at', { withTimezone: true }).notNull().defaultNow(),
    publishedAt: timestamp('published_at', { withTimezone: true }),
  },
  (table) => [
    uniqueIndex('analysis_inputs_asset').on(table.assetId),
    index('analysis_inputs_unpublished')
      .on(table.acceptedAt)
      .where(sql`${table.publishedAt} IS NULL`),
  ]
);
