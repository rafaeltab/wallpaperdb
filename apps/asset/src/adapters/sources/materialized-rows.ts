import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import type { drizzle } from 'drizzle-orm/node-postgres';
import type { MaterializedRendition, SourceState } from '../../capabilities/sources/index.js';
import type { CommandContext } from '../../capabilities/lifecycle/index.js';
import { materializationJobs, materializedRenditions } from '../../db/schema.js';

type Transaction = Parameters<Parameters<ReturnType<typeof drizzle>['transaction']>[0]>[0];

/** Rows recorded before provenance existed are never eligible. */
export const materializedOfRow = (
  row: typeof materializedRenditions.$inferSelect
): MaterializedRendition | undefined =>
  row.provenance
    ? {
        materializedId: row.id,
        sourceId: row.sourceId,
        sourceDigest: row.sourceDigest,
        profileRevision: row.profileRevision,
        facts: row.facts,
        provenance: row.provenance,
      }
    : undefined;

export const activeSource = (state: SourceState, sourceId: string, digest: string) =>
  state.sources.some((source) => source.sourceId === sourceId && source.facts.digest === digest);

/** Only stored renditions of current active Sources with their recorded digest are usable. */
export async function loadMaterialized(tx: Transaction, initial: SourceState) {
  const rows =
    initial.sources.length === 0
      ? []
      : await tx
          .select()
          .from(materializedRenditions)
          .where(
            and(
              eq(materializedRenditions.assetId, initial.asset.id),
              inArray(
                materializedRenditions.sourceId,
                initial.sources.map((source) => source.sourceId)
              )
            )
          )
          .orderBy(asc(materializedRenditions.id));
  initial.materialized = rows
    .map(materializedOfRow)
    .filter(
      (item): item is MaterializedRendition =>
        item !== undefined && activeSource(initial, item.sourceId, item.sourceDigest)
    );
}

/** Schedules the Asset's target reconciliation. A run already in progress keeps its lease and
 * finds the newer generation when it finishes; other work starts again with fresh attempts. */
export async function scheduleMaterialization(
  tx: Transaction,
  assetId: string,
  applicationId: string,
  context: CommandContext | undefined
) {
  const running = sql`${materializationJobs.status} = 'running'`;
  await tx
    .insert(materializationJobs)
    .values({ assetId, applicationId, context })
    .onConflictDoUpdate({
      target: materializationJobs.assetId,
      set: {
        generation: sql`${materializationJobs.generation} + 1`,
        context: sql`excluded.context`,
        status: sql`CASE WHEN ${running} THEN 'running' ELSE 'pending' END`,
        // A running holder settles a changed generation as fresh; a crashed one gets a full budget.
        attempts: 0,
        availableAt: sql`CASE WHEN ${running} THEN ${materializationJobs.availableAt} ELSE now() END`,
        notifiedAt: null,
        notificationId: sql`gen_random_uuid()::text`,
      },
    });
}
