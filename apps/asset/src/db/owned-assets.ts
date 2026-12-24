import { sql } from 'drizzle-orm';
import {
  bigint,
  check,
  index,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
} from 'drizzle-orm/pg-core';

export const ownedAssets = pgTable(
  'owned_assets',
  {
    id: text('id').primaryKey(),
    applicationId: text('application_id').notNull(),
    deletedAt: timestamp('deleted_at', { withTimezone: true }),
    assetType: text('asset_type').notNull(),
    ownerNamespace: text('owner_namespace').notNull(),
    /** Null exactly when the Asset is deleted; the rest of the row is the permanent fence. */
    ownerSubject: text('owner_subject'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    /** Creation order; a bulk generation plan's population ends at its high-water mark. */
    position: bigint('position', { mode: 'number' }).generatedAlwaysAsIdentity().notNull(),
  },
  (table) => [
    uniqueIndex('owned_assets_position').on(table.position),
    index('owned_assets_type_position').on(table.assetType, table.position),
    index('owned_assets_live_owner_position')
      .on(table.ownerNamespace, table.ownerSubject, table.position)
      .where(sql`${table.deletedAt} IS NULL`),
    check('owned_assets_application_id', sql`${table.applicationId} ~ '^[A-Za-z0-9_-]{1,64}$'`),
    check('owned_assets_type', sql`${table.assetType} ~ '^[A-Za-z0-9_-]{1,64}$'`),
    check('owned_assets_namespace', sql`octet_length(${table.ownerNamespace}) BETWEEN 1 AND 256`),
    check('owned_assets_subject', sql`octet_length(${table.ownerSubject}) BETWEEN 1 AND 256`),
    check(
      'owned_assets_live_owner',
      sql`(${table.deletedAt} IS NULL) = (${table.ownerSubject} IS NOT NULL)`
    ),
  ]
);

export const assetCommands = pgTable(
  'asset_commands',
  {
    applicationId: text('application_id').notNull(),
    commandId: text('command_id').notNull(),
    /** Never contains the owner, so forgetting one leaves replay comparison intact. */
    canonical: text('canonical').notNull(),
    /** Known only while the Asset this command created is live. */
    ownerSubject: text('owner_subject'),
    result: jsonb('result').notNull(),
    completedAt: timestamp('completed_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.applicationId, table.commandId] }),
    index('asset_commands_owned_asset')
      .on(sql`(${table.result}->>'assetId')`)
      .where(sql`${table.ownerSubject} IS NOT NULL`),
    index('asset_commands_completed').on(table.completedAt),
    check('asset_commands_identity', sql`octet_length(${table.commandId}) BETWEEN 1 AND 128`),
  ]
);

/** Owners whose Assets can't be created until the fence expires, with the command that last erased
 * each one. Cleanup removes expired fences. */
export const erasedOwners = pgTable(
  'erased_owners',
  {
    ownerNamespace: text('owner_namespace').notNull(),
    ownerSubject: text('owner_subject').notNull(),
    applicationId: text('application_id').notNull(),
    commandId: text('command_id').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.ownerNamespace, table.ownerSubject] }),
    uniqueIndex('erased_owners_command').on(table.applicationId, table.commandId),
    index('erased_owners_expiry').on(table.expiresAt),
  ]
);
