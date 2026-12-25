import { sql } from 'drizzle-orm';
import {
  bigint,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
} from 'drizzle-orm/pg-core';

/** Outbox of complete capability snapshots. Publishing sets `available_at`, which dates the
 * publication for pruning. */
export const capabilityAnnouncements = pgTable(
  'capability_announcements',
  {
    id: text('id').primaryKey().default(sql`'capabilities_' || gen_random_uuid()`),
    assetId: text('asset_id').notNull(),
    applicationId: text('application_id').notNull(),
    revision: text('revision').notNull(),
    snapshot: jsonb('snapshot')
      .notNull()
      .$type<import('../capabilities/inspection/index.js').CapabilitySnapshot>(),
    context: jsonb('context').$type<import('../capabilities/lifecycle/index.js').CommandContext>(),
    announcedAt: timestamp('announced_at', { withTimezone: true }).notNull().defaultNow(),
    /** Assigned under the Asset's lock, so it follows each Asset's revisions. */
    position: bigint('position', { mode: 'number' }).generatedAlwaysAsIdentity().notNull(),
    status: text('status').notNull().default('pending'),
    availableAt: timestamp('available_at', { withTimezone: true }).notNull().defaultNow(),
    notifiedAt: timestamp('notified_at', { withTimezone: true }),
    notificationId: text('notification_id').notNull().default(sql`gen_random_uuid()::text`),
  },
  (table) => [
    uniqueIndex('capability_announcements_revision').on(table.assetId, table.revision),
    index('capability_announcements_pending')
      .on(table.position)
      .where(sql`${table.status} = 'pending'`),
    index('capability_announcements_settled').on(table.status, table.availableAt),
    check(
      'capability_announcements_status',
      sql`${table.status} IN ('pending', 'published', 'quarantined')`
    ),
  ]
);

/** The newest announced snapshot of each Asset, written with its announcement and never pruned. A
 * live read can describe other content at the same revision, so projections rebuild from this. */
export const announcedCapabilities = pgTable('announced_capabilities', {
  assetId: text('asset_id').primaryKey(),
  snapshot: jsonb('snapshot')
    .notNull()
    .$type<import('../capabilities/inspection/index.js').CapabilitySnapshot>(),
  announcedAt: timestamp('announced_at', { withTimezone: true }).notNull().defaultNow(),
});

/** The processing support that announcements describe; empty until a process has it. */
export const capabilitySupport = pgTable(
  'capability_support',
  {
    id: integer('id').primaryKey(),
    revision: text('revision').notNull(),
    /** Running processes with this support renew it, so it lapses when the last one stops. */
    renewedAt: timestamp('renewed_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [check('capability_support_singleton', sql`${table.id} = 1`)]
);
