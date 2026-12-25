import type { ProfileCreatedEvent, ProfileUpdatedEvent } from '@wallpaperdb/events';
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
    payload: jsonb('payload').$type<ProfileCreatedEvent | ProfileUpdatedEvent>().notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    publishedAt: timestamp('published_at', { withTimezone: true }),
    traceParent: text('trace_parent'),
    traceState: text('trace_state'),
  },
  (table) => [
    index('outbox_events_unpublished_idx').on(table.publishedAt),
    index('outbox_events_profile_history_idx').on(table.aggregateId, table.createdAt),
    index('outbox_events_profile_cleanup_idx')
      .on(table.createdAt, table.id)
      .where(
        sql`${table.publishedAt} is not null and ${table.subject} in ('profile.created', 'profile.updated')`
      ),
  ]
);

export type Profile = typeof profiles.$inferSelect;
export type NewProfile = typeof profiles.$inferInsert;

export const pictureAssetState = pgEnum('picture_asset_state', [
  'staged',
  'active',
  'retired',
  'uploading',
  'deleting',
]);
export const profilePictureAssets = pgTable(
  'profile_picture_assets',
  {
    id: text('id').primaryKey(),
    profileId: text('profile_id')
      .notNull()
      .references(() => profiles.id),
    storageBucket: text('storage_bucket').notNull(),
    storageKey: text('storage_key').notNull(),
    mimeType: text('mime_type').$type<'image/webp'>().notNull(),
    width: integer('width').notNull(),
    height: integer('height').notNull(),
    fileSizeBytes: integer('file_size_bytes').notNull(),
    state: pictureAssetState('state').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    retiredAt: timestamp('retired_at', { withTimezone: true }),
    expiresAt: timestamp('expires_at', { withTimezone: true }),
    uploadLeaseUntil: timestamp('upload_lease_until', { withTimezone: true }),
  },
  (table) => [index('profile_picture_assets_cleanup_idx').on(table.expiresAt, table.id)]
);
export type ProfilePictureAsset = typeof profilePictureAssets.$inferSelect;
export type NewProfilePictureAsset = typeof profilePictureAssets.$inferInsert;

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
    profileId: text('profile_id')
      .notNull()
      .references(() => profiles.id),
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
