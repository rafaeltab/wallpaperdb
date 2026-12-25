import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

export const assetConfiguration = pgTable(
  'asset_configuration',
  {
    id: integer('id').primaryKey(),
    revision: text('revision').notNull(),
    /** Activated materialization revision and normalized target identities per Asset type. */
    materializationRevision: text('materialization_revision'),
    materializationTargets:
      jsonb('materialization_targets').$type<Readonly<Record<string, readonly string[]>>>(),
  },
  (table) => [check('asset_configuration_singleton', sql`${table.id} = 1`)]
);
export const assetResultOutbox = pgTable(
  'asset_result_outbox',
  {
    id: text('id').primaryKey(),
    context: jsonb('context')
      .notNull()
      .$type<import('../capabilities/lifecycle/index.js').CommandContext>(),
    applicationId: text('application_id').notNull(),
    commandId: text('command_id').notNull(),
    payloadDigest: text('payload_digest').notNull(),
    result: jsonb('result').notNull(),
    occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull().defaultNow(),
    status: text('status').notNull().default('pending'),
    attempts: integer('attempts').notNull().default(0),
    availableAt: timestamp('available_at', { withTimezone: true }).notNull().defaultNow(),
    leaseId: text('lease_id'),
    notifiedAt: timestamp('notified_at', { withTimezone: true }),
    notificationOccurrence: uuid('notification_occurrence').notNull().defaultRandom(),
  },
  (table) => [
    index('asset_result_outbox_ready').on(table.status, table.availableAt),
    // Claim order, so a claim reads the oldest rows instead of sorting the whole backlog.
    index('asset_result_outbox_unpublished')
      .on(table.occurredAt)
      .where(sql`${table.status} IN ('pending', 'publishing')`),
    // Keeps the search for expired leases off the backlog while table statistics are stale.
    index('asset_result_outbox_leased')
      .on(table.availableAt)
      .where(sql`${table.status} = 'publishing'`),
    check(
      'asset_result_outbox_status',
      sql`${table.status} IN ('pending', 'publishing', 'published', 'quarantined')`
    ),
    check('asset_result_outbox_attempts', sql`${table.attempts} >= 0`),
  ]
);

type SourceState = import('../capabilities/sources/index.js').SourceState;
type StoredSourceState = Omit<SourceState, 'asset'> & {
  readonly asset: Omit<SourceState['asset'], 'owner'> & {
    /** The subject is null once the Asset is deleted. */
    readonly owner: { readonly namespace: string; subject: string | null };
  };
};
/** One serialization boundary per owned Asset, independent of legacy catalogue rows. */
export const assetSourceState = pgTable(
  'asset_source_state',
  {
    assetId: text('asset_id').primaryKey(),
    state: jsonb('state').notNull().$type<StoredSourceState>(),
    /** The processing support the Asset was last compared with. Empty while an announcement is
     * owed, as it is for every Asset from before announcements existed. */
    announcedSupport: text('announced_support').notNull().default(''),
    /** Digest of the last announced snapshot without its revision. */
    announcedContent: text('announced_content'),
  },
  (table) => [index('asset_source_state_announced_support').on(table.announcedSupport)]
);
/** Accepted identities can only be inserted. Conflicting replay never updates facts. */
/** Retained replay/status records are independent of active Source state. */
export const sourceCandidates = pgTable(
  'source_candidates',
  {
    assetId: text('asset_id').notNull(),
    candidateId: text('candidate_id').notNull(),
    idempotencyKey: text('idempotency_key').notNull(),
    position: bigint('position', { mode: 'number' }).generatedAlwaysAsIdentity().notNull(),
    sourceId: text('source_id').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    terminal: boolean('terminal').notNull(),
    candidate: jsonb('candidate')
      .notNull()
      .$type<import('../capabilities/sources/index.js').Candidate>(),
  },
  (table) => [
    primaryKey({ columns: [table.assetId, table.candidateId] }),
    uniqueIndex('source_candidates_replay').on(table.assetId, table.idempotencyKey),
    index('source_candidates_page').on(table.assetId, table.position),
    index('source_candidates_pending')
      .on(table.assetId, table.expiresAt)
      .where(sql`NOT ${table.terminal}`),
    index('source_candidates_source').on(table.assetId, table.sourceId),
  ]
);

export const immutableSources = pgTable(
  'immutable_sources',
  {
    id: text('id').primaryKey(),
    assetId: text('asset_id').notNull(),
    facts: jsonb('facts').notNull().$type<import('../capabilities/sources/index.js').SourceFacts>(),
    layout: text('layout').notNull(),
    evidenceExpiresAt: timestamp('evidence_expires_at', { withTimezone: true }),
  },
  (table) => [
    index('immutable_sources_retired_expiry')
      .on(table.evidenceExpiresAt)
      .where(sql`${table.evidenceExpiresAt} IS NOT NULL`),
    index('immutable_sources_asset').on(table.assetId),
    check('immutable_sources_layout', sql`${table.layout} = 'asset-layout-1'`),
  ]
);
export const sourceAcceptanceOutbox = pgTable(
  'source_acceptance_outbox',
  {
    id: text('id').primaryKey(),
    confirmation: jsonb('confirmation')
      .notNull()
      .$type<import('../capabilities/sources/index.js').SourceConfirmation>(),
    occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull().defaultNow(),
    status: text('status').notNull().default('pending'),
    attempts: integer('attempts').notNull().default(0),
    availableAt: timestamp('available_at', { withTimezone: true }).notNull().defaultNow(),
    leaseId: text('lease_id'),
    notifiedAt: timestamp('notified_at', { withTimezone: true }),
    quarantineId: text('quarantine_id').notNull().default(sql`gen_random_uuid()`),
  },
  (table) => [
    // Claim order, so a claim reads the oldest rows instead of the published history.
    index('source_acceptance_outbox_unpublished')
      .on(table.occurredAt)
      .where(sql`${table.status} IN ('pending', 'publishing')`),
    index('source_acceptance_outbox_leased')
      .on(table.availableAt)
      .where(sql`${table.status} = 'publishing'`),
    index('source_acceptance_outbox_unnotified')
      .on(table.id)
      .where(sql`${table.status} = 'quarantined' AND ${table.notifiedAt} IS NULL`),
  ]
);

/** Durable local responsibilities, not a public delivery event contract. The
 * compact terminal fence in owned_assets survives completion and byte expiry. */
export const assetDeletions = pgTable('asset_deletions', {
  assetId: text('asset_id').primaryKey(),
  deletedAt: timestamp('deleted_at', { withTimezone: true }).notNull(),
  sourceSetRevision: text('source_set_revision').notNull(),
  deliveryRevision: text('delivery_revision').notNull(),
  evidenceExpiresAt: timestamp('evidence_expires_at', { withTimezone: true }).notNull(),
  cleanupPending: boolean('cleanup_pending').notNull().default(true),
});

/** Exact identities remain as compact replay fences after their image facts are
 * purged. A null deadline is a current Source, never eligible for reclamation. */
export const sourceCleanup = pgTable(
  'source_cleanup',
  {
    id: text('id').primaryKey(),
    assetId: text('asset_id').notNull(),
    applicationId: text('application_id').notNull(),
    /** The deleted Asset's former owner, kept only until this target is reclaimed. */
    ownerSubject: text('owner_subject'),
    context: jsonb('context').$type<import('../capabilities/lifecycle/index.js').CommandContext>(),
    target: jsonb('target')
      .notNull()
      .$type<import('../capabilities/cleanup/index.js').CleanupTarget>(),
    dueAt: timestamp('due_at', { withTimezone: true }),
    status: text('status').notNull().default('pending'),
    attempts: integer('attempts').notNull().default(0),
    availableAt: timestamp('available_at', { withTimezone: true }).notNull().defaultNow(),
    leaseId: text('lease_id'),
    notifiedAt: timestamp('notified_at', { withTimezone: true }),
    notificationId: text('notification_id').notNull().default(sql`gen_random_uuid()::text`),
  },
  (table) => [
    index('source_cleanup_ready').on(table.status, table.dueAt, table.availableAt),
    index('source_cleanup_asset').on(table.assetId),
    index('source_cleanup_owner')
      .on(table.ownerSubject)
      .where(sql`${table.ownerSubject} IS NOT NULL`),
    check(
      'source_cleanup_status',
      sql`${table.status} IN ('pending', 'reclaiming', 'completed', 'quarantined')`
    ),
    check('source_cleanup_attempts', sql`${table.attempts} >= 0`),
    check(
      'source_cleanup_reclaimed_owner',
      sql`${table.status} <> 'completed' OR ${table.ownerSubject} IS NULL`
    ),
  ]
);

/** Finite, non-renewable read protection is independent of serving authority. */
export const sourceReads = pgTable(
  'source_reads',
  {
    id: text('id').primaryKey(),
    assetId: text('asset_id').notNull(),
    sourceId: text('source_id').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  },
  (table) => [
    index('source_reads_identity').on(table.assetId, table.sourceId, table.expiresAt),
    index('source_reads_expiry').on(table.expiresAt),
  ]
);

/** Supplementary Inspection responsibility and the latest usable facts for one immutable
 * Source. Acceptance inserts it with membership; completion compares the claim lease and
 * current membership under the Asset lock. Reinspection keeps facts until invalidated. */
export const sourceInspections = pgTable(
  'source_inspections',
  {
    sourceId: text('source_id').primaryKey(),
    assetId: text('asset_id').notNull(),
    applicationId: text('application_id').notNull(),
    context: jsonb('context').$type<import('../capabilities/lifecycle/index.js').CommandContext>(),
    status: text('status').notNull().default('pending'),
    facts: jsonb('facts').$type<import('../capabilities/inspection/index.js').SupplementaryFacts>(),
    attempts: integer('attempts').notNull().default(0),
    availableAt: timestamp('available_at', { withTimezone: true }).notNull().defaultNow(),
    leaseId: text('lease_id'),
    notifiedAt: timestamp('notified_at', { withTimezone: true }),
    notificationId: text('notification_id').notNull().default(sql`gen_random_uuid()::text`),
  },
  (table) => [
    index('source_inspections_ready').on(table.status, table.availableAt),
    // Claim order, so a claim reads the oldest due rows instead of sorting the whole backlog.
    index('source_inspections_due')
      .on(table.availableAt, table.sourceId)
      .where(sql`${table.status} IN ('pending', 'inspecting')`),
    index('source_inspections_asset').on(table.assetId),
    check(
      'source_inspections_status',
      sql`${table.status} IN ('pending', 'inspecting', 'inspected', 'uninspectable', 'quarantined', 'obsolete')`
    ),
    check('source_inspections_attempts', sql`${table.attempts} >= 0`),
  ]
);
export const materializedRenditions = pgTable(
  'materialized_renditions',
  {
    id: text('id').primaryKey(),
    assetId: text('asset_id').notNull(),
    sourceId: text('source_id').notNull(),
    sourceDigest: text('source_digest').notNull(),
    profileRevision: text('profile_revision').notNull(),
    facts: jsonb('facts')
      .notNull()
      .$type<import('../capabilities/sources/index.js').RenditionProcessingFacts>(),
    /** Null for rows recorded before provenance existed; those are never eligible. */
    provenance:
      jsonb('provenance').$type<
        import('../capabilities/sources/index.js').MaterializedProvenance
      >(),
    recordedAt: timestamp('recorded_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('materialized_renditions_asset').on(table.assetId),
    check('materialized_renditions_id', sql`${table.id} ~ '^[a-f0-9]{64}$'`),
  ]
);

/** Target reconciliation responsibility for one Asset. Source acceptance schedules it by
 * advancing `generation`, so a run that started before the newest schedule does not finish it.
 * Claims are leased; exhausted runs quarantine until deliberate recovery. */
export const materializationJobs = pgTable(
  'materialization_jobs',
  {
    assetId: text('asset_id').primaryKey(),
    applicationId: text('application_id').notNull(),
    context: jsonb('context').$type<import('../capabilities/lifecycle/index.js').CommandContext>(),
    status: text('status').notNull().default('pending'),
    generation: integer('generation').notNull().default(1),
    attempts: integer('attempts').notNull().default(0),
    availableAt: timestamp('available_at', { withTimezone: true }).notNull().defaultNow(),
    leaseId: text('lease_id'),
    /** Materialization revision of the latest finished evaluation. */
    revision: text('revision'),
    notifiedAt: timestamp('notified_at', { withTimezone: true }),
    notificationId: text('notification_id').notNull().default(sql`gen_random_uuid()::text`),
  },
  (table) => [
    index('materialization_jobs_ready').on(table.status, table.availableAt),
    check(
      'materialization_jobs_status',
      sql`${table.status} IN ('pending', 'running', 'completed', 'quarantined', 'obsolete')`
    ),
    check('materialization_jobs_attempts', sql`${table.attempts} >= 0`),
    check('materialization_jobs_generation', sql`${table.generation} >= 1`),
  ]
);
/** The latest reported outcome of each configured target of an Asset. */
export const materializationOutcomes = pgTable(
  'materialization_outcomes',
  {
    assetId: text('asset_id').notNull(),
    target: text('target').notNull(),
    revision: text('revision').notNull(),
    kind: text('kind').notNull(),
    reason: text('reason'),
    sourceId: text('source_id'),
    materializedId: text('materialized_id'),
    recordedAt: timestamp('recorded_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.assetId, table.target] }),
    check(
      'materialization_outcomes_kind',
      sql`${table.kind} IN ('materialized', 'source', 'inapplicable', 'unqualified', 'failed')`
    ),
  ]
);
/** Output whose bytes may be written before its record, until it is recorded or its bytes are
 * fenced, so a refused or abandoned record never orphans them. */
export const materializationWrites = pgTable(
  'materialization_writes',
  {
    assetId: text('asset_id').notNull(),
    materializedId: text('materialized_id').notNull(),
    sourceId: text('source_id').notNull(),
    startedAt: timestamp('started_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [primaryKey({ columns: [table.assetId, table.materializedId] })]
);
export {
  bulkGenerationPlans,
  bulkGenerationPlanTargets,
  bulkGenerationRequests,
  bulkGenerationRunFiles,
  bulkGenerationRuns,
} from './bulk-generation.js';
export { analysisInputs } from './analysis-inputs.js';
export {
  announcedCapabilities,
  capabilityAnnouncements,
  capabilitySupport,
} from './capability-announcements.js';
export { assetCommands, erasedOwners, ownedAssets } from './owned-assets.js';
