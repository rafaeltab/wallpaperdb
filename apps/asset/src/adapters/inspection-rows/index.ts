import { inArray } from 'drizzle-orm';
import type { drizzle } from 'drizzle-orm/node-postgres';
import type { SourceInspection } from '../../capabilities/inspection/index.js';
import type { SourceState } from '../../capabilities/sources/index.js';
import { sourceInspections } from '../../db/schema.js';

type Row = typeof sourceInspections.$inferSelect;
type Transaction = Parameters<Parameters<ReturnType<typeof drizzle>['transaction']>[0]>[0];

/** Maps a stored inspection row to the inspection state Source delivery and inspection share. */
export function sourceInspectionOfRow(row: Row | undefined): SourceInspection {
  if (!row) return { status: 'pending', facts: null };
  switch (row.status) {
    case 'inspected':
    case 'uninspectable':
      return { status: row.status, facts: row.facts };
    case 'quarantined':
      return { status: 'failed', facts: row.facts };
    default:
      return { status: 'pending', retryAt: row.availableAt.getTime(), facts: row.facts };
  }
}

/** Hydrates the inspection state of each of the Asset's Sources. */
export async function loadInspections(tx: Transaction, initial: SourceState) {
  const rows =
    initial.sources.length === 0
      ? []
      : await tx
          .select()
          .from(sourceInspections)
          .where(
            inArray(
              sourceInspections.sourceId,
              initial.sources.map((source) => source.sourceId)
            )
          );
  initial.inspections = Object.fromEntries(
    initial.sources.map((source) => [
      source.sourceId,
      sourceInspectionOfRow(rows.find((row) => row.sourceId === source.sourceId)),
    ])
  );
}
