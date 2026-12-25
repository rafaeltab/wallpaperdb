import type {
  ProfileCreatedEvent,
  ProfileDeletedEvent,
  ProfileUpdatedEvent,
} from '@wallpaperdb/events';
import type { ErasureTarget } from '../capabilities/erasure/index.js';
import type { PictureAttachment } from '../capabilities/picture-attachments/index.js';
import { sql } from 'drizzle-orm';
import {
  bigint,
  bigserial,
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  pgEnum,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

export const profiles = pgTable(
  'profiles',
  {
    id: text('id').primaryKey(),
    displayName: text('display_name').notNull(),
    handle: text('handle').notNull(),
    biographyMarkdown: text('biography_markdown').notNull().default(''),
    pictureAssetId: text('picture_asset_id'),
    version: integer('version').notNull().default(1),
    lastHandleChangedAt: timestamp('last_handle_changed_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [uniqueIndex('profiles_handle_lower_idx').on(sql`lower(${table.handle})`)]
);

// Handles are shared claims so future aliases and profiles cannot overlap.
export const handleClaims = pgTable(
  'handle_claims',
  {
    handle: text('handle').primaryKey(),
    profileId: text('profile_id')
      .notNull()
      .references(() => profiles.id),
    kind: text('kind').notNull(),
    claimGeneration: bigserial('claim_generation', { mode: 'number' }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp('expires_at', { withTimezone: true }),
  },
  (table) => [
    index('handle_claims_profile_id_idx').on(table.profileId),
    index('handle_claims_due_expiry_idx')
      .on(table.expiresAt, table.handle)
      .where(sql`${table.kind} = 'alias' and ${table.expiresAt} is not null`),
    uniqueIndex('handle_claims_handle_lower_idx').on(sql`lower(${table.handle})`),
  ]
);

export const outboxEvents = pgTable(
  'outbox_events',
  {
    id: text('id').primaryKey(),
    subject: text('subject').notNull(),
    aggregateId: text('aggregate_id').notNull(),
    payload: jsonb('payload')
      .$type<ProfileCreatedEvent | ProfileUpdatedEvent | ProfileDeletedEvent>()
      .notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    publishedAt: timestamp('published_at', { withTimezone: true }),
    traceParent: text('trace_parent'),
    traceState: text('trace_state'),
  },
  (table) => [
    index('outbox_events_unpublished_idx').on(table.publishedAt),
    index('outbox_events_profile_history_idx').on(table.aggregateId, table.createdAt),
    // PostgreSQL uses this index only while its condition matches the Handle history query's.
    index('outbox_events_handle_history_idx')
      .on(table.aggregateId, table.createdAt)
      .where(
        sql`${table.subject} = 'profile.created' or (${table.subject} = 'profile.updated' and ${table.payload}->'change'->>'type' in ('handle-changed', 'alias-expiry-scheduled', 'alias-expired', 'alias-reactivated'))`
      ),
    index('outbox_events_profile_cleanup_idx')
      .on(table.createdAt, table.id)
      .where(
        sql`${table.publishedAt} is not null and ${table.subject} in ('profile.created', 'profile.updated')`
      ),
  ]
);

export type Profile = typeof profiles.$inferSelect;
export type NewProfile = typeof profiles.$inferInsert;

export const pictureImportStatus = pgEnum('picture_import_status', [
  'pending',
  'retrying',
  'complete',
]);
export const profilePictureImports = pgTable(
  'profile_picture_imports',
  {
    profileId: text('profile_id')
      .primaryKey()
      .references(() => profiles.id),
    sourceUrl: text('source_url'),
    status: pictureImportStatus('status').notNull().default('pending'),
    attempts: integer('attempts').notNull().default(0),
    nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }).notNull().defaultNow(),
    leaseUntil: timestamp('lease_until', { withTimezone: true }),
    leaseToken: text('lease_token'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('profile_picture_imports_due_idx')
      .on(table.nextAttemptAt, table.profileId)
      .where(sql`${table.status} != 'complete'`),
  ]
);
export type ProfilePictureImport = typeof profilePictureImports.$inferSelect;
export type NewProfilePictureImport = typeof profilePictureImports.$inferInsert;

// A successfully uploaded Wallpaper is published. Ownership is immutable in the
// current event contract; no Profile FK because upload may precede lazy creation.
export const wallpaperOwnership = pgTable('wallpaper_ownership', {
  wallpaperId: text('wallpaper_id').primaryKey(),
  profileId: text('profile_id').notNull(),
});
export type WallpaperOwnership = typeof wallpaperOwnership.$inferSelect;
export type NewWallpaperOwnership = typeof wallpaperOwnership.$inferInsert;

export const pictureAssetCapabilities = pgTable(
  'picture_asset_capabilities',
  {
    assetId: text('asset_id').primaryKey(),
    revision: bigint('revision', { mode: 'bigint' }).notNull(),
    terminal: boolean('terminal').notNull().default(false),
    hdrFormat: text('hdr_format'),
    hdrMotion: text('hdr_motion'),
    hdrGamut: text('hdr_gamut'),
  },
  (table) => [
    check('picture_asset_capabilities_revision_positive', sql`${table.revision} > 0`),
    check(
      'picture_asset_capabilities_hdr_format_valid',
      sql`${table.hdrFormat} IS NULL OR ${table.hdrFormat} IN ('avif', 'jpg', 'png', 'webp')`
    ),
    check(
      'picture_asset_capabilities_hdr_motion_valid',
      sql`${table.hdrMotion} IS NULL OR ${table.hdrMotion} IN ('static', 'animated')`
    ),
    check(
      'picture_asset_capabilities_hdr_gamut_valid',
      sql`${table.hdrGamut} IS NULL OR ${table.hdrGamut} IN ('srgb', 'p3', 'rec2020')`
    ),
    check(
      'picture_asset_capabilities_hdr_tuple_complete',
      sql`(${table.hdrFormat} IS NULL AND ${table.hdrMotion} IS NULL AND ${table.hdrGamut} IS NULL) OR (${table.hdrFormat} IS NOT NULL AND ${table.hdrMotion} IS NOT NULL AND ${table.hdrGamut} IS NOT NULL)`
    ),
    check(
      'picture_asset_capabilities_terminal_clears_hdr',
      sql`NOT ${table.terminal} OR (${table.hdrFormat} IS NULL AND ${table.hdrMotion} IS NULL AND ${table.hdrGamut} IS NULL)`
    ),
  ]
);

export const pictureAttachmentIntents = pgTable(
  'picture_attachment_intents',
  {
    id: text('id').primaryKey(),
    // Null once the Profile is erased and only the Asset's deletion remains.
    profileId: text('profile_id').references(() => profiles.id),
    key: text('request_key').notNull(),
    assetId: text('asset_id'),
    state: jsonb('state').$type<PictureAttachment>().notNull(),
  },
  (t) => [
    uniqueIndex('picture_attachment_request_identity').on(
      t.profileId,
      t.key,
      sql`(${t.state}->>'expectedVersion')`
    ),
    uniqueIndex('picture_attachment_asset_identity').on(t.assetId),
  ]
);
export const attachmentOutbox = pgTable(
  'picture_attachment_outbox',
  {
    id: text('id').primaryKey(),
    attachmentId: text('attachment_id')
      .notNull()
      .references(() => pictureAttachmentIntents.id),
    destination: text('destination').notNull(),
    event: jsonb('event').$type<Readonly<Record<string, unknown>>>().notNull(),
    status: text('status').notNull().default('pending'),
    attempts: integer('attempts').notNull().default(0),
    availableAt: timestamp('available_at', { withTimezone: true }).notNull().defaultNow(),
    leaseId: text('lease_id'),
    quarantineId: text('quarantine_id').notNull().default(sql`gen_random_uuid()`),
    notifiedAt: timestamp('notified_at', { withTimezone: true }),
  },
  (t) => [
    index('picture_attachment_outbox_due').on(t.status, t.availableAt),
    index('picture_attachment_outbox_attachment').on(t.attachmentId),
    check(
      'picture_attachment_outbox_status',
      sql`${t.status} IN ('pending','leased','published','quarantined')`
    ),
  ]
);
export const attachmentQuarantine = pgTable(
  'picture_attachment_quarantine',
  {
    // Routing is derived from the validated retained envelope on insertion/backfill.
    applicationReference: text('application_reference'),
    assetId: text('asset_id'),
    id: text('id').primaryKey(),
    payload: text('payload').notNull(),
    reason: text('reason').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    notifiedAt: timestamp('notified_at', { withTimezone: true }),
    recoveredAt: timestamp('recovered_at', { withTimezone: true }),
  },
  (t) => [
    index('picture_attachment_quarantine_reference')
      .on(t.applicationReference)
      .where(sql`${t.recoveredAt} IS NULL`),
    index('picture_attachment_quarantine_asset').on(t.assetId).where(sql`${t.recoveredAt} IS NULL`),
  ]
);

export const pictureAttachmentSlots = pgTable('picture_attachment_slots', {
  profileId: text('profile_id')
    .primaryKey()
    .references(() => profiles.id),
  intentId: text('intent_id')
    .notNull()
    .references(() => pictureAttachmentIntents.id),
});

export const attachmentSourceIntents = pgTable(
  'picture_attachment_source_intents',
  {
    attachmentId: text('attachment_id')
      .notNull()
      .references(() => pictureAttachmentIntents.id),
    candidateId: text('candidate_id').notNull(),
    intentId: text('intent_id').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.attachmentId, t.candidateId, t.intentId] }),
    check(
      'picture_attachment_candidate_bound',
      sql`octet_length(${t.candidateId}) BETWEEN 1 AND 256`
    ),
    check('picture_attachment_intent_bound', sql`octet_length(${t.intentId}) BETWEEN 1 AND 256`),
  ]
);

/** Names nobody. */
export const erasureReceipts = pgTable(
  'erasure_receipts',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    deletedWallpapers: integer('deleted_wallpapers'),
    assetsWithdrawn: boolean('assets_withdrawn').notNull().default(false),
    identityDeleted: boolean('identity_deleted').notNull().default(false),
    completedAt: timestamp('completed_at', { withTimezone: true }),
  },
  (t) => [index('erasure_receipts_completed_idx').on(t.completedAt)]
);

export const erasureReceiptTokens = pgTable(
  'erasure_receipt_tokens',
  {
    /** The token itself is never stored. */
    hash: text('hash').primaryKey(),
    receiptId: uuid('receipt_id')
      .notNull()
      .references(() => erasureReceipts.id, { onDelete: 'cascade' }),
    sequence: bigserial('sequence', { mode: 'number' }).notNull(),
  },
  (t) => [index('erasure_receipt_tokens_receipt_idx').on(t.receiptId, t.sequence)]
);

// Outlives the Profile, so it has no foreign key.
export const profileErasures = pgTable(
  'profile_erasures',
  {
    profileId: text('profile_id').primaryKey(),
    attempts: integer('attempts').notNull().default(0),
    nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }).notNull(),
    /** Set once the identity is deleted. A replica from before the saga can also set this, so only
     * the receipt says whether the saga went on. */
    expiresAt: timestamp('expires_at', { withTimezone: true }),
    startedAt: timestamp('started_at', { withTimezone: true }).notNull().defaultNow(),
    /** When the next ledger entry is due. Null once the closing entry is stored. */
    ledgerDueAt: timestamp('ledger_due_at', { withTimezone: true }).defaultNow(),
    /** Null until the first ledger entry is stored. */
    recordedAt: timestamp('recorded_at', { withTimezone: true }),
    // Without a default, a replica from before the saga cannot start an erasure that never finishes.
    receiptId: uuid('receipt_id')
      .notNull()
      .references(() => erasureReceipts.id),
  },
  (t) => [
    index('profile_erasures_due_idx').on(t.nextAttemptAt),
    index('profile_erasures_expiry_idx').on(t.expiresAt),
    index('profile_erasures_ledger_idx').on(t.ledgerDueAt),
    index('profile_erasures_receipt_idx').on(t.receiptId),
  ]
);

/** Commands that Wallpaper or Asset has not confirmed. */
export const erasureCommands = pgTable(
  'erasure_commands',
  {
    id: text('id').primaryKey(),
    profileId: text('profile_id')
      .notNull()
      .references(() => profileErasures.profileId),
    target: text('target').$type<ErasureTarget>().notNull(),
    attempts: integer('attempts').notNull().default(0),
    nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }).notNull(),
    traceParent: text('trace_parent'),
    traceState: text('trace_state'),
  },
  (t) => [
    index('erasure_commands_due_idx').on(t.nextAttemptAt),
    index('erasure_commands_profile_idx').on(t.profileId),
    check('erasure_commands_target', sql`${t.target} IN ('wallpapers','assets')`),
  ]
);

/** Keeps a late publication from restoring the ownership of a deleted Wallpaper. */
export const deletedWallpapers = pgTable(
  'deleted_wallpapers',
  {
    wallpaperId: text('wallpaper_id').primaryKey(),
    deletedAt: timestamp('deleted_at', { withTimezone: true }).notNull(),
  },
  (t) => [index('deleted_wallpapers_deleted_idx').on(t.deletedAt)]
);
