import type { SourceInspection } from '../../capabilities/inspection/index.js';
import type { sourceInspections } from '../../db/schema.js';

type Row = typeof sourceInspections.$inferSelect;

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
