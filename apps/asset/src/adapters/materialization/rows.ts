import { z } from 'zod';
import type {
  MaterializationWork,
  Settlement,
  TargetReport,
} from '../../capabilities/materialization/index.js';
import type { materializationJobs, materializationOutcomes } from '../../db/schema.js';

const outcomeSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('materialized'), sourceId: z.string(), materializedId: z.string() }),
  z.object({ kind: z.literal('source'), sourceId: z.string() }),
  z.object({
    kind: z.literal('inapplicable'),
    reason: z.enum([
      'no-full-frame-source',
      'no-qualified-path',
      'source-uninspectable',
      'inspection-failed',
      'source-withdrawn',
      'gif-fractional-alpha',
      'gif-precision',
    ]),
  }),
  z.object({
    kind: z.literal('unqualified'),
    reason: z.enum(['hdr', 'encoding', 'motion', 'depth']),
  }),
  z.object({
    kind: z.literal('failed'),
    reason: z.enum(['output-limit-exceeded', 'output-mismatch', 'identity-conflict', 'processing']),
  }),
]);

export const reportOfRow = (row: typeof materializationOutcomes.$inferSelect): TargetReport => ({
  target: row.target,
  outcome: outcomeSchema.parse({
    kind: row.kind,
    ...(row.reason === null ? {} : { reason: row.reason }),
    ...(row.sourceId === null ? {} : { sourceId: row.sourceId }),
    ...(row.materializedId === null ? {} : { materializedId: row.materializedId }),
  }),
});

/** A schedule made during the run starts a fresh responsibility. */
export const rescheduled = (
  row: typeof materializationJobs.$inferSelect,
  work: MaterializationWork
) => row.generation !== work.generation;
export const fresh = { status: 'pending', attempts: 0, availableAt: new Date(0) } as const;

export const afterRun = (
  row: typeof materializationJobs.$inferSelect,
  work: MaterializationWork,
  { reports, unfinished }: Settlement
) => {
  if (rescheduled(row, work)) return { outcome: 'rescheduled' as const, set: fresh };
  if (reports.some((report) => report.outcome.kind === 'failed'))
    return { outcome: 'quarantined' as const, set: { status: 'quarantined' } as const };
  return unfinished
    ? { outcome: 'unfinished' as const, set: fresh }
    : { outcome: 'completed' as const, set: { status: 'completed' } as const };
};

export const quarantinedWork = (row: typeof materializationJobs.$inferSelect) => ({
  assetId: row.assetId,
  applicationId: row.applicationId,
  attempts: row.attempts,
  generation: row.generation,
  ...(row.context ? { context: row.context } : {}),
});
