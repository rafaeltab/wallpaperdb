import { sql } from 'drizzle-orm';
import {
  check,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
} from 'drizzle-orm/pg-core';
import type { Wallpaper } from '../capabilities/creation/index.js';
import type { EraseContributor } from '../capabilities/deletion/index.js';
export const wallpaperIntents = pgTable(
  'wallpaper_intents',
  {
    id: text('id').primaryKey(),
    ownerNamespace: text('owner_namespace').notNull(),
    contributorId: text('contributor_id'),
    key: text('request_key'),
    assetId: text('asset_id'),
    state: jsonb('state').$type<Wallpaper>().notNull(),
  },
  (t) => [
    uniqueIndex('wallpaper_request_identity').on(t.ownerNamespace, t.contributorId, t.key),
    uniqueIndex('wallpaper_asset_identity').on(t.assetId),
    index('wallpaper_owner_creations').on(
      t.ownerNamespace,
      t.contributorId,
      sql`(${t.state}->>'createdAt') desc`,
      t.id.desc()
    ),
    check(
      'wallpaper_deleted_scrubbed',
      sql`((${t.state}->>'state') = 'deleted') = (${t.contributorId} IS NULL) AND (${t.contributorId} IS NULL) = (${t.key} IS NULL)`
    ),
  ]
);
/** A row fences its contributor until it expires, or for as long as the erasure is unfinished. */
export const contributorErasures = pgTable(
  'contributor_erasures',
  {
    commandId: text('command_id').primaryKey(),
    ownerNamespace: text('owner_namespace').notNull(),
    contributorId: text('contributor_id').notNull(),
    occurrence: jsonb('occurrence').$type<EraseContributor['occurrence']>().notNull(),
    deletedWallpapers: integer('deleted_wallpapers').notNull().default(0),
    completedAt: timestamp('completed_at', { withTimezone: true }),
    expiresAt: timestamp('expires_at', { withTimezone: true }),
    /** Set while the result still has to be sent. */
    resultDueAt: timestamp('result_due_at', { withTimezone: true }),
  },
  (t) => [
    index('contributor_erasures_contributor').on(t.ownerNamespace, t.contributorId),
    check(
      'contributor_erasures_completion',
      sql`(${t.completedAt} IS NULL) = (${t.expiresAt} IS NULL) AND (${t.completedAt} IS NOT NULL OR ${t.resultDueAt} IS NULL)`
    ),
  ]
);
export const workflowOutbox = pgTable(
  'wallpaper_workflow_outbox',
  {
    quarantineId: text('quarantine_id').notNull().default(sql`gen_random_uuid()`),
    notifiedAt: timestamp('notified_at', { withTimezone: true }),
    id: text('id').primaryKey(),
    wallpaperId: text('wallpaper_id')
      .notNull()
      .references(() => wallpaperIntents.id),
    destination: text('destination').notNull(),
    event: jsonb('event').$type<Readonly<Record<string, unknown>>>().notNull(),
    status: text('status').notNull().default('pending'),
    attempts: integer('attempts').notNull().default(0),
    availableAt: timestamp('available_at', { withTimezone: true }).notNull().defaultNow(),
    leaseId: text('lease_id'),
  },
  (t) => [
    index('wallpaper_outbox_due').on(t.status, t.availableAt),
    index('wallpaper_outbox_wallpaper').on(t.wallpaperId),
    check(
      'wallpaper_outbox_status',
      sql`${t.status} IN ('pending','leased','published','quarantined')`
    ),
  ]
);
export const workflowQuarantine = pgTable(
  'wallpaper_workflow_quarantine',
  {
    // Routing is derived from the validated retained envelope on insertion/backfill.
    applicationReference: text('application_reference'),
    assetId: text('asset_id'),
    notifiedAt: timestamp('notified_at', { withTimezone: true }),
    recoveredAt: timestamp('recovered_at', { withTimezone: true }),
    id: text('id').primaryKey(),
    payload: text('payload').notNull(),
    reason: text('reason').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('wallpaper_workflow_quarantine_reference')
      .on(t.applicationReference)
      .where(sql`${t.recoveredAt} IS NULL`),
    index('wallpaper_workflow_quarantine_asset').on(t.assetId).where(sql`${t.recoveredAt} IS NULL`),
  ]
);

export const sourceIntents = pgTable(
  'wallpaper_source_intents',
  {
    wallpaperId: text('wallpaper_id')
      .notNull()
      .references(() => wallpaperIntents.id),
    candidateId: text('candidate_id').notNull(),
    intentId: text('intent_id').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.wallpaperId, t.candidateId, t.intentId] }),
    check(
      'wallpaper_source_candidate_bound',
      sql`octet_length(${t.candidateId}) BETWEEN 1 AND 256`
    ),
    check('wallpaper_source_intent_bound', sql`octet_length(${t.intentId}) BETWEEN 1 AND 256`),
  ]
);
