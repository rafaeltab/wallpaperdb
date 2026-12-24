import { inArray } from 'drizzle-orm';
import type { drizzle } from 'drizzle-orm/node-postgres';
import type { InspectedAsset, SourceInspection } from '../../capabilities/inspection/index.js';
import type { SourceState } from '../../capabilities/sources/index.js';
import { sourceInspections } from '../../db/schema.js';

type Row = typeof sourceInspections.$inferSelect;
/** What inspection and announcements read of an Asset's Source state; a deleted one has no owner. */
export type OwnerlessState = Omit<SourceState, 'asset'> & {
  readonly asset: Omit<SourceState['asset'], 'owner'>;
};
type Transaction = Parameters<Parameters<ReturnType<typeof drizzle>['transaction']>[0]>[0];

/** Maps a stored inspection row to the inspection state Source delivery and inspection share. */
function sourceInspectionOfRow(row: Row | undefined): SourceInspection {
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

const inspectionRows = async (tx: Transaction, sources: SourceState['sources']) =>
  sources.length === 0
    ? []
    : await tx
        .select()
        .from(sourceInspections)
        .where(
          inArray(
            sourceInspections.sourceId,
            sources.map((source) => source.sourceId)
          )
        );

const inspectedWith = (
  assetId: string,
  state: OwnerlessState | undefined,
  rows: ReadonlyMap<string, Row>
): InspectedAsset => ({
  assetId,
  deliveryRevision: state?.deliveryRevision ?? '0',
  defaultSourceId: state?.defaultSourceId ?? null,
  sources: (state?.sources ?? []).map((source) => ({
    sourceId: source.sourceId,
    facts: source.facts,
    inspection: sourceInspectionOfRow(rows.get(source.sourceId)),
  })),
});
const bySource = (rows: readonly Row[]) => new Map(rows.map((row) => [row.sourceId, row]));

/** The Asset as its capabilities are described from. No state means no Source yet. */
export const inspectedAsset = async (
  tx: Transaction,
  assetId: string,
  state: OwnerlessState | undefined
) => inspectedWith(assetId, state, bySource(await inspectionRows(tx, state?.sources ?? [])));

export async function inspectedAssets(tx: Transaction, states: readonly OwnerlessState[]) {
  const rows = bySource(
    await inspectionRows(
      tx,
      states.flatMap((state) => state.sources)
    )
  );
  return states.map((state) => inspectedWith(state.asset.id, state, rows));
}

/** Hydrates the inspection state of each of the Asset's Sources. */
export async function loadInspections(tx: Transaction, initial: SourceState) {
  const rows = await inspectionRows(tx, initial.sources);
  initial.inspections = Object.fromEntries(
    initial.sources.map((source) => [
      source.sourceId,
      sourceInspectionOfRow(rows.find((row) => row.sourceId === source.sourceId)),
    ])
  );
}
