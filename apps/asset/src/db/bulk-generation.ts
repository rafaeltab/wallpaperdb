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
