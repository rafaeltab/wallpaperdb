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
} from 'drizzle-orm/pg-core';

/** A durable bulk generation plan, bound to its materialization revision and population
 * high-water mark. Planning is leased and summarizes the population after `cursor`. */
export const bulkGenerationPlans = pgTable(
  'bulk_generation_plans',
  {
    id: text('id').primaryKey(),
    revision: text('revision').notNull(),
    scope: jsonb('scope')
      .notNull()
      .$type<import('../capabilities/bulk-generation/index.js').PlanScope>(),
    highWaterMark: bigint('high_water_mark', { mode: 'number' }).notNull(),
    state: text('state').notNull().default('planning'),
    cursor: bigint('cursor', { mode: 'number' }).notNull().default(0),
    assets: integer('assets').notNull().default(0),
    leaseId: text('lease_id'),
    availableAt: timestamp('available_at', { withTimezone: true }).notNull().defaultNow(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    plannedAt: timestamp('planned_at', { withTimezone: true }),
  },
  (table) => [
    index('bulk_generation_plans_ready').on(table.state, table.availableAt),
    check('bulk_generation_plans_state', sql`${table.state} IN ('planning', 'planned')`),
    check('bulk_generation_plans_cursor', sql`${table.cursor} <= ${table.highWaterMark}`),
  ]
);
/** Target summaries of a plan's population. */
export const bulkGenerationPlanTargets = pgTable(
  'bulk_generation_plan_targets',
  {
    planId: text('plan_id')
      .notNull()
      .references(() => bulkGenerationPlans.id),
    assetType: text('asset_type').notNull(),
    target: text('target').notNull(),
    configured: boolean('configured').notNull(),
    applicable: integer('applicable').notNull().default(0),
    new: integer('new').notNull().default(0),
    unchanged: integer('unchanged').notNull().default(0),
    retired: integer('retired').notNull().default(0),
  },
  (table) => [
    primaryKey({ columns: [table.planId, table.assetType, table.target] }),
    check(
      'bulk_generation_plan_targets_applicable',
      sql`${table.applicable} = ${table.new} + ${table.unchanged}`
    ),
  ]
);
/** Idempotency records of bulk generation mutations: an equal replay names the same resource. */
export const bulkGenerationRequests = pgTable(
  'bulk_generation_requests',
  {
    idempotencyKey: text('idempotency_key').primaryKey(),
    request: text('request').notNull(),
    resourceId: text('resource_id').notNull(),
  },
  (table) => [
    check(
      'bulk_generation_requests_key',
      sql`octet_length(${table.idempotencyKey}) BETWEEN 1 AND 128`
    ),
  ]
);
/** A run of one started plan. `cursor` is the last population position it dispatched or skipped;
 * `exhausted` means it dispatched every page. Execution is leased. */
export const bulkGenerationRuns = pgTable(
  'bulk_generation_runs',
  {
    id: text('id').primaryKey(),
    planId: text('plan_id')
      .notNull()
      .references(() => bulkGenerationPlans.id),
    revision: text('revision').notNull(),
    scope: jsonb('scope')
      .notNull()
      .$type<import('../capabilities/bulk-generation/index.js').PlanScope>(),
    highWaterMark: bigint('high_water_mark', { mode: 'number' }).notNull(),
    state: text('state').notNull().default('planned'),
    cursor: bigint('cursor', { mode: 'number' }).notNull().default(0),
    exhausted: boolean('exhausted').notNull().default(false),
    assets: integer('assets').notNull(),
    dispatched: integer('dispatched').notNull().default(0),
    skipped: integer('skipped').notNull().default(0),
    completed: integer('completed').notNull().default(0),
    failed: integer('failed').notNull().default(0),
    leaseId: text('lease_id'),
    availableAt: timestamp('available_at', { withTimezone: true }).notNull().defaultNow(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    finishedAt: timestamp('finished_at', { withTimezone: true }),
  },
  (table) => [
    uniqueIndex('bulk_generation_runs_plan').on(table.planId),
    index('bulk_generation_runs_ready').on(table.state, table.availableAt),
    check(
      'bulk_generation_runs_state',
      sql`${table.state} IN ('planned', 'running', 'pausing', 'paused', 'needs-replan', 'completed', 'completed-with-failures')`
    ),
    check('bulk_generation_runs_cursor', sql`${table.cursor} <= ${table.highWaterMark}`),
    check(
      'bulk_generation_runs_settled',
      sql`${table.completed} + ${table.failed} <= ${table.dispatched}`
    ),
  ]
);
/** A file of a run: one Asset whose per-Asset generation the run scheduled at `generation`. */
export const bulkGenerationRunFiles = pgTable(
  'bulk_generation_run_files',
  {
    runId: text('run_id')
      .notNull()
      .references(() => bulkGenerationRuns.id),
    assetId: text('asset_id').notNull(),
    applicationId: text('application_id').notNull(),
    generation: integer('generation').notNull(),
    status: text('status').notNull().default('running'),
    failure:
      jsonb('failure').$type<import('../capabilities/bulk-generation/index.js').FileFailure>(),
    dispatchedAt: timestamp('dispatched_at', { withTimezone: true }).notNull().defaultNow(),
    settledAt: timestamp('settled_at', { withTimezone: true }),
    notifiedAt: timestamp('notified_at', { withTimezone: true }),
    notificationId: text('notification_id').notNull().default(sql`gen_random_uuid()::text`),
  },
  (table) => [
    primaryKey({ columns: [table.runId, table.assetId] }),
    index('bulk_generation_run_files_status').on(table.runId, table.status, table.dispatchedAt),
    index('bulk_generation_run_files_unnotified')
      .on(table.settledAt)
      .where(sql`${table.status} = 'failed' AND ${table.notifiedAt} IS NULL`),
    check(
      'bulk_generation_run_files_status',
      sql`${table.status} IN ('running', 'completed', 'failed')`
    ),
    check(
      'bulk_generation_run_files_failure',
      sql`(${table.status} = 'failed') = (${table.failure} IS NOT NULL)`
    ),
  ]
);
